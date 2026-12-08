'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMatchingEngine, isoWeekStart } = require('../index.cjs');
const { createFakeRepositories, makeProfile } = require('../testing/fake-repositories.cjs');

const NOW = new Date('2026-12-07T09:00:00Z'); // 周一
const CLOCK = { now: () => NOW };

function person(id, gender, extra = {}) {
  const base = {
    display_name: id,
    gender,
    birth_date: '1996-05-01',
    city: '上海',
    height_cm: gender === 'male' ? 178 : 165,
    education_level: 'bachelor',
    occupation: '产品经理',
    relationship_status: ['long_term'],
    wants_kids: 'maybe',
    gender_preference: gender === 'male' ? ['female'] : ['male']
  };
  const { fields, ...rest } = extra;
  return makeProfile({
    userId: id,
    reviewStatus: gender === 'male' ? 'approved' : 'not_required',
    tags: ['爬山', '咖啡'],
    answeredCount: 12,
    ...rest,
    fields: { ...base, ...(fields || {}) }
  });
}

function buildEngine(profiles, options = {}) {
  const repos = createFakeRepositories({ profiles, clock: CLOCK, blocks: options.blocks, bans: options.bans });
  const engine = createMatchingEngine({
    repositories: repos,
    config: options.config || {},
    clock: CLOCK,
    dialogue: options.dialogue || null,
    requireDialogue: options.requireDialogue
  });
  return { repos, engine };
}

test('周批次：两两成交、一人最多一个 match、counts 与 run 记录回写', async () => {
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male'), person('f2', 'female'), person('m2', 'male')]);
  const result = await engine.run({ scope: 'all', limit: 50 });

  assert.equal(result.status, 'succeeded');
  assert.equal(result.counts.matchesPublished, 2);
  assert.equal(result.counts.dialogueStarted ?? 0, 0);
  assert.equal(repos.state.matches.size, 2);

  const seen = new Set();
  for (const match of repos.state.matches.values()) {
    assert.ok(match.user_a < match.user_b);
    assert.equal(match.status, 'awaiting_decision');
    assert.ok(match.score > 0);
    assert.ok(match.reasons.length >= 3);
    assert.ok(match.decision_due_at);
    for (const userId of [match.user_a, match.user_b]) {
      assert.ok(!seen.has(userId), 'one user must appear in at most one match');
      seen.add(userId);
    }
  }

  const run = repos.state.runs.get(result.runId);
  assert.equal(run.status, 'succeeded');
  assert.equal(run.counts.matchesPublished, 2);
  assert.equal(run.error, null);
});

test('幂等：同一窗口重跑不重复建 match', async () => {
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male'), person('f2', 'female'), person('m2', 'male')]);
  const first = await engine.run({ scope: 'all' });
  const before = repos.state.matches.size;
  const callsBefore = repos.calls.createMatch;
  const second = await engine.run({ scope: 'all' });

  assert.equal(repos.state.matches.size, before);
  assert.equal(repos.calls.createMatch, callsBefore);
  assert.equal(second.counts.matchesPublished, 0);
  assert.notEqual(first.runId, second.runId);
  // 已有非终态 match 的用户被跳过
  assert.ok(second.skipped.some(item => item.reason === 'active_match'));
});

test('dryRun 只算候选，不写 match / dialogue', async () => {
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male')]);
  const result = await engine.run({ scope: 'all', dryRun: true });
  assert.equal(repos.state.matches.size, 0);
  assert.equal(result.counts.matchesPublished, 0);
  assert.equal(result.counts.matchesPlanned, 1);
});

test('拉黑对不会被配出去', async () => {
  const { repos, engine } = buildEngine(
    [person('f1', 'female'), person('m1', 'male'), person('f2', 'female'), person('m2', 'male')],
    { blocks: [{ blocker_id: 'f1', blocked_id: 'm1' }] }
  );
  await engine.run({ scope: 'all' });
  for (const match of repos.state.matches.values()) {
    const pair = [match.user_a, match.user_b].sort().join('|');
    assert.notEqual(pair, ['f1', 'm1'].sort().join('|'));
  }
});

