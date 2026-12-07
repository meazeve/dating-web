'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRepositories } = require('../repositories/index.cjs');
const { randomUUID } = require('node:crypto');
const { getCurrent, optIn } = require('./routes/matches.cjs');
const { withApi, seedUsers, silentLogger } = require('./test-support/harness.cjs');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const START = '2026-12-07T10:00:00.000Z';
const FINISH = '2026-12-07T10:00:10.000Z';

function fixture() {
  let at = START;
  const clock = () => new Date(at);
  const repos = createRepositories({
    driver: 'memory', env: {}, logger: silentLogger, clock: { now: clock }
  });
  return { repos, clock, setTime(value) { at = value; } };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function optInFixture(engine) {
  const f = fixture();
  const userId = randomUUID();
  await seedUsers(f.repos, [userId]);
  await f.repos.profiles.saveProfile({
    userId, fields: {
      display_name: '测试用户', gender: 'female', birth_date: '1996-05-12',
      city: '上海', occupation: '产品经理'
    }
  });
  return Object.assign(f, {
    userId,
    ctx: {
      repos: f.repos, clock: f.clock, userId,
      user: await f.repos.users.getUser(userId),
      engines: { matching: engine }, logger: silentLogger, body: {}, requestId: randomUUID()
    }
  });
}

function expected(status, message, finishedAt = FINISH) {
  return { status, message, startedAt: START, finishedAt };
}

async function readCurrent(api, user = A, query = '') {
  const response = await api.request('GET', '/api/matches/current' + query, { user });
  assert.equal(response.status, 200, response.text);
  return response.body.data;
}

test('opt-in: acceptedAt distinguishes a new request from the previous terminal run before persistence', async () => {
  const createGate = deferred();
  const finishGate = deferred();
  const created = deferred();
  let calls = 0;
  let f;
  const engine = {
    async run(input) {
      calls += 1;
      assert.equal(input.userId, f.userId);
      assert.equal(input.requestedBy, f.userId);
      await createGate.promise;
      const run = await f.repos.matching.createRun({ scope: 'manual', requestedBy: input.requestedBy });
      created.resolve(run);
      await finishGate.promise;
      await f.repos.matching.updateRun({
        runId: run.id, status: 'succeeded', counts: { dialoguesStarted: 1, dialoguesNoConsent: 1 }
      });
      return { runId: run.id };
    }
  };
  f = await optInFixture(engine);
  const oldRun = await f.repos.matching.createRun({ scope: 'manual', requestedBy: f.userId });
  f.setTime(FINISH);
  await f.repos.matching.updateRun({ runId: oldRun.id, status: 'succeeded', counts: {} });
  const acceptedAt = '2026-12-07T10:01:00.000Z';
  f.setTime(acceptedAt);
  try {
    const accepted = await optIn(f.ctx);
    assert.deepEqual(accepted.matchRun, { triggered: true, reason: null, acceptedAt });
    assert.equal(calls, 0, 'setImmediate has not started the engine');
    const old = await getCurrent(f.ctx);
    assert.equal(old.matching.status, 'no_candidate');
    assert.ok(Date.parse(old.matching.startedAt) < Date.parse(accepted.matchRun.acceptedAt));
    assert.equal((await f.repos.matching.getLatestRunForUser(f.userId)).id, oldRun.id);
    await withApi({ repos: f.repos, clock: f.clock, engines: { matching: engine } }, async api => {
      const duplicate = await api.request('POST', '/api/matches/opt-in', { user: f.userId, body: {} });
      assert.equal(duplicate.status, 200);
      assert.deepEqual(duplicate.body.data.matchRun, {
        triggered: false, reason: 'cooldown', retryAfterMs: 60_000, acceptedAt
      });
      assert.equal(calls, 1);
      const beforeInsert = await readCurrent(api, f.userId);
      assert.equal(beforeInsert.matching.status, 'no_candidate');
      assert.ok(Date.parse(beforeInsert.matching.startedAt) < Date.parse(acceptedAt));
      createGate.resolve();
      const run = await created.promise;
      assert.notEqual(run.id, oldRun.id);
      const running = await readCurrent(api, f.userId);
      assert.equal(running.matching.status, 'running');
      assert.equal(running.matching.startedAt, acceptedAt);
      finishGate.resolve();
      await new Promise(resolve => setImmediate(resolve));
      const finished = await readCurrent(api, f.userId);
      assert.equal(finished.matching.status, 'completed_without_recommendation');
      assert.ok(Date.parse(finished.matching.startedAt) >= Date.parse(acceptedAt));
      const cooldown = await api.request('POST', '/api/matches/opt-in', { user: f.userId, body: {} });
      assert.deepEqual(cooldown.body.data.matchRun, {
        triggered: false, reason: 'cooldown', retryAfterMs: 60_000, acceptedAt
      });
      assert.equal(calls, 1);
    });
  } finally {
    createGate.resolve();
    finishGate.resolve();
    await new Promise(resolve => setImmediate(resolve));
  }
});

test('opt-in: a pending run stays deduplicated beyond 60 seconds and releases on completion', async () => {
  const completion = deferred();
  let calls = 0;
  const f = await optInFixture({ run() { calls += 1; return completion.promise; } });
  try {
    const first = await optIn(f.ctx);
    assert.equal(first.matchRun.acceptedAt, START);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    const later = '2026-12-07T10:02:00.000Z';
    f.setTime(later);
    const duplicate = await optIn(f.ctx);
    assert.deepEqual(duplicate.matchRun, {
      triggered: false, reason: 'cooldown', retryAfterMs: 0, acceptedAt: START
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    completion.resolve({});
    await new Promise(resolve => setImmediate(resolve));
    const next = await optIn(f.ctx);
    assert.deepEqual(next.matchRun, { triggered: true, reason: null, acceptedAt: later });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 2);
  } finally {
    completion.resolve({});
    await new Promise(resolve => setImmediate(resolve));
  }
});

test('opt-in: synchronous throws and promise rejections both release pending runs for retry', async t => {
  for (const synchronous of [false, true]) {
    await t.test(synchronous ? 'synchronous failure' : 'promise rejection', async () => {
      let calls = 0;
      const f = await optInFixture({
        run() {
          calls += 1;
          if (calls === 1) {
            const error = new Error('PRIVATE_UPSTREAM_ERROR');
            if (synchronous) throw error;
            return Promise.reject(error);
          }
          return Promise.resolve({});
        }
      });
      const accepted = await optIn(f.ctx);
      assert.equal(accepted.matchRun.acceptedAt, START);
      await new Promise(resolve => setImmediate(resolve));
      const retried = await optIn(f.ctx);
      assert.equal(retried.matchRun.triggered, true);
      assert.equal(retried.matchRun.acceptedAt, START);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(calls, 2);
    });
  }
});

test('current: no run remains compatible, including repositories without the optional method', async () => {
  const { repos, clock } = fixture();
  await withApi({ repos, clock }, async api => {
    await seedUsers(repos, [A]);
    assert.deepEqual(await readCurrent(api), { match: null, matching: null });
    delete repos.matching.getLatestRunForUser;
    assert.deepEqual(await readCurrent(api), { match: null, matching: null });
    const unauthenticated = await api.request('GET', '/api/matches/current');
    assert.equal(unauthenticated.status, 401);
  });
});

test('current: running is persisted and unpublished dialogue remains invisible', async () => {
  const { repos, clock } = fixture();
  const run = await repos.matching.createRun({ scope: 'manual', requestedBy: A });
  const hidden = await repos.matching.createMatch({ runId: run.id, userA: A, userB: B });
  await repos.matching.updateMatchStatus({ matchId: hidden.id, status: 'dialogue_running' });
  await withApi({ repos, clock }, async api => {
    await seedUsers(repos, [A, B]);
    const want = {
      match: null, matching: expected('running', '分身正在沟通，请稍候', null)
    };
    assert.deepEqual(await readCurrent(api), want);
    assert.deepEqual(await readCurrent(api), want);
    const detail = await api.request('GET', '/api/matches/' + hidden.id, { user: A });
    assert.equal(detail.status, 404);
  });
  await withApi({ repos, clock }, async api => {
    assert.deepEqual(await readCurrent(api), {
      match: null, matching: expected('running', '分身正在沟通，请稍候', null)
    });
  });
});

test('current: no mutual consent has safe completion feedback without exposing or reactivating the match', async () => {
  const f = fixture();
  const { repos, clock } = f;
  const run = await repos.matching.createRun({ scope: 'manual', requestedBy: A });
  const hidden = await repos.matching.createMatch({
    runId: run.id, userA: A, userB: B,
    criteria: { privateThinking: 'PRIVATE_THOUGHT', gate: 'PRIVATE_GATE' }
  });
  await repos.dialogue.createSession({ matchId: hidden.id });
  await repos.dialogue.finishSession({
    matchId: hidden.id, status: 'done', rounds: 9,
    verdict: { agentConsent: { a: false, b: true, mutual: false }, privateThinking: 'PRIVATE_VERDICT' }
  });
  await repos.matching.updateMatchStatus({
    matchId: hidden.id, status: 'declined', reason: 'dialogue_no_mutual_consent'
  });
  f.setTime(FINISH);
  await repos.matching.updateRun({
    runId: run.id, status: 'succeeded',
    counts: { candidates: 400, gatedOut: 399, dialoguesStarted: 1, dialoguesNoConsent: 1, matchesPublished: 0 }
  });
  await withApi({ repos, clock }, async api => {
    await seedUsers(repos, [A, B, C]);
    const want = {
      match: null,
      matching: expected('completed_without_recommendation', '本轮沟通已结束，暂未形成见面建议')
    };
    assert.deepEqual(await readCurrent(api), want);
    assert.deepEqual(await readCurrent(api), want);
    const serialized = JSON.stringify(want);
    for (const secret of [B, hidden.id, run.id, 'privateThinking', 'agentConsent', 'criteria', 'counts', '拒绝']) {
      assert.equal(serialized.includes(secret), false, secret);
    }
    assert.deepEqual(await readCurrent(api, B), { match: null, matching: null });
    assert.deepEqual(await readCurrent(api, C, '?userId=' + A + '&runId=' + run.id), { match: null, matching: null });
    const detail = await api.request('GET', '/api/matches/' + hidden.id, { user: A });
    assert.equal(detail.status, 404);
    const list = await api.request('GET', '/api/matches', { user: A });
    assert.deepEqual(list.body.data.items, []);
    const unchanged = await repos.matching.getMatch(hidden.id);
    assert.equal(unchanged.status, 'declined');
    assert.equal(unchanged.publishedAt, null);
    assert.equal(unchanged.closeReason, 'dialogue_no_mutual_consent');
    assert.equal(api.calls.matchingRun.length, 0);
  });
});

test('current: terminal public status whitelist never includes counts, errors, or private fields', async t => {
  const cases = [
    ['failed', { dialoguesStarted: 1 }, 'failed', '本轮匹配未能完成，请稍后重试'],
    ['succeeded', { dialoguesStarted: 1, dialoguesFailed: 1 }, 'failed', '本轮匹配未能完成，请稍后重试'],
    ['succeeded', { candidates: 42, gatedOut: 41, dialoguesStarted: 0 }, 'no_candidate', '暂无合适候选，请稍后再试'],
    ['succeeded', { dialoguesStarted: 1 }, 'completed_without_recommendation', '本轮沟通已结束，暂未形成见面建议']
  ];
  for (const [runStatus, counts, status, message] of cases) {
    await t.test(runStatus + ':' + JSON.stringify(counts), async () => {
      const f = fixture();
      const { repos, clock } = f;
      const run = await repos.matching.createRun({ scope: 'manual', requestedBy: A });
      f.setTime(FINISH);
      await repos.matching.updateRun({
        runId: run.id, status: runStatus, counts, error: 'PRIVATE_UPSTREAM_ERROR credential=test-only'
      });
      await withApi({ repos, clock }, async api => {
        await seedUsers(repos, [A]);
        assert.deepEqual(await readCurrent(api), { match: null, matching: expected(status, message) });
      });
    });
  }
});

test('current: published summary stays unchanged and no-run published matches keep matching=null', async () => {
  const f = fixture();
  const { repos, clock } = f;
  await seedUsers(repos, [A, B]);
  const match = await repos.matching.createMatch({ userA: A, userB: B });
  await repos.matching.updateMatchStatus({ matchId: match.id, status: 'awaiting_decision' });
  await withApi({ repos, clock }, async api => {
    const before = await readCurrent(api);
    assert.equal(before.match.id, match.id);
    assert.equal(before.matching, null);
    const run = await repos.matching.createRun({ scope: 'manual', requestedBy: A });
    f.setTime(FINISH);
    await repos.matching.updateRun({ runId: run.id, status: 'succeeded', counts: {} });
    assert.deepEqual(await readCurrent(api), {
      match: before.match, matching: expected('published', '已生成见面建议，请查看匹配结果')
    });
    assert.deepEqual((await readCurrent(api, B)).matching, null);
  });
});

test('current: uses authenticated identity only, supports snake-case timestamps, and ignores unknown run states', async () => {
  let seen;
  const repos = { matching: {
    async getCurrentMatch() { return null; },
    async getLatestRunForUser(userId) {
      seen = userId;
      return { status: 'running', started_at: START, finished_at: null, counts: { candidates: 999 }, error: 'PRIVATE' };
    }
  } };
  assert.deepEqual(await getCurrent({ repos, userId: A, query: { userId: B } }), {
    match: null, matching: expected('running', '分身正在沟通，请稍候', null)
  });
  assert.equal(seen, A);
  repos.matching.getLatestRunForUser = async () => ({ status: 'internal_state', error: 'PRIVATE' });
  assert.deepEqual(await getCurrent({ repos, userId: A }), { match: null, matching: null });
});

test('memory repository: latest run is owner-scoped, ordered by creation, cloned, and validates IDs', async () => {
  const f = fixture();
  const { matching } = f.repos;
  assert.equal(await matching.getLatestRunForUser(A), null);
  const first = await matching.createRun({ scope: 'manual', requestedBy: A });
  f.setTime(FINISH);
  const latest = await matching.createRun({ scope: 'manual', requestedBy: A });
  await matching.createRun({ scope: 'manual', requestedBy: B });
  await matching.createRun({ scope: 'weekly' });
  const tiedLatest = await matching.createRun({ scope: 'manual', requestedBy: A });
  assert.equal((await matching.getLatestRunForUser(A)).id, tiedLatest.id);
  f.setTime('2026-12-07T09:00:00.000Z');
  await matching.createRun({ scope: 'manual', requestedBy: A });
  const result = await matching.getLatestRunForUser(A);
  assert.equal(result.id, tiedLatest.id);
  assert.notEqual(result.id, latest.id);
  assert.notEqual(result.id, first.id);
  result.counts.private = 'mutated';
  assert.deepEqual((await matching.getLatestRunForUser(A)).counts, {});
  assert.equal(await matching.getLatestRunForUser(C), null);
  for (const userId of [undefined, null, '', 'not-a-uuid', A + ',requested_by.not.is.null']) {
    await assert.rejects(matching.getLatestRunForUser(userId), { code: 'VALIDATION_ERROR' });
  }
});

test('supabase repository: latest run query always filters requested_by and limits descending results', async t => {
  const queries = [];
  const rows = [
    { id: C, requested_by: B, created_at: '2026-12-07T12:00:00.000Z', status: 'failed' },
    { id: B, requested_by: A, created_at: FINISH, started_at: START, finished_at: FINISH, status: 'succeeded', counts: { dialoguesNoConsent: 1 } },
    { id: A, requested_by: A, created_at: START, status: 'running' }
  ];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    assert.equal(init.method, 'GET');
    assert.equal(url.pathname, '/rest/v1/mvp_matching_run');
    queries.push(Object.fromEntries(url.searchParams));
    const owner = url.searchParams.get('requested_by');
    assert.match(owner, /^eq\.[0-9a-f-]{36}$/);
    const selected = rows.filter(row => 'eq.' + row.requested_by === owner)
      .sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 1);
    return { ok: true, text: async () => JSON.stringify(selected) };
  });
  const repos = createRepositories({
    driver: 'supabase',
    env: { SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'test-only-placeholder' },
    logger: silentLogger, clock: { now: () => new Date(START) }
  });
  const run = await repos.matching.getLatestRunForUser(A);
  assert.equal(run.id, B);
  assert.equal(run.requestedBy, A);
  assert.equal(run.startedAt, START);
  assert.equal(run.finishedAt, FINISH);
  assert.deepEqual(queries[0], { requested_by: 'eq.' + A, select: '*', order: 'created_at.desc', limit: '1' });
  assert.equal(await repos.matching.getLatestRunForUser(C), null);
  assert.equal((await repos.matching.getLatestRunForUser(B)).id, C);
  for (const userId of [undefined, null, '', 'not-a-uuid', A + ',requested_by.not.is.null']) {
    await assert.rejects(repos.matching.getLatestRunForUser(userId), { code: 'VALIDATION_ERROR' });
  }
  assert.equal(queries.length, 3);
});
