'use strict';

/**
 * 仓储层单元测试（node:test，零依赖）
 *   node --test backend/repositories
 * 覆盖：归属越权、无序对唯一、幂等、投影只返回 age_band、404/409、SQL 约束镜像。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRepositories, RepositoryError } = require('../index.cjs');
const { LIMITS } = require('../../core/constants.cjs');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function makeRepos() {
  let current = new Date('2026-12-04T00:00:00.000Z');
  const clock = { now: () => current };
  const repos = createRepositories({ driver: 'memory', env: {}, logger: silentLogger, clock });
  return {
    repos,
    clock,
    advanceMs(ms) { current = new Date(current.getTime() + ms); },
    advanceHours(hours) { current = new Date(current.getTime() + hours * 3600 * 1000); }
  };
}

async function makeUser(repos, userId, email) {
  return repos.users.ensureUser({ userId, email });
}

async function saveFullProfile(repos, userId, overrides = {}) {
  const fields = {
    display_name: '昵称' + userId.slice(0, 2),
    gender: 'female',
    birth_date: '1995-03-04',
    city: '上海',
    height_cm: 165,
    education_level: 'master',
    occupation: '设计师',
    relationship_status: ['long_term'],
    wants_kids: 'maybe',
    bio_text: '喜欢阅读和爬山',
    expect_text: '希望认识真诚的人',
    gender_preference: ['male'],
    ...overrides
  };
  return repos.profiles.saveProfile({ userId, expectedVersion: 1, fields, tags: ['读书'] });
}

async function publishAndAccept(repos, userA, userB) {
  const match = await repos.matching.createMatch({
    userA, userB, score: 82.5, reasons: ['共同价值观'], criteria: { city: '同城' }
  });
  await repos.matching.updateMatchStatus({ matchId: match.id, status: 'dialogue_running' });
  await repos.matching.updateMatchStatus({ matchId: match.id, status: 'awaiting_decision' });
  return match;
}

test('users.ensureUser 幂等且不接受前端提权', async () => {
  const { repos } = makeRepos();
  const first = await makeUser(repos, A, 'a@example.com');
  const second = await makeUser(repos, A, 'a2@example.com');
  assert.equal(first.userId, A);
  assert.equal(first.role, 'user');
  assert.equal(second.role, 'user');
  assert.equal(second.email, 'a2@example.com');

  const hinted = await repos.users.ensureUser({ userId: B, email: 'b@example.com', roleHint: 'admin' });
  assert.notEqual(hinted.role, 'admin');
});

test('users.ensureUser：首次建行分配平台 ID LP-######，幂等不换号，不同用户递增不同号', async () => {
  const { repos } = makeRepos();
  const first = await makeUser(repos, A, 'a@example.com');
  assert.match(first.platformId, /^LP-\d{6}$/);

  const again = await makeUser(repos, A, 'a2@example.com');
  assert.equal(again.platformId, first.platformId, '重复 ensureUser 不得更换平台 ID');

  const other = await makeUser(repos, B, 'b@example.com');
  assert.match(other.platformId, /^LP-\d{6}$/);
  assert.notEqual(other.platformId, first.platformId, '平台 ID 必须全局唯一');

  const fetched = await repos.users.getUser(A);
  assert.equal(fetched.platformId, first.platformId);
});

test('supabase map.user：platform_id 映射为 platformId；老库无该列时为 null', async () => {
  const rowsByUser = {
    [A]: {
      user_id: A, platform_id: 'LP-000123', email: 'a@example.com', role: 'user',
      status: 'active', review_status: 'not_required', review_reason: null,
      deletion_requested_at: null, purge_after: null,
      created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z'
    },
    // 未迁移的老库：行里根本没有 platform_id 键。
    [B]: {
      user_id: B, email: 'b@example.com', role: 'user', status: 'active',
      review_status: 'not_required', review_reason: null,
      deletion_requested_at: null, purge_after: null,
      created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z'
    }
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const filter = new URL(url).searchParams.get('user_id') || '';
    const row = rowsByUser[filter.replace('eq.', '')] || null;
    return { ok: true, text: async () => JSON.stringify(row ? [row] : []) };
  };
  try {
    const repos = createRepositories({
      driver: 'supabase',
      env: { SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'test-key' },
      logger: silentLogger,
      clock: { now: () => new Date('2026-12-04T00:00:00.000Z') }
    });
    const withId = await repos.users.getUser(A);
    assert.equal(withId.userId, A);
    assert.equal(withId.platformId, 'LP-000123');

    const withoutId = await repos.users.getUser(B);
    assert.equal(withoutId.userId, B);
    assert.equal(withoutId.platformId, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('profiles.saveProfile：乐观锁冲突返回 409 CONFLICT，版本号原子 +1', async () => {
  const { repos } = makeRepos();
  await makeUser(repos, A);
  const created = await saveFullProfile(repos, A);
  assert.equal(created.profileVersion, 1);

  const updated = await repos.profiles.saveProfile({
    userId: A, expectedVersion: 1, fields: { city: '北京' }
  });
  assert.equal(updated.profileVersion, 2);
  assert.equal(updated.city, '北京');

  await assert.rejects(
    repos.profiles.saveProfile({ userId: A, expectedVersion: 1, fields: { city: '广州' } }),
    (err) => {
      assert.ok(err instanceof RepositoryError);
      assert.equal(err.code, 'CONFLICT');
      assert.equal(err.http, 409);
      assert.equal(err.details.actualVersion, 2);
      return true;
    }
  );
});

test('profiles.getProjection：match_card 只含 displayName/ageBand/city，绝不泄露 birth_date/gender/偏好', async () => {
  const { repos } = makeRepos();
  await makeUser(repos, A);
  await makeUser(repos, B);
  await saveFullProfile(repos, A);
  await saveFullProfile(repos, B, {
    display_name: 'Bob', gender: 'male', birth_date: '1990-07-08', city: '杭州',
    gender_preference: ['female']
  });

  const match = await publishAndAccept(repos, A, B);
  // 产品决策（2026-12-04）：候选卡阶段即可见低敏资料（未表态也必须能看，否则用户盲选）。
  const cardBeforeDecision = await repos.profiles.getProjection({ viewerId: A, targetUserId: B, stage: 'match_card' });
  assert.deepEqual(Object.keys(cardBeforeDecision).sort(), ['ageBand', 'city', 'displayName', 'userId']);
  assert.equal(cardBeforeDecision.displayName, 'Bob');

  await repos.matching.setDecision({ matchId: match.id, userId: A, decision: 'accept' });

  const card = await repos.profiles.getProjection({ viewerId: A, targetUserId: B, stage: 'match_card' });
  assert.deepEqual(Object.keys(card).sort(), ['ageBand', 'city', 'displayName', 'userId']);
  assert.equal(card.displayName, 'Bob');
  assert.equal(card.ageBand, '35-39');
  assert.equal(card.city, '杭州');
  for (const forbidden of ['gender', 'birthDate', 'birth_date', 'genderPreference']) {
    assert.equal(Object.prototype.hasOwnProperty.call(card, forbidden), false, forbidden);
  }

  // mutual_yes 之前不能看 after_mutual
  await assert.rejects(
    repos.profiles.getProjection({ viewerId: A, targetUserId: B, stage: 'after_mutual' }),
    (err) => err.code === 'CONFLICT'
  );

  await repos.matching.setDecision({ matchId: match.id, userId: B, decision: 'accept' });
  const full = await repos.profiles.getProjection({ viewerId: A, targetUserId: B, stage: 'after_mutual' });
  assert.equal(full.heightCm, 165);
  assert.equal(full.educationLevel, 'master');
  assert.deepEqual(full.tags, ['读书']);
  assert.equal(Object.prototype.hasOwnProperty.call(full, 'gender'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(full, 'birthDate'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(full, 'genderPreference'), false);

  // 非匹配对象：无可见匹配 -> 404
  await assert.rejects(
    repos.profiles.getProjection({ viewerId: C, targetUserId: B, stage: 'match_card' }),
    (err) => err.code === 'NOT_FOUND' && err.http === 404
  );
});

test('matching.createMatch：user_a<user_b 规范化 + 无序对唯一（反序也 409）', async () => {
  const { repos } = makeRepos();
  await makeUser(repos, A);
  await makeUser(repos, B);
  const match = await repos.matching.createMatch({ userA: B, userB: A, score: 70 });
  assert.ok(match.userA < match.userB);
  assert.equal(match.userA, A);
  assert.equal(match.userB, B);

  await assert.rejects(
    repos.matching.createMatch({ userA: A, userB: B }),
    (err) => err.code === 'CONFLICT' && err.http === 409
  );
  await assert.rejects(
    repos.matching.createMatch({ userA: B, userB: A }),
    (err) => err.code === 'CONFLICT'
  );
  await assert.rejects(
    repos.matching.createMatch({ userA: A, userB: A }),
    (err) => err.code === 'VALIDATION_ERROR'
  );
});

test('matching：404/409 语义（未知 match、非参与者表态）', async () => {
  const { repos } = makeRepos();
  await makeUser(repos, A);
  await makeUser(repos, B);
  await makeUser(repos, C);

  assert.equal(await repos.matching.getMatch(UNKNOWN), null);
  await assert.rejects(
    repos.matching.updateMatchStatus({ matchId: UNKNOWN, status: 'cancelled' }),
    (err) => err.code === 'NOT_FOUND' && err.http === 404
  );

  const match = await publishAndAccept(repos, A, B);
  await assert.rejects(
    repos.matching.setDecision({ matchId: match.id, userId: C, decision: 'accept' }),
    (err) => err.code === 'FORBIDDEN' && err.http === 403
  );

  await repos.matching.setDecision({ matchId: match.id, userId: A, decision: 'accept' });
  await assert.rejects(
    repos.matching.setDecision({ matchId: match.id, userId: A, decision: 'accept' }),
    (err) => err.code === 'DECISION_CLOSED' && err.http === 409
  );
});

test('matching：决策超时由 clock 注入判断（listExpiredMatches）', async () => {
  const { repos, advanceHours } = makeRepos();
  await makeUser(repos, A);
  await makeUser(repos, B);
  const match = await publishAndAccept(repos, A, B);
  assert.equal((await repos.matching.listExpiredMatches()).length, 0);
  advanceHours(73);
  const expired = await repos.matching.listExpiredMatches();
  assert.equal(expired.length, 1);
  assert.equal(expired[0].id, match.id);
});

test('onboarding：appendMessage 按 clientMessageId 幂等，且拒绝跨用户写会话', async () => {
  const { repos } = makeRepos();
  await makeUser(repos, A);
  await makeUser(repos, B);
  const { session } = await repos.onboarding.startOrResume({ userId: A });
  const resumed = await repos.onboarding.startOrResume({ userId: A });
  assert.equal(resumed.reused, true);
  assert.equal(resumed.session.id, session.id);

  const clientMessageId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const first = await repos.onboarding.appendMessage({
    sessionId: session.id, userId: A, role: 'user', content: '你好', clientMessageId
  });
  const replay = await repos.onboarding.appendMessage({
    sessionId: session.id, userId: A, role: 'user', content: '你好', clientMessageId
  });
  assert.equal(replay.id, first.id);
  assert.equal((await repos.onboarding.listMessages({ sessionId: session.id })).length, 1);

  await assert.rejects(
    repos.onboarding.appendMessage({
      sessionId: session.id, userId: B, role: 'user', content: '冒名',
      clientMessageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    }),
    (err) => err.code === 'FORBIDDEN' && err.http === 403
  );
  await assert.rejects(
    repos.onboarding.getSession({ userId: B, sessionId: session.id }),
    (err) => err.code === 'FORBIDDEN'
  );
});

function answeredFields() {
  return {
    display_name: { status: 'answered', value: 'Alice' },
    gender: { status: 'answered', value: 'female', confidence: 0.9 },
    birth_date: { status: 'answered', value: '1995-03-04' },
    city: { status: 'answered', value: '上海' },
    height_cm: { status: 'answered', value: 165 },
    education_level: { status: 'answered', value: 'master' },
    occupation: { status: 'answered', value: '设计师' },
    relationship_status: { status: 'answered', value: ['long_term'] },
    wants_kids: { status: 'answered', value: 'maybe' },
    gender_preference: { status: 'answered', value: ['male'], confidence: 0.9 }
  };
}

test('onboarding.confirm：幂等重放 + 入池 + 落 12 字段到本人资料', async () => {
  const { repos } = makeRepos();
  await makeUser(repos, A);
  const { session } = await repos.onboarding.startOrResume({ userId: A });
  await repos.onboarding.updateSessionState({ userId: A, sessionId: session.id, state: 'S4_confirm' });

  const key = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const args = {
    userId: A, sessionId: session.id, confirmIdempotencyKey: key,
    draftVersion: 0, fields: answeredFields(), openQuestions: ['想过什么样的周末？'], termsVersion: '2026-12-01'
  };
  const first = await repos.onboarding.confirm(args);
  assert.equal(first.replayed, false);
  assert.equal(first.admitted, true);
  assert.equal(first.state, 'S5_pool_eligible');
  assert.equal(first.answeredFields, 10);

  const replay = await repos.onboarding.confirm(args);
  assert.equal(replay.replayed, true);
  assert.equal(replay.versionNo, first.versionNo);
  assert.equal(replay.admitted, true);

  const own = await repos.profiles.getOwn(A);
  assert.equal(own.displayName, 'Alice');
  assert.equal(own.onboardingCompleted, true);
  assert.equal(own.bioText, '');
  assert.ok(own.profileVersion >= 2);

  const latest = await repos.onboarding.getLatestConfirmedVersion(A);
  assert.equal(latest.versionNo, first.versionNo);

  // 入池候选为 1 人
  const pool = await repos.profiles.listEligible({});
  assert.equal(pool.length, 1);
  assert.equal(pool[0].userId, A);
});

test('onboarding.confirm：字段状态与取值不一致 -> 422，未到 S4 -> 409', async () => {
  const { repos } = makeRepos();
  await makeUser(repos, A);
  const { session } = await repos.onboarding.startOrResume({ userId: A });
  await assert.rejects(
    repos.onboarding.confirm({
      userId: A, sessionId: session.id,
      confirmIdempotencyKey: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      draftVersion: 0, fields: answeredFields()
    }),
    (err) => err.code === 'CONFLICT' && err.http === 409
  );

  await repos.onboarding.updateSessionState({ userId: A, sessionId: session.id, state: 'S4_confirm' });
  const bad = answeredFields();
  bad.city = { status: 'skipped', value: '上海' };
  await assert.rejects(
    repos.onboarding.confirm({
      userId: A, sessionId: session.id,
      confirmIdempotencyKey: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      draftVersion: 0, fields: bad
    }),
    (err) => err.code === 'VALIDATION_ERROR' && err.http === 422
  );
});

test('idempotency：同键不同 requestHash -> 409 IDEMPOTENCY_CONFLICT；过期清理', async () => {
  const { repos, advanceHours } = makeRepos();
  await makeUser(repos, A);
  const base = { scope: 'decision', key: 'k1', userId: A, method: 'POST', path: '/api/matches/1/decision' };
  await repos.idempotency.put({ ...base, requestHash: 'h1', response: { ok: true }, status: 200 });
  const hit = await repos.idempotency.get({ scope: 'decision', key: 'k1', userId: A });
  assert.equal(hit.requestHash, 'h1');

  await assert.rejects(
    repos.idempotency.put({ ...base, requestHash: 'h2', response: {}, status: 200 }),
    (err) => err.code === 'IDEMPOTENCY_CONFLICT' && err.http === 409
  );

  advanceHours(25);
  assert.equal(await repos.idempotency.get({ scope: 'decision', key: 'k1', userId: A }), null);
  await repos.idempotency.put({
    ...base, key: 'k3', requestHash: 'h4', expiresAt: '2026-12-01T00:00:00.000Z'
  });
  assert.equal(await repos.idempotency.purgeExpired(), 1);
});

test('dates：非参与者 403、提案数越界 422、一个 match 同时只有一个未终态 date', async () => {
  const { repos } = makeRepos();
  await makeUser(repos, A);
  await makeUser(repos, B);
  await makeUser(repos, C);
  await saveFullProfile(repos, A);
  await saveFullProfile(repos, B, { gender: 'male', gender_preference: ['female'] });
  const match = await publishAndAccept(repos, A, B);
  await repos.matching.setDecision({ matchId: match.id, userId: A, decision: 'accept' });
  await repos.matching.setDecision({ matchId: match.id, userId: B, decision: 'accept' });

  const proposals = [0, 1, 2].map((i) => ({
    startAt: `2026-12-10T1${i}:00:00.000Z`,
    endAt: `2026-12-10T1${i}:30:00.000Z`,
    placeName: `咖啡馆${i}`
  }));

  await assert.rejects(
    repos.dates.createProposals({ matchId: match.id, proposerId: C, proposals }),
    (err) => err.code === 'FORBIDDEN'
  );
  await assert.rejects(
    repos.dates.createProposals({ matchId: match.id, proposerId: A, proposals: proposals.slice(0, 2) }),
    (err) => err.code === 'VALIDATION_ERROR'
  );

  const date = await repos.dates.createProposals({ matchId: match.id, proposerId: A, proposals });
  assert.equal(date.status, 'proposed');
  assert.equal(date.proposals.length, 3);

  await assert.rejects(
    repos.dates.createProposals({ matchId: match.id, proposerId: A, proposals }),
    (err) => err.code === 'CONFLICT'
  );

  const selected = await repos.dates.selectProposal({
    dateId: date.id, userId: B, proposalId: date.proposals[0].id
  });
  assert.equal(selected.status, 'selected');
  const confirmed = await repos.dates.confirmDate({ dateId: date.id, userId: A });
  assert.equal(confirmed.status, 'confirmed');

  await assert.rejects(
    repos.dates.addCheckin({ dateId: date.id, userId: C, status: 'safe' }),
    (err) => err.code === 'FORBIDDEN'
  );
  const completed = await repos.dates.completeDate({ dateId: date.id, userId: B, occurred: true, note: '聊得好' });
  assert.equal(completed.status, 'completed');
  assert.equal((await repos.matching.getMatch(match.id)).status, 'completed');
});

test('feedback：unique(date,user) 镜像 -> 重复提交 409', async () => {
  const { repos } = makeRepos();
  await makeUser(repos, A);
  await makeUser(repos, B);
  await saveFullProfile(repos, A);
  await saveFullProfile(repos, B, { gender: 'male', gender_preference: ['female'] });
  const match = await publishAndAccept(repos, A, B);
  await repos.matching.setDecision({ matchId: match.id, userId: A, decision: 'accept' });
  await repos.matching.setDecision({ matchId: match.id, userId: B, decision: 'accept' });
  const date = await repos.dates.createProposals({
    matchId: match.id, proposerId: A, proposals: [{
      startAt: '2026-12-11T10:00:00.000Z', endAt: '2026-12-11T11:00:00.000Z', placeName: '美术馆'
    }, {
      startAt: '2026-12-12T10:00:00.000Z', endAt: '2026-12-12T11:00:00.000Z', placeName: '公园'
    }, {
      startAt: '2026-12-13T10:00:00.000Z', endAt: '2026-12-13T11:00:00.000Z', placeName: '书店'
    }]
  });
  await repos.feedback.create({ dateId: date.id, userId: A, met: true, safety: 'safe', wouldMeetAgain: 'yes', rating: 5 });
  await assert.rejects(
    repos.feedback.create({ dateId: date.id, userId: A, met: true }),
    (err) => err.code === 'CONFLICT' && err.http === 409
  );
  assert.equal(await repos.feedback.getByDateAndUser({ dateId: date.id, userId: B }), null);
});

test('safety：举报去重、拉黑取消活跃匹配、封禁最多一条 active、跨用户通知不可标记', async () => {
  const { repos } = makeRepos();
  await makeUser(repos, A);
  await makeUser(repos, B);
  await saveFullProfile(repos, A);
  await saveFullProfile(repos, B, { gender: 'male', gender_preference: ['female'] });

  const r1 = await repos.safety.createReport({ reporterId: A, targetUserId: B, reason: 'spam', detail: '刷屏' });
  const r2 = await repos.safety.createReport({ reporterId: A, targetUserId: B, reason: 'spam' });
  assert.equal(r1.id, r2.id);

  const match = await publishAndAccept(repos, A, B);
  await repos.safety.createBlock({ blockerId: A, blockedId: B, matchId: match.id, reason: '不适' });
  assert.equal(await repos.safety.isBlocked({ userIdA: B, userIdB: A }), true);
  assert.equal((await repos.matching.getMatch(match.id)).status, 'cancelled');

  const ban1 = await repos.safety.createBan({ userId: B, scope: 'matching', reason: '违规' });
  const ban2 = await repos.safety.createBan({ userId: B, scope: 'matching', reason: '再次违规' });
  const active = await repos.safety.getActiveBan(B);
  assert.equal(active.id, ban2.id);
  assert.notEqual(ban1.id, ban2.id);

  const notification = await repos.notifications.create({
    userId: A, type: 'system', title: '测试', body: '你好',
    payload: { matchId: match.id, birth_date: '1995-03-04', nested: { gender: 'female', keep: 1 } }
  });
  assert.equal(notification.payload.birth_date, undefined);
  assert.equal(notification.payload.nested.gender, undefined);
  assert.equal(notification.payload.nested.keep, 1);

  assert.equal((await repos.notifications.countUnread(A)), 1);
  assert.deepEqual(await repos.notifications.markRead({ userId: B, ids: [notification.id] }), { count: 0 });
  assert.equal((await repos.notifications.countUnread(A)), 1);
  assert.deepEqual(await repos.notifications.markRead({ userId: A, ids: [notification.id] }), { count: 1 });
  assert.equal((await repos.notifications.countUnread(A)), 0);
});

test('consents：同一 user+type 只有最新一条有效，历史保留', async () => {
  const { repos } = makeRepos();
  await makeUser(repos, A);
  await repos.consents.upsert({ userId: A, type: 'terms', version: 'v1', granted: true });
  assert.equal(await repos.consents.has({ userId: A, type: 'terms', version: 'v1' }), true);
  await repos.consents.upsert({ userId: A, type: 'terms', version: 'v2', granted: true });
  assert.equal(await repos.consents.has({ userId: A, type: 'terms', version: 'v1' }), false);
  assert.equal(await repos.consents.has({ userId: A, type: 'terms', version: 'v2' }), true);
  assert.equal((await repos.consents.list(A)).length, 2);
  await repos.consents.upsert({ userId: A, type: 'terms', version: 'v2', granted: false });
  assert.equal(await repos.consents.has({ userId: A, type: 'terms' }), false);
});

test('matching.listStaleDialogueMatches：只捞从未发布的进行中对话', async () => {
  const { repos, clock } = makeRepos();
  await makeUser(repos, A);
  await makeUser(repos, B);
  const match = await repos.matching.createMatch({ userA: A, userB: B, score: 70 });
  const at = clock.now();

  assert.equal((await repos.matching.listStaleDialogueMatches({ at, hours: 24 })).length, 0);
  const later = new Date(at.getTime() + 25 * 3600 * 1000);
  assert.deepEqual((await repos.matching.listStaleDialogueMatches({ at: later, hours: 24 })).map(m => m.id), [match.id]);

  await repos.matching.updateMatchStatus({ matchId: match.id, status: 'awaiting_decision' });
  assert.equal((await repos.matching.listStaleDialogueMatches({ at: later, hours: 24 })).length, 0, '已发布的交给表态超时处理');
});

test('config：公开配置白名单，不含准入阈值', async () => {
  const { repos } = makeRepos();
  const publicConfig = await repos.config.getPublic();
  // 配额数值由 LIMITS 单一来源负责（2026-12-07 定为 9/周），这里只验公开配置会跟随默认值
  assert.equal(publicConfig.matchingWeeklyQuota.count, LIMITS.MATCH_WEEKLY_QUOTA);
  assert.equal(Object.prototype.hasOwnProperty.call(publicConfig, 'onboardingAdmissionMinAnswered'), false);
  assert.equal(await repos.config.get('onboarding.admission_min_answered').then((v) => v.min), 5);
});

test('supabase driver：缺少密钥时抛 UPSTREAM_DB，错误中不含密钥', async () => {
  const repos = createRepositories({
    driver: 'supabase', env: { SUPABASE_URL: 'http://127.0.0.1:54321' }, logger: silentLogger
  });
  await assert.rejects(
    repos.users.getUser(A),
    (err) => {
      assert.equal(err.code, 'UPSTREAM_DB');
      assert.equal(err.http, 503);
      assert.equal(String(err.message).includes('SERVICE_ROLE'), true);
      return true;
    }
  );
});

test('活跃匹配池：opt-in 幂等、按周隔离、只列本周用户', async () => {
  const { repos } = makeRepos();
  await makeUser(repos, A);
  await makeUser(repos, B);

  const first = await repos.matching.optInWeekly({ userId: A, weekKey: '2026-11-30' });
  const second = await repos.matching.optInWeekly({ userId: A, weekKey: '2026-11-30' });
  assert.equal(first.userId, A);
  assert.equal(second.optedInAt, first.optedInAt, '同周重复 opt-in 必须幂等');

  const other = await repos.matching.optInWeekly({ userId: B, weekKey: '2026-12-07' });
  assert.equal(other.weekKey, '2026-12-07');

  assert.deepEqual(await repos.matching.listWeeklyOptInUserIds({ weekKey: '2026-11-30' }), [A]);
  assert.deepEqual(await repos.matching.listWeeklyOptInUserIds({ weekKey: '2026-12-07' }), [B]);
  assert.deepEqual(await repos.matching.listWeeklyOptInUserIds({ weekKey: '2026-12-14' }), []);

  const none = await repos.matching.getWeeklyOptIn({ userId: B, weekKey: '2026-11-30' });
  assert.equal(none, null);

  await assert.rejects(
    repos.matching.optInWeekly({ userId: A, weekKey: '11-30' }),
    (err) => err.code === 'VALIDATION_ERROR'
  );
});