test('skipped 原因：停用 / 男性待审核 / 封禁 / 周配额已满', async () => {
  const profiles = [
    person('f1', 'female'),
    person('m1', 'male'),
    person('f2', 'female'),
    person('m2', 'male', { reviewStatus: 'pending' }),
    person('f3', 'female', { status: 'suspended' }),
    person('m3', 'male'),
    person('f4', 'female'),
    person('m4', 'male')
  ];
  const { repos, engine } = buildEngine(profiles, {
    bans: [{ user_id: 'm3', scope: 'matching', status: 'active' }],
    // 显式钉住配额，测的是「到量即跳过」这条机制，不跟产品默认值联动
    config: { 'matching.weekly_quota': { count: 1 } }
  });
  // 周配额：f4 本周已发布过一个终态 match
  repos.state.matches.set('seed-1', {
    id: 'seed-1',
    user_a: 'f4',
    user_b: 'm9',
    status: 'declined',
    score: 0.6,
    reasons: [],
    criteria: {},
    published_at: NOW.toISOString(),
    created_at: NOW.toISOString()
  });

  const result = await engine.run({ scope: 'all' });
  const reasons = result.skipped.reduce((acc, item) => {
    acc[item.userId] = item.reason;
    return acc;
  }, {});
  assert.equal(reasons.m2, 'male_review_pending');
  assert.equal(reasons.f3, 'suspended');
  assert.equal(reasons.m3, 'banned');
  assert.equal(reasons.f4, 'weekly_quota_reached');
});

test('对话失败：match 留在 pending_dialogue，不发布，计入 dialoguesFailed', async () => {
  const failingDialogue = { async runPair() { return { status: 'timeout', verdict: null }; } };
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male')], { dialogue: failingDialogue });
  const result = await engine.run({ scope: 'all' });

  assert.equal(result.counts.dialoguesStarted, 1);
  assert.equal(result.counts.dialoguesFailed, 1);
  assert.equal(result.counts.matchesPublished, 0);
  const match = [...repos.state.matches.values()][0];
  assert.equal(match.status, 'pending_dialogue');
  assert.equal(repos.state.notifications.length, 0);
});

test('对话成功：发布为 awaiting_decision，写 decision_due_at 并通知双方', async () => {
  const okDialogue = {
    async runPair() {
      return {
        status: 'done',
        rounds: 3,
        verdict: { score: 0.7, reasons: [{}, {}, {}], summary: '聊得还行' },
        agentConsent: { a: true, b: true, mutual: true }
      };
    }
  };
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male')], { dialogue: okDialogue, requireDialogue: true });
  const result = await engine.run({ scope: 'all' });

  assert.equal(result.counts.dialoguesStarted, 1);
  assert.equal(result.counts.matchesPublished, 1);
  const match = [...repos.state.matches.values()][0];
  assert.equal(match.status, 'awaiting_decision');
  assert.equal(match.decision_due_at, new Date(NOW.getTime() + 72 * 3600 * 1000).toISOString());
  assert.equal(repos.state.notifications.filter(item => item.type === 'decision_needed').length, 2);
});

test('分身未双向同意：置终态 declined、不发布不通知，且不占住两人的本周名额', async () => {
  const noConsentDialogue = {
    async runPair() {
      return {
        status: 'done',
        rounds: 3,
        verdict: { score: 0.4, reasons: [{}, {}, {}], summary: null },
        agentConsent: { a: true, b: false, mutual: false }
      };
    }
  };
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male')], { dialogue: noConsentDialogue, requireDialogue: true });
  const result = await engine.run({ scope: 'all' });

  assert.equal(result.counts.matchesPublished, 0);
  assert.equal(result.counts.dialoguesNoConsent, 1);
  const match = [...repos.state.matches.values()][0];
  assert.equal(match.status, 'declined');
  assert.equal(match.status_reason, 'dialogue_no_mutual_consent');
  assert.equal(repos.state.notifications.length, 0);
  // 关键：两人都没有被这个「看不见的 match」锁住，本周还能继续配
  assert.equal(await engine.getCurrent({ userId: match.user_a }), null);
  assert.equal(await engine.getCurrent({ userId: match.user_b }), null);
});

