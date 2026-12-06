'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  withApi,
  completeFields,
  completeOnboarding
} = require('./test-support/harness.cjs');

const USER_A = '11111111-1111-4111-8111-111111111111';
const FIXED_NOW = '2026-12-04T10:00:00.000Z';
const fixedClock = () => new Date(FIXED_NOW);

async function putProfile(api, user, expectedVersion, fields, extra) {
  return api.request('PUT', '/api/profile', {
    user,
    body: Object.assign({ expectedVersion, fields }, extra || {})
  });
}

test('默认资料：未 onboarding，version=1，derived.ageBand=null', async () => {
  await withApi({ clock: fixedClock }, async api => {
    const res = await api.request('GET', '/api/profile', { user: USER_A });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.version, 1);
    assert.equal(res.body.data.onboardingCompleted, false);
    assert.equal(res.body.data.derived.ageBand, null);
    assert.equal(res.body.data.fields.display_name.status, 'unknown');
  });
});

test('PUT 资料：字段合并、版本自增、派生 ageBand', async () => {
  await withApi({ clock: fixedClock }, async api => {
    let res = await putProfile(api, USER_A, 1, {
      display_name: { status: 'answered', value: '阿岚' },
      birth_date: { status: 'answered', value: '1996-05-12' },
      city: { status: 'answered', value: '上海' }
    }, { tags: ['看展', '徒步'] });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.version, 2);
    assert.equal(res.body.data.derived.ageBand, '30-34');
    assert.deepEqual(res.body.data.tags, ['看展', '徒步']);

    res = await putProfile(api, USER_A, 2, { city: { status: 'answered', value: '北京' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.version, 3);
    assert.equal(res.body.data.fields.city.value, '北京');
    assert.equal(res.body.data.fields.display_name.value, '阿岚');
  });
});

test('乐观锁：expectedVersion 过期返回 409 CONFLICT + currentVersion', async () => {
  await withApi({ clock: fixedClock }, async api => {
    const saved = await putProfile(api, USER_A, 1, { city: { status: 'answered', value: '上海' } });
    assert.equal(saved.status, 200);

    const stale = await putProfile(api, USER_A, 1, { city: { status: 'answered', value: '北京' } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, 'CONFLICT');
    assert.equal(stale.body.error.details.currentVersion, 2);

    const fresh = await putProfile(api, USER_A, 2, { city: { status: 'answered', value: '北京' } });
    assert.equal(fresh.status, 200);
  });
});

test('字段校验：未知字段/answered 缺 value/空 fields/非数组 tags 均 422', async () => {
  await withApi({ clock: fixedClock }, async api => {
    let res = await putProfile(api, USER_A, 1, { favourite_color: { status: 'answered', value: 'blue' } });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');

    res = await putProfile(api, USER_A, 1, { city: { status: 'answered' } });
    assert.equal(res.status, 422);

    res = await putProfile(api, USER_A, 1, {});
    assert.equal(res.status, 422);

    res = await putProfile(api, USER_A, 1, { city: { status: 'answered', value: '上海' } }, { tags: '看展' });
    assert.equal(res.status, 422);
  });
});

test('出生日期：未满 18 岁 / 未来日期 422', async () => {
  await withApi({ clock: fixedClock }, async api => {
    let res = await putProfile(api, USER_A, 1, { birth_date: { status: 'answered', value: '2015-01-01' } });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');

    res = await putProfile(api, USER_A, 1, { birth_date: { status: 'answered', value: '2030-01-01' } });
    assert.equal(res.status, 422);
  });
});

test('资料确认后 gender 不可修改 403，其他字段可改', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await completeOnboarding(api, USER_A);
    const current = await api.request('GET', '/api/profile', { user: USER_A });
    const version = current.body.data.version;

    const forbidden = await putProfile(api, USER_A, version, {
      gender: { status: 'answered', value: 'male' }
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.error.code, 'FORBIDDEN');

    const ok = await putProfile(api, USER_A, version, {
      bio_text: { status: 'answered', value: '喜欢清晨跑步，也喜欢雨天看展。' }
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.version, version + 1);
  });
});

test('未 onboarding 时 gender 可改，用于纠正误填', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await putProfile(api, USER_A, 1, { gender: { status: 'answered', value: 'female' } });
    const res = await putProfile(api, USER_A, 2, { gender: { status: 'answered', value: 'male' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.fields.gender.value, 'male');
  });
});

test('轻量入池：未确认但 5 项基础字段齐 → admission.eligible=true；缺一项 → false', async () => {
  await withApi({ clock: fixedClock }, async api => {
    // 只答 4 项（缺 occupation）：onboardingCompleted 仍为 false → 不入池
    let res = await putProfile(api, USER_A, 1, {
      display_name: { status: 'answered', value: '阿岚' },
      gender: { status: 'answered', value: 'female' },
      birth_date: { status: 'answered', value: '1996-05-12' },
      city: { status: 'answered', value: '上海' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.onboardingCompleted, false);
    assert.equal(res.body.data.admission.eligible, false);
    assert.equal(res.body.data.admission.reason, 'insufficient_fields');

    // 补上第 5 项：不需要按「确认」按钮、不需要走完 AI 对话 → 直接可匹配
    res = await putProfile(api, USER_A, 2, { occupation: { status: 'answered', value: '产品经理' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.onboardingCompleted, false);
    assert.equal(res.body.data.admission.eligible, true);
    assert.equal(res.body.data.admission.reason, 'pass');

    // GET 与 PUT 投影一致
    const got = await api.request('GET', '/api/profile', { user: USER_A });
    assert.equal(got.status, 200);
    assert.equal(got.body.data.admission.eligible, true);
    assert.equal(got.body.data.admission.reason, 'pass');

    // 值非空才算已答：把 city 写成空白 → 回到未入池
    res = await putProfile(api, USER_A, 3, { city: { status: 'answered', value: '   ' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.admission.eligible, false);
    assert.equal(res.body.data.admission.reason, 'insufficient_fields');
  });
});

test('轻量入池：一个字段都没答时 reason=all_unknown', async () => {
  await withApi({ clock: fixedClock }, async api => {
    const res = await api.request('GET', '/api/profile', { user: USER_A });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.admission.eligible, false);
    assert.equal(res.body.data.admission.reason, 'all_unknown');
  });
});

test('注销账号：confirm 必须为 DELETE；成功后 30 天冷静期，其他接口 403', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await completeOnboarding(api, USER_A);

    let res = await api.request('DELETE', '/api/me', { user: USER_A, body: { confirm: 'delete' } });
    assert.equal(res.status, 422);

    res = await api.request('DELETE', '/api/me', { user: USER_A, body: { confirm: 'DELETE', reason: '不再需要' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'deletion_pending');
    assert.equal(res.body.data.requestedAt, FIXED_NOW);
    assert.equal(res.body.data.purgeAfter, '2027-01-03T10:00:00.000Z');

    const again = await api.request('DELETE', '/api/me', { user: USER_A, body: { confirm: 'DELETE' } });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'CONFLICT');

    const home = await api.request('GET', '/api/home', { user: USER_A });
    assert.equal(home.status, 403);

    const me = await api.request('GET', '/api/me', { user: USER_A });
    assert.equal(me.status, 200);
    assert.equal(me.body.data.status, 'deletion_pending');

    const audits = await api.repos.audit.list();
    assert.ok(audits.filter(entry => entry.action === 'account.deletion_request').length >= 1);
  });
});
