'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  withApi,
  seedUsers,
  seedProfile,
  completeOnboarding
} = require('./test-support/harness.cjs');

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

const tick = () => new Promise(resolve => setImmediate(resolve));

test('opt-in 会后台跑一次自己的 scope=user，并按 60 秒冷却去重', async () => {
  let nowMs = Date.parse('2026-12-07T10:00:00.000Z');
  await withApi({ clock: () => new Date(nowMs) }, async api => {
    await seedUsers(api.repos, [USER_A]);
    await completeOnboarding(api, USER_A);

    const first = await api.request('POST', '/api/matches/opt-in', { user: USER_A, body: {} });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.optedIn, true);
    assert.equal(first.body.data.matchRun.triggered, true);
    // 报名响应不能被匹配拖住：此刻后台任务最多刚被排上
    assert.ok(api.calls.matchingRun.length <= 1);

    await tick();
    assert.equal(api.calls.matchingRun.length, 1, 'opt-in 应触发一次匹配');
    assert.equal(api.calls.matchingRun[0].scope, 'user');
    assert.equal(api.calls.matchingRun[0].userId, USER_A);

    nowMs += 1_000;
    const second = await api.request('POST', '/api/matches/opt-in', { user: USER_A, body: {} });
    assert.equal(second.status, 200, '重复报名仍然成功');
    assert.equal(second.body.data.matchRun.triggered, false);
    assert.equal(second.body.data.matchRun.reason, 'cooldown');
    await tick();
    assert.equal(api.calls.matchingRun.length, 1, '冷却期内不再重复跑');

    nowMs += 61_000;
    const third = await api.request('POST', '/api/matches/opt-in', { user: USER_A, body: {} });
    assert.equal(third.body.data.matchRun.triggered, true);
    await tick();
    assert.equal(api.calls.matchingRun.length, 2);
  });
});

test('后台匹配失败不影响报名结果；准入不通过则完全不跑', async () => {
  let runs = 0;
  const failing = {
    async run() {
      runs += 1;
      const error = new Error('引擎炸了');
      error.code = 'UPSTREAM_LLM';
      throw error;
    }
  };
  await withApi({ engines: { matching: failing } }, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);
    await seedProfile(api.repos, USER_B);

    const blocked = await api.request('POST', '/api/matches/opt-in', { user: USER_A, body: {} });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, 'ADMISSION_BLOCKED');
    await tick();
    assert.equal(runs, 0, '没资格的人不该触发匹配');

    await completeOnboarding(api, USER_A);
    const ok = await api.request('POST', '/api/matches/opt-in', { user: USER_A, body: {} });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.optedIn, true);
    assert.equal(ok.body.data.matchRun.triggered, true);
    await tick();
    assert.equal(runs, 1);

    const afterFailure = await api.request('GET', '/api/matches/opt-in', { user: USER_A });
    assert.equal(afterFailure.status, 200);
    assert.equal(afterFailure.body.data.optedIn, true);
  });
});