test('decide：双方 accept → mutual_yes；重复提交幂等；decline → declined', async () => {
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male')]);
  await engine.run({ scope: 'all' });
  const match = [...repos.state.matches.values()][0];
  const [userA, userB] = [match.user_a, match.user_b];

  const first = await engine.decide({ userId: userA, matchId: match.id, decision: 'accept' });
  assert.equal(first.mutual, false);
  assert.equal(first.peerDecision, null); // 对方未表态不外泄

  const replay = await engine.decide({ userId: userA, matchId: match.id, decision: 'accept' });
  assert.equal(replay.replayed, true);

  const second = await engine.decide({ userId: userB, matchId: match.id, decision: 'accept' });
  assert.equal(second.mutual, true);
  assert.equal(second.status, 'mutual_yes');
  assert.equal(second.next, 'date_proposals');
  assert.equal(repos.state.matches.get(match.id).status, 'mutual_yes');

  await assert.rejects(
    () => engine.decide({ userId: userA, matchId: match.id, decision: 'decline' }),
    error => error.code === 'STATE_INVALID' || error.code === 'DECISION_CLOSED'
  );
});

test('decide：任一方 decline → declined', async () => {
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male')]);
  await engine.run({ scope: 'all' });
  const match = [...repos.state.matches.values()][0];
  const result = await engine.decide({ userId: match.user_a, matchId: match.id, decision: 'decline', reason: '不想异地' });
  assert.equal(result.status, 'declined');
  assert.equal(repos.state.matches.get(match.id).status, 'declined');
});

test('expireStale：把超时 pending decision 置 expired，match 置 expired', async () => {
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male')]);
  await engine.run({ scope: 'all' });
  const match = [...repos.state.matches.values()][0];
  repos.state.matches.get(match.id).decision_due_at = new Date(NOW.getTime() - 1000).toISOString();
  await repos.matching.setDecision({ matchId: match.id, userId: match.user_a, decision: 'pending' });
  await repos.matching.setDecision({ matchId: match.id, userId: match.user_b, decision: 'pending' });

  const result = await engine.expireStale({ now: NOW });
  assert.equal(result.expired, 1);
  assert.equal(repos.state.matches.get(match.id).status, 'expired');
  const decisions = await repos.matching.getDecisions(match.id);
  assert.ok(decisions.every(item => item.decision === 'expired'));
});

test('getMatch：参与者可读、投影不含高敏字段、外人 403', async () => {
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male')]);
  await engine.run({ scope: 'all' });
  const match = [...repos.state.matches.values()][0];

  const detail = await engine.getMatch({ userId: match.user_a, matchId: match.id });
  assert.equal(detail.match.id, match.id);
  assert.equal(detail.me.decision, 'pending');
  assert.equal(detail.peer.revealed, false);
  assert.equal(detail.peer.heightCm, undefined);
  assert.ok(!('birthDate' in detail.peer));
  assert.ok(!('gender' in detail.peer));

  await assert.rejects(
    () => engine.getMatch({ userId: 'outsider', matchId: match.id }),
    error => error.code === 'FORBIDDEN'
  );
});

test('scope=user 只给指定用户配对；limit 越界报 422 语义', async () => {
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male'), person('f2', 'female'), person('m2', 'male')]);
  const result = await engine.run({ scope: 'user', userId: 'f1' });
  assert.equal(result.counts.matchesPublished, 1);
  const match = [...repos.state.matches.values()][0];
  assert.ok([match.user_a, match.user_b].includes('f1'));

  await assert.rejects(() => engine.run({ scope: 'user' }), error => error.code === 'VALIDATION_ERROR');
  await assert.rejects(() => engine.run({ limit: 999 }), error => error.code === 'VALIDATION_ERROR');
  await assert.rejects(() => engine.run({ scope: 'nobody' }), error => error.code === 'VALIDATION_ERROR');
});

