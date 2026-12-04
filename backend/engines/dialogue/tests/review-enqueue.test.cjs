'use strict';

/**
 * 对话收尾自动入复核队列测试（P0 占位）
 * 覆盖：高风险推断才入队、普通推断不入队、repos.reviews 缺失/异常不影响主链路。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createDialogueEngine } = require('../index.cjs');
const { decisionSupportReviewItems } = require('../decision-support.cjs');
const { createFakeRepositories, makeProfile } = require('../../matching/testing/fake-repositories.cjs');
const { createFakeLlm } = require('./fake-llm.cjs');

const NOW = new Date('2026-12-07T10:00:00Z');
const clock = { now: () => NOW };
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function seed() {
  const repos = createFakeRepositories({
    profiles: [
      makeProfile({ userId: 'u-a', displayName: '小 A', tags: ['爬山', '咖啡'] }),
      makeProfile({
        userId: 'u-b',
        displayName: '小 B',
        tags: ['爬山', '独立电影'],
        fields: { gender: 'male', city: '上海', gender_preference: ['female'], occupation: '后端工程师' }
      })
    ],
    clock
  });
  repos.state.matches.set('match-1', {
    id: 'match-1',
    run_id: 'run-1',
    user_a: 'u-a',
    user_b: 'u-b',
    status: 'pending_dialogue',
    score: 0.8,
    reasons: [],
    criteria: {},
    created_at: NOW.toISOString(),
    published_at: null,
    decision_due_at: null
  });
  return repos;
}

function highSensitivityLlm() {
  const base = createFakeLlm({ mode: 'normal' });
  const llm = {
    calls: base.calls,
    async complete(request) {
      if (request.purpose !== 'dialogue.decision_support') return base.complete(request);
      const transcript = Array.isArray(request.context && request.context.messages)
        ? request.context.messages
        : [];
      const first = transcript.find(item => item.speaker === 'a_agent' && item.content);
      if (!first) return base.complete(request);
      const payload = {
        inferences: [{
          id: 'inf_1',
          subject: 'a',
          label: '收入观念',
          hypothesis: '可能更看重收入稳定（推测）',
          evidence: [{ round: first.round, speaker: 'a_agent', quote: String(first.content).slice(0, 40) }],
          confidence: 'medium',
          sensitivity: 'high',
          decisionUse: 'human_review_only',
          notFact: true
        }],
        tradeoffs: []
      };
      return { text: JSON.stringify(payload), json: payload, usage: { totalTokens: 120 }, model: 'fake-llm' };
    }
  };
  return llm;
}

function buildEngine({ llm, repos }) {
  return createDialogueEngine({
    repos,
    llm,
    clock,
    logger: silentLogger,
    config: { 'dialogue.max_rounds': 3 }
  });
}

test('decisionSupportReviewItems：纯函数只挑高风险/仅人工项，并映射 subject→用户', () => {
  const items = decisionSupportReviewItems({
    matchId: 'match-9',
    userA: 'u-a',
    userB: 'u-b',
    decisionSupport: {
      inferences: [
        {
          id: 'inf_1', subject: 'a', label: '收入', hypothesis: '可能更看重收入（推测）',
          evidence: [{ round: 1, speaker: 'a_agent', quote: '收入' }],
          confidence: 'medium', sensitivity: 'high', decisionUse: 'human_review_only'
        },
        {
          id: 'inf_2', subject: 'b', label: '表达', hypothesis: '可能习惯先规划（推测）',
          evidence: [{ round: 1, speaker: 'b_agent', quote: '计划' }],
          confidence: 'low', sensitivity: 'normal', decisionUse: 'informational'
        },
        {
          id: 'inf_3', subject: 'b', label: '节奏', hypothesis: '可能偏慢（推测）',
          evidence: [{ round: 1, speaker: 'b_agent', quote: '慢' }],
          confidence: 'low', sensitivity: 'normal', decisionUse: 'human_review_only'
        }
      ]
    }
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].subjectUserId, 'u-a');
  assert.equal(items[0].dedupeKey, 'decision_support:match-9:inf_1');
  assert.equal(items[1].subjectUserId, 'u-b');
  assert.deepEqual(Object.keys(items[0].payload).sort(), [
    'confidence', 'decisionUse', 'evidence', 'hypothesis', 'label', 'matchId', 'sensitivity', 'subjectSide'
  ]);
  assert.ok(items[0].summary.length <= 500);

  assert.deepEqual(decisionSupportReviewItems({ matchId: 'm', decisionSupport: { inferences: [] } }), []);
  assert.deepEqual(decisionSupportReviewItems({}), []);
});

test('高风险推断：对话收尾后入队，subject 与 payload 正确', async () => {
  const repos = seed();
  const created = [];
  repos.reviews = {
    async createItem(input) {
      created.push(input);
      return Object.assign({ id: 'review-1', status: 'pending' }, input);
    }
  };
  const engine = buildEngine({ llm: highSensitivityLlm(), repos });
  const result = await engine.runPair({ matchId: 'match-1', requestId: 'req-1' });
  assert.equal(result.status, 'done');

  assert.equal(created.length, 1);
  const item = created[0];
  assert.equal(item.source, 'decision_support');
  assert.equal(item.sourceId, 'inf_1');
  assert.equal(item.subjectUserId, 'u-a');
  assert.equal(item.matchId, 'match-1');
  assert.equal(item.severity, 'high');
  assert.equal(item.dedupeKey, 'decision_support:match-1:inf_1');
  assert.equal(item.payload.subjectSide, 'a');
  assert.ok(item.summary.length <= 500);
});

test('普通推断：不入队', async () => {
  const repos = seed();
  const created = [];
  repos.reviews = { async createItem(input) { created.push(input); return input; } };
  const engine = buildEngine({ llm: createFakeLlm({ mode: 'normal' }), repos });
  const result = await engine.runPair({ matchId: 'match-1', requestId: 'req-2' });
  assert.equal(result.status, 'done');
  assert.equal(created.length, 0);
});

test('repos.reviews 缺失或抛错：对话仍完成，不阻断主链路', async () => {
  const without = seed();
  const engineWithout = buildEngine({ llm: createFakeLlm({ mode: 'normal' }), repos: without });
  const ok = await engineWithout.runPair({ matchId: 'match-1', requestId: 'req-3' });
  assert.equal(ok.status, 'done');

  const failing = seed();
  failing.reviews = { async createItem() { throw new Error('db down'); } };
  const engineFailing = buildEngine({ llm: highSensitivityLlm(), repos: failing });
  const result = await engineFailing.runPair({ matchId: 'match-1', requestId: 'req-4' });
  assert.equal(result.status, 'done');
  assert.ok(result.verdict.decisionSupport);
});
