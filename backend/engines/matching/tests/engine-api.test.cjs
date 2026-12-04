'use strict';

/**
 * 任务书 §1/§3 的对外 API：createMatchingEngine({clock, config, dialogueEngine})
 *   - buildCandidates（L0 双向硬门）
 *   - scorePair（几何平均 + 双向 gate）
 *   - runBatch（分池 + 稳定匹配 + 对话 + 幂等）
 * 以及 §4 评测（fixtures/eval_50.json + eval.cjs）。
 *
 * 全部离线：确定性 fake llm、内存仓储替身、固定 clock。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const { createMatchingEngine } = require('../index.cjs');
const { clusterPools } = require('../batch.cjs');
const { toProfile } = require('../profile.cjs');
const { makeProfile, createFakeRepositories } = require('../testing/fake-repositories.cjs');
const { createDialogueEngine } = require('../../dialogue/index.cjs');
const { createFakeLlm } = require('../../dialogue/tests/fake-llm.cjs');
const { runEvaluation, loadDataset } = require('../eval.cjs');

const NOW = new Date('2026-12-07T09:00:00Z');
const CLOCK = { now: () => NOW };
const CONFIG = Object.freeze({ 'dialogue.max_rounds': 3, 'dialogue.max_interventions': 3 });

function person(id, gender, extra = {}) {
  const base = {
    display_name: id,
    gender,
    birth_date: gender === 'male' ? '1993-03-01' : '1996-05-01',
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

function pureEngine(options = {}) {
  return createMatchingEngine({
    clock: CLOCK,
    config: options.config || CONFIG,
    dialogueEngine: options.dialogueEngine || null
  });
}

function dialogueEngine() {
  return createDialogueEngine({
    llm: createFakeLlm({ mode: 'normal' }),
    clock: CLOCK,
    config: CONFIG
  });
}

test('工厂可无仓储：buildCandidates / scorePair / runBatch 都在，且运行时才要求仓储', () => {
  const engine = pureEngine();
  assert.equal(typeof engine.buildCandidates, 'function');
  assert.equal(typeof engine.scorePair, 'function');
  assert.equal(typeof engine.runBatch, 'function');
  assert.equal(typeof engine.run, 'function');
  assert.throws(() => createMatchingEngine({ repositories: { profiles: {} } }), /repositories\.matching/);
});

test('scorePair：字段齐全，score 严格等于 sqrt(desireA2B * desireB2A)', () => {
  const engine = pureEngine();
  const a = person('u-a', 'female');
  const b = person('u-b', 'male');
  const result = engine.scorePair({ a, b });

  assert.equal(result.eligible, true);
  assert.ok(result.score > 0 && result.score <= 1);
  assert.ok(Math.abs(result.score - Math.sqrt(result.desireA2B * result.desireB2A)) < 1e-12);
  assert.equal(result.gates.a2b.status, 'pass');
  assert.equal(result.gates.b2a.status, 'pass');
  assert.equal(typeof result.breakdown.similarity, 'number');
  assert.ok(result.breakdown.formula.includes('sqrt'));
  assert.equal(result.breakdown.scoreModule, 'backend/matching/score.cjs');
  assert.ok(result.breakdown.reasons.length >= 3);
});

test('gate 单向失败：B 的取向不接受 A，则整对不合格且 score=null（不返回参考分）', () => {
  const engine = pureEngine();
  const a = person('u-a', 'female');
  const b = person('u-b', 'male', { fields: { gender_preference: ['male'] } });
  const result = engine.scorePair({ a, b });

  assert.equal(result.gates.a2b.status, 'pass');
  assert.equal(result.gates.b2a.status, 'fail');
  assert.equal(result.eligible, false);
  assert.equal(result.score, null);
  assert.ok(result.breakdown.gateFailures.some(item => item.includes('gender')));
  // 意愿分仍可审计，但不参与最终分
  assert.ok(result.desireA2B >= 0 && result.desireA2B <= 1);
  assert.ok(result.desireB2A >= 0 && result.desireB2A <= 1);
});

test('年龄区间单向失败：A 的偏好把 B 排除，双向 gate 不通过', () => {
  const engine = pureEngine();
  const a = person('u-a', 'female', { prefs: { ageMin: 26, ageMax: 30 } });
  const b = person('u-b', 'male', { fields: { birth_date: '1990-01-01' } }); // 36 岁
  const result = engine.scorePair({ a, b });

  assert.equal(result.gates.a2b.status, 'fail');
  assert.ok(result.gates.a2b.checks.some(item => item.check === 'age_preference' && item.status === 'fail'));
  assert.equal(result.eligible, false);
  assert.equal(result.score, null);
});

test('buildCandidates：性别取向 / 城市 / 年龄 / 关系状态 / 未知值都被 L0 排除，软偏好只影响排序', () => {
  const engine = pureEngine();
  const viewer = person('m-viewer', 'male', {
    fields: { relationship_status: ['marriage'], wants_kids: 'no' },
    prefs: { ageMin: 26, ageMax: 34 }
  });
  const pool = [
    person('f-good', 'female', { fields: { relationship_status: ['marriage'] } }),
    person('f-orientation', 'female', { fields: { gender_preference: ['female'] } }),
    person('f-other-city', 'female', { fields: { city: '北京' } }),
    person('f-minor', 'female', { fields: { birth_date: '2010-01-01' } }),
    person('f-relationship', 'female', { fields: { relationship_status: ['casual'] } }),
    person('f-unknown', 'female', { fields: { relationship_status: [] } }),
    person('f-soft-pref', 'female', { tags: ['夜店'], fields: { relationship_status: ['marriage'], wants_kids: 'no' } })
  ];

  const result = engine.buildCandidates({ viewer, pool, limit: 8, now: NOW });
  const ids = result.map(item => item.userId);

  assert.deepEqual(ids.slice().sort(), ['f-good', 'f-soft-pref']);
  assert.ok(!ids.includes('f-orientation'));
  assert.ok(!ids.includes('f-other-city'));
  assert.ok(!ids.includes('f-minor'));
  assert.ok(!ids.includes('f-relationship'));
  assert.ok(!ids.includes('f-unknown'));
  for (const item of result) {
    assert.equal(item.gates.a2b, 'pass');
    assert.equal(item.gates.b2a, 'pass');
    assert.ok(item.score > 0);
    assert.ok(item.breakdown.similarity >= 0);
  }
  assert.equal(engine.buildCandidates({ viewer, pool, limit: 1, now: NOW }).length, 1);
});

test('buildCandidates：同输入同输出，与 pool 顺序无关', () => {
  const engine = pureEngine();
  const viewer = person('m-viewer', 'male');
  const pool = ['f-1', 'f-2', 'f-3', 'f-4'].map(id => person(id, 'female'));
  const first = engine.buildCandidates({ viewer, pool, limit: 4, now: NOW });
  const second = engine.buildCandidates({ viewer, pool: pool.slice().reverse(), limit: 4, now: NOW });
  assert.deepEqual(first, second);
  for (let index = 1; index < first.length; index += 1) {
    assert.ok(first[index - 1].score >= first[index].score);
  }
});

test('buildCandidates：viewer 自己不可入池时返回空数组（不抛异常）', () => {
  const engine = pureEngine();
  const suspended = person('m-viewer', 'male', { status: 'suspended' });
  const pool = [person('f-1', 'female')];
  assert.deepEqual(engine.buildCandidates({ viewer: suspended, pool, now: NOW }), []);
  const pending = person('m-pending', 'male', { reviewStatus: 'pending' });
  assert.deepEqual(engine.buildCandidates({ viewer: pending, pool, now: NOW }), []);
});

test('runBatch（纯数据）：top-K 稳定匹配、一人一 match、跑完对话并产出理由卡', async () => {
  const engine = pureEngine({ dialogueEngine: dialogueEngine() });
  const pool = [
    person('f-1', 'female'), person('f-2', 'female'), person('f-3', 'female'),
    person('m-1', 'male'), person('m-2', 'male'), person('m-3', 'male')
  ];
  const result = await engine.runBatch({ runId: 'run-pure-1', pool, now: NOW });

  assert.equal(result.status, 'succeeded');
  assert.equal(result.matches.length, 3);
  assert.equal(result.counts.dialoguesStarted, 3);
  assert.equal(result.counts.dialoguesFailed, 0);
  assert.equal(result.counts.matchesPublished, 3);

  const seen = new Set();
  for (const match of result.matches) {
    assert.ok(match.userA < match.userB);
    assert.equal(match.status, 'awaiting_decision');
    assert.ok(match.score > 0);
    assert.ok(match.reasonCard && match.reasonCard.items.length >= 2 && match.reasonCard.items.length <= 3);
    assert.equal(match.reasonCard.hasUncertainty, true);
    assert.ok(match.dialogue.rounds >= 3 && match.dialogue.rounds <= 5);
    for (const userId of [match.userA, match.userB]) {
      assert.ok(!seen.has(userId), 'one user must appear in at most one match');
      seen.add(userId);
    }
  }
  // 池规模 6 人，低于 30 只告警，不塞假人
  assert.ok(result.pools.every(poolInfo => poolInfo.undersized === true));
});

test('runBatch（纯数据）：同一 runId 重算结果完全一致，且与 pool 顺序无关', async () => {
  const engine = pureEngine({ dialogueEngine: dialogueEngine() });
  const pool = [
    person('f-1', 'female'), person('f-2', 'female'),
    person('m-1', 'male'), person('m-2', 'male')
  ];
  const first = await engine.runBatch({ runId: 'run-repeat', pool, now: NOW });
  const second = await engine.runBatch({ runId: 'run-repeat', pool, now: NOW });
  const reordered = await engine.runBatch({ runId: 'run-repeat', pool: pool.slice().reverse(), now: NOW });

  assert.deepEqual(first, second);
  assert.deepEqual(first, reordered);
  assert.equal(first.matches.length, 2);
});

test('runBatch（注入仓储）：同 runId 不重复建 match，状态回写为 awaiting_decision', async () => {
  const pool = [
    person('f-1', 'female'), person('f-2', 'female'),
    person('m-1', 'male'), person('m-2', 'male')
  ];
  const repos = createFakeRepositories({ profiles: pool, clock: CLOCK });
  const engine = createMatchingEngine({
    repositories: repos,
    clock: CLOCK,
    config: CONFIG,
    dialogueEngine: dialogueEngine()
  });

  const first = await engine.runBatch({ runId: 'run-repo-1', pool, now: NOW });
  const createdAfterFirst = repos.calls.createMatch;
  const second = await engine.runBatch({ runId: 'run-repo-1', pool, now: NOW });

  assert.equal(first.matches.length, 2);
  assert.equal(createdAfterFirst, 2);
  assert.equal(repos.calls.createMatch, 2);
  assert.equal(repos.state.matches.size, 2);
  assert.equal(second.matches.length, 0);
  for (const match of repos.state.matches.values()) {
    assert.equal(match.status, 'awaiting_decision');
    assert.ok(match.decision_due_at);
  }
});

test('runBatch：对话超时/失败时不发布，match 留 pending_dialogue', async () => {
  const hanging = { async run() { return { status: 'timeout', verdict: null, reasonCard: null }; } };
  const engine = pureEngine({ dialogueEngine: hanging });
  const pool = [person('f-1', 'female'), person('m-1', 'male')];
  const result = await engine.runBatch({ runId: 'run-fail', pool, now: NOW });

  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].status, 'pending_dialogue');
  assert.equal(result.counts.dialoguesFailed, 1);
  assert.equal(result.counts.matchesPublished, 0);
  assert.equal(result.matches[0].decisionDueAt, null);
});

test('clusterPools：城市+年龄段聚类，单池 ≤150，超限确定性切分，不足 30 只告警', () => {
  const profiles = Array.from({ length: 160 }, (_, index) =>
    toProfile(person(`u-${String(index).padStart(3, '0')}`, index % 2 ? 'male' : 'female'), { now: NOW }));
  const a = clusterPools(profiles);
  const b = clusterPools(profiles.slice().reverse());

  assert.equal(a.pools.length, 2);
  assert.deepEqual(a.pools.map(item => item.size), [150, 10]);
  assert.ok(a.pools.every(item => item.size <= 150));
  assert.equal(a.undersized, 1);
  assert.deepEqual(a.pools.map(item => item.members.map(member => member.userId)), b.pools.map(item => item.members.map(member => member.userId)));

  const mixedAge = [
    ...profiles.slice(0, 1),
    toProfile(person('old-1', 'female', { fields: { birth_date: '1980-01-01' } }), { now: NOW })
  ];
  assert.equal(clusterPools(mixedAge).pools.length, 2);
});

test('评测集：eval_50.json 为 50 对合成标注（10 anchor × 5，5 条噪声）', () => {
  const { pairs, meta } = loadDataset();
  assert.equal(pairs.length, 50);
  assert.equal(new Set(pairs.map(item => item.anchorId)).size, 10);
  assert.equal(pairs.filter(item => item.noisy).length, 5);
  assert.ok(meta.positives > 0 && meta.positives < 50);
  for (const pair of pairs) {
    assert.ok(pair.anchor && pair.candidate);
    assert.ok(['meet', 'no_meet'].includes(pair.label));
  }
});

test('评测：precision@3 ≥0.80 且同对重复 3 次一致率 ≥0.80', () => {
  const { pairs } = loadDataset();
  const result = runEvaluation({ pairs });
  assert.equal(result.slots, 30);
  assert.ok(result.precisionAt3 >= 0.8, `precision@3=${result.precisionAt3}`);
  assert.ok(result.precisionAt3 <= 0.8334, `precision@3=${result.precisionAt3}`);
  assert.ok(result.consistency >= 0.8, `consistency=${result.consistency}`);
  assert.equal(result.consistency, 1);
  assert.deepEqual(result.unstablePairs, []);
  assert.ok(!result.perAnchor.some(anchor => anchor.ranked.some(id => id.endsWith('-3'))), 'city mismatch leaked');
});

test('评测脚本可复跑：node backend/engines/matching/eval.cjs 输出 JSON 且退出码 0', () => {
  const root = path.join(__dirname, '..', '..', '..', '..');
  const run = spawnSync(process.execPath, [path.join('backend', 'engines', 'matching', 'eval.cjs')], {
    cwd: root,
    encoding: 'utf8'
  });
  assert.equal(run.status, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.ok, true);
  assert.ok(payload.precisionAt3 >= 0.8);
  assert.equal(payload.consistency, 1);
  assert.equal(payload.pairCount, 50);
});