test('已成对的两人在贪心前就排除：名额让给下一个候选，不再「点了却什么都没跑」', async () => {
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male'), person('m2', 'male')]);
  // f1 × m1 上周已经配过（终态），本周 f1 再点不应该把名额耗在这对上
  repos.state.matches.set('old-1', {
    id: 'old-1',
    user_a: 'f1',
    user_b: 'm1',
    status: 'declined',
    score: 0.6,
    reasons: [],
    criteria: {},
    published_at: '2026-11-30T02:00:00.000Z',
    created_at: '2026-11-30T02:00:00.000Z'
  });

  const result = await engine.run({ scope: 'user', userId: 'f1' });
  assert.equal(result.counts.matchesPublished, 1);
  const fresh = [...repos.state.matches.values()].find(match => match.id !== 'old-1');
  assert.deepEqual([fresh.user_a, fresh.user_b].sort(), ['f1', 'm2']);
});

test('僵尸对话：pending_dialogue 超过 24h 未发布 → 巡检置 expired；1 小时内的不动', async () => {
  const { repos, engine } = buildEngine([
    person('f1', 'female'), person('m1', 'male'), person('f2', 'female'), person('m2', 'male')
  ]);
  const seed = (id, a, b, ageHours) => repos.state.matches.set(id, {
    id,
    user_a: a,
    user_b: b,
    status: 'pending_dialogue',
    score: 0.6,
    reasons: [],
    criteria: {},
    published_at: null,
    created_at: new Date(NOW.getTime() - ageHours * 3600 * 1000).toISOString()
  });
  seed('zombie-1', 'f1', 'm1', 25);
  seed('fresh-1', 'f2', 'm2', 1);

  const result = await engine.expireStale({ now: NOW });
  assert.equal(result.dialoguesExpired, 1);
  assert.equal(repos.state.matches.get('zombie-1').status, 'expired');
  assert.equal(repos.state.matches.get('zombie-1').status_reason, 'dialogue_stale_expired');
  assert.equal(repos.state.matches.get('fresh-1').status, 'pending_dialogue');

  // 作废是终态：僵尸不再把两人挡在配对池外，进行中的对话仍然占位
  assert.equal(await engine.getCurrent({ userId: 'f1' }), null);
  assert.notEqual(await engine.getCurrent({ userId: 'f2' }), null);
});

test('isoWeekStart 固定为周一 00:00Z', () => {
  assert.equal(isoWeekStart(new Date('2026-12-07T09:00:00Z')).toISOString(), '2026-12-07T00:00:00.000Z');
  assert.equal(isoWeekStart(new Date('2026-12-13T23:00:00Z')).toISOString(), '2026-12-07T00:00:00.000Z');
});

test('活跃匹配池：只有本周 opt-in 的用户进候选（未 opt-in 的不参与）', async () => {
  const { repos, engine } = buildEngine([
    person('f1', 'female'),
    person('m1', 'male'),
    person('f2', 'female'),
    person('m2', 'male')
  ]);
  const seenWeeks = [];
  // 只有 f1 / m1 本周主动点了「开始匹配」
  repos.matching.listWeeklyOptInUserIds = async ({ weekKey }) => {
    seenWeeks.push(weekKey);
    return ['f1', 'm1'];
  };

  const result = await engine.run({ scope: 'all', limit: 50 });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(seenWeeks, ['2026-12-07'], '必须按本周（ISO 周一）过滤');
  assert.equal(repos.state.matches.size, 1);

  const match = [...repos.state.matches.values()][0];
  assert.deepEqual([match.user_a, match.user_b].sort(), ['f1', 'm1']);
});

test('缺资料暂停：match 留在 pending_dialogue（reason=waiting_owner），计入 dialoguesPaused', async () => {
  const pausedDialogue = {
    async runPair() {
      return { status: 'paused', rounds: 1, verdict: null, ownerQuestions: [{ topics: ['老家'] }] };
    }
  };
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male')], { dialogue: pausedDialogue, requireDialogue: true });
  const result = await engine.run({ scope: 'all' });

  assert.equal(result.counts.dialoguesPaused, 1);
  assert.equal(result.counts.dialoguesFailed, 0);
  assert.equal(result.counts.matchesPublished, 0);
  const match = [...repos.state.matches.values()][0];
  assert.equal(match.status, 'pending_dialogue');
  assert.equal(match.status_reason, 'dialogue_waiting_owner');
  assert.equal(repos.state.notifications.length, 0);
});

test('本人回复后续跑：resumePaused 重开对话并按结果发布；非等待状态直接跳过', async () => {
  let restarted = 0;
  const dialogue = {
    async runPair() {
      return { status: 'paused', rounds: 1, verdict: null };
    },
    async restartPair() {
      restarted += 1;
      return {
        status: 'done',
        rounds: 3,
        verdict: { score: 0.7, reasons: [{}, {}, {}], summary: '补充后聊成了' },
        agentConsent: { a: true, b: true, mutual: true }
      };
    }
  };
  const { repos, engine } = buildEngine([person('f1', 'female'), person('m1', 'male')], { dialogue, requireDialogue: true });
  await engine.run({ scope: 'all' });
  const match = [...repos.state.matches.values()][0];
  assert.equal(match.status, 'pending_dialogue');
  assert.equal(match.status_reason, 'dialogue_waiting_owner');

  const resumed = await engine.resumePaused({ matchId: match.id });
  assert.equal(resumed.status, 'published');
  assert.equal(restarted, 1);
  const after = repos.state.matches.get(match.id);
  assert.equal(after.status, 'awaiting_decision');
  assert.equal(repos.state.notifications.filter(item => item.type === 'decision_needed').length, 2);

  // 已经不在等待状态：幂等跳过，不再重开
  const again = await engine.resumePaused({ matchId: match.id });
  assert.equal(again.status, 'skipped');
  assert.equal(again.reason, 'not_waiting_owner');
  assert.equal(restarted, 1);
});

test('declined 一个月冷却：冷却期内不复配，超过一个月重开同一行再配', async () => {
  const seedDeclined = (repos, closedAt) => {
    repos.state.matches.set('pair-old', {
      id: 'pair-old',
      run_id: null,
      user_a: 'f1',
      user_b: 'm1',
      status: 'declined',
      score: 0.6,
      reasons: [],
      criteria: {},
      created_at: new Date(NOW.getTime() - 40 * 24 * 3600 * 1000).toISOString(),
      published_at: null,
      decision_due_at: null,
      closed_at: closedAt
    });
  };

  const recent = buildEngine([person('f1', 'female'), person('m1', 'male')]);
  seedDeclined(recent.repos, new Date(NOW.getTime() - 5 * 24 * 3600 * 1000).toISOString());
  const blocked = await recent.engine.run({ scope: 'all' });
  assert.equal(blocked.counts.matchesPublished, 0);
  assert.equal(recent.repos.state.matches.size, 1);
  assert.equal(recent.repos.state.matches.get('pair-old').status, 'declined');

  const old = buildEngine([person('f1', 'female'), person('m1', 'male')]);
  seedDeclined(old.repos, new Date(NOW.getTime() - 40 * 24 * 3600 * 1000).toISOString());
  const reopened = await old.engine.run({ scope: 'all' });
  assert.equal(reopened.counts.matchesPublished, 1);
  assert.equal(old.repos.state.matches.size, 1);
  const after = old.repos.state.matches.get('pair-old');
  assert.equal(after.status, 'awaiting_decision');
  assert.equal(old.repos.calls.createMatch, 0);
});
