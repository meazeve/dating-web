'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createDialogueEngine, assertProjectionSafe } = require('../index.cjs');
const { createFakeRepositories, makeProfile } = require('../../matching/testing/fake-repositories.cjs');
const { createFakeLlm } = require('./fake-llm.cjs');
const { CRITERION_RESULT } = require('../constants.cjs');

const NOW = new Date('2026-12-07T10:00:00Z');
const clock = { now: () => NOW };

function seed(overrides = {}) {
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
  return Object.assign(repos, overrides);
}

function buildEngine({ mode, config = {}, repositories } = {}) {
  const llm = createFakeLlm({ mode });
  const repos = repositories || seed();
  const engine = createDialogueEngine({
    repos,
    llm,
    clock,
    config: { 'dialogue.max_rounds': 3, ...config }
  });
  return { engine, llm, repos };
}

function matchStatus(repos) {
  return repos.state.matches.get('match-1').status;
}

test('正常对话：3 轮、状态 done、理由卡 3~5 条且无假分数', async () => {
  const { engine, llm, repos } = buildEngine({ mode: 'normal' });
  const result = await engine.runPair({ matchId: 'match-1', requestId: 'req-1' });

  assert.equal(result.status, 'done');
  assert.equal(result.rounds, 3);
  assert.equal(result.degraded, false);
  assert.ok(result.verdict.score > 0 && result.verdict.score <= 1);
  assert.ok(result.verdict.reasons.length >= 3 && result.verdict.reasons.length <= 5);
  assert.equal(result.verdict.reasons.filter(item => item.kind === 'uncertainty').length, 1);
  assert.ok(result.verdict.summary.length > 0);
  assert.equal(matchStatus(repos), 'dialogue_running');
  assert.equal(result.interventions.length, 0);

  // 1 次判据规划 + 3 轮 × 2 分身 × 2 次调用（内层判断 + 外层表达）+ 1 次理由卡 + 1 次决策辅助
  assert.equal(llm.calls.filter(item => item.purpose === 'dialogue.criteria_plan').length, 1);
  assert.equal(llm.calls.filter(item => item.purpose === 'dialogue.inner_judge').length, 6);
  assert.equal(llm.calls.filter(item => item.purpose === 'dialogue.outer_express').length, 6);
  assert.equal(llm.calls.filter(item => item.purpose === 'dialogue.reason_card').length, 1);
  assert.equal(llm.calls.filter(item => item.purpose === 'dialogue.decision_support').length, 1);
  assert.equal(llm.calls.filter(item => item.purpose === 'dialogue.moderator').length, 0);

  // 决策辅助只追加字段，且落进会话存档
  assert.ok(result.verdict.decisionSupport);
  assert.equal(result.verdict.decisionSupport.version, 1);
  assert.equal(result.verdict.decisionSupport.source, 'llm');
  const stored = await repos.dialogue.getSession('match-1');
  assert.ok(stored.verdict.decisionSupport);
  assert.equal(stored.verdict.decisionSupport.source, 'llm');

  // 每轮两方各一条消息，说话人只认 a_agent / b_agent
  const messages = await repos.dialogue.listMessages({ sessionId: (await repos.dialogue.getSession('match-1')).id });
  assert.equal(messages.length, 6);
  assert.deepEqual([...new Set(messages.map(item => item.speaker))].sort(), ['a_agent', 'b_agent']);
});

test('判据全部未谈清时不默认通过：unknown → insufficientInfo，且红娘介入信息缺口', async () => {
  const { engine, repos } = buildEngine({
    mode: 'info_gap',
    config: { 'dialogue.plan_via_llm': false, 'dialogue.max_rounds': 3 }
  });
  const result = await engine.runPair({ matchId: 'match-1' });

  assert.equal(result.status, 'done');
  assert.ok(result.verdict.insufficientInfo);
  assert.equal(result.verdict.score, 0);
  assert.ok(result.verdict.criteria.length >= 3);
  assert.ok(result.verdict.criteria.every(item => item.result === CRITERION_RESULT.UNKNOWN), JSON.stringify(result.verdict.criteria));
  assert.equal(result.interventions.length, 1);
  assert.equal(result.interventions[0].kind, 'info_gap');
  assert.equal(result.interventions[0].scored, false);
  const session = await repos.dialogue.getSession('match-1');
  assert.equal(session.verdict.meta.interventions.length, 1);
});

test('红娘介入①无进展：连续两轮 no_info 触发，写 intervention_log 且不打分', async () => {
  const { engine, llm, repos } = buildEngine({ mode: 'stall' });
  const result = await engine.runPair({ matchId: 'match-1' });

  assert.equal(result.status, 'done');
  assert.ok(result.interventions.length >= 1);
  assert.equal(result.interventions[0].kind, 'no_progress');
  assert.equal(result.interventions[0].round, 2);
  assert.equal(result.interventions[0].scored, false);
  assert.equal(result.interventions[0].spokeForUser, false);
  assert.equal(result.interventions[0].visible, false);
  assert.ok(!/%|匹配度|成功率/.test(result.interventions[0].message));
  assert.equal(llm.calls.filter(item => item.purpose === 'dialogue.coach').length, result.interventions.length);
  const stored = await repos.dialogue.getSession('match-1');
  const rows = await repos.dialogue.listMessages({ sessionId: stored.id });
  assert.ok(rows.every(item => item.speaker !== 'moderator'));
});

test('红娘介入②互相回避与③意愿分歧：类型可区分，且每类只介入一次', async () => {
  const avoid = await buildEngine({ mode: 'avoid' }).engine.runPair({ matchId: 'match-1' });
  const avoidKinds = avoid.interventions.map(item => item.kind);
  assert.ok(avoidKinds.includes('mutual_avoidance'), avoidKinds.join(','));
  assert.equal(avoidKinds.filter(kind => kind === 'mutual_avoidance').length, 1);
  for (const kind of ['no_progress', 'mutual_avoidance']) {
    assert.ok(avoidKinds.filter(item => item === kind).length <= 1, `duplicate ${kind}`);
  }

  const gap = await buildEngine({ mode: 'willingness_gap' }).engine.runPair({ matchId: 'match-1' });
  assert.equal(gap.interventions.length, 1);
  assert.equal(gap.interventions[0].kind, 'willingness_gap');
  assert.equal(gap.interventions[0].evidence.willingnessA, 1);
  assert.equal(gap.interventions[0].evidence.willingnessB, 0);
  assert.equal(gap.verdict.willingness.a, 1);
  assert.equal(gap.verdict.willingness.b, 0);
});

test('单轮超时：立即返回 timeout，verdict 为 null（不伪造结论）', async () => {
  const { engine } = buildEngine({ mode: 'hang', config: { 'dialogue.round_timeout_ms': 5 } });
  const result = await engine.runPair({ matchId: 'match-1' });

  assert.equal(result.status, 'timeout');
  assert.equal(result.verdict, null);
  assert.equal(result.reason, 'round_timeout');
  assert.ok(result.tokens.tokens > 0);
  const session = await (async () => engine.evaluate({ matchId: 'match-1' }))();
  assert.equal(session, null);
});

test('token 预算：超过 20000 立即停止，最多 2 次调用', async () => {
  const { engine, llm } = buildEngine({ mode: 'budget', config: { 'dialogue.token_budget': 20000 } });
  const result = await engine.runPair({ matchId: 'match-1' });

  assert.equal(result.status, 'budget_exceeded');
  assert.equal(result.verdict, null);
  assert.equal(result.reason, 'token_budget_exceeded');
  assert.ok(result.tokens.tokens >= 20000, String(result.tokens.tokens));
  // 判据规划 1 次 + 内层判断 1 次（这一枪把预算顶爆）；外层表达不再发请求。
  assert.equal(llm.calls.length, 2);
});

test('外层表达失败/空文本：回退内层 next_action 的兜底话术，对话照常走完', async () => {
  for (const mode of ['express_fail', 'express_empty']) {
    const { engine, llm, repos } = buildEngine({ mode });
    const result = await engine.runPair({ matchId: 'match-1' });

    assert.equal(result.status, 'done', mode);
    assert.equal(result.rounds, 3, mode);
    // 内层判断每轮每方各 1 次；外层每次都发起了调用（报错/空文本都算一次），但引擎不解析外层输出。
    assert.equal(llm.calls.filter(item => item.purpose === 'dialogue.inner_judge').length, 6, mode);
    assert.equal(llm.calls.filter(item => item.purpose === 'dialogue.outer_express').length, 6, mode);
    const session = await repos.dialogue.getSession('match-1');
    const messages = await repos.dialogue.listMessages({ sessionId: session.id });
    assert.equal(messages.length, 6, mode);
    // 兜底话术非空：外层崩了也不会写出空消息或中断整轮。
    assert.ok(messages.every(item => item.content.length > 0), mode);
  }
});

test('LLM 异常：连续失败按 failed 处理，verdict 为 null', async () => {
  const { engine } = buildEngine({ mode: 'throw' });
  const result = await engine.runPair({ matchId: 'match-1' });

  assert.equal(result.status, 'failed');
  assert.equal(result.verdict, null);
  assert.equal(result.reason, 'llm_failed');
});

test('幂等：同一 match 重复运行复用已有 verdict，不再调用模型', async () => {
  const { engine, llm } = buildEngine({ mode: 'normal' });
  const first = await engine.runPair({ matchId: 'match-1' });
  const callsAfterFirst = llm.calls.length;
  const second = await engine.runPair({ matchId: 'match-1' });

  assert.equal(second.reused, true);
  assert.equal(second.status, 'done');
  assert.equal(second.rounds, first.rounds);
  assert.equal(second.verdict.score, first.verdict.score);
  assert.equal(llm.calls.length, callsAfterFirst);
});

test('决策辅助不改判定：开关前后 score/reasons/willingness/criteria 逐字段一致', async () => {
  const pick = verdict => ({
    score: verdict.score,
    reasons: verdict.reasons,
    risks: verdict.risks,
    criteria: verdict.criteria,
    willingness: verdict.willingness,
    summary: verdict.summary,
    uncertainty: verdict.uncertainty,
    insufficientInfo: verdict.insufficientInfo,
    breakdown: verdict.breakdown
  });
  const off = await buildEngine({
    mode: 'normal',
    config: { 'dialogue.decision_support.enabled': false }
  }).engine.runPair({ matchId: 'match-1' });
  const on = await buildEngine({ mode: 'normal' }).engine.runPair({ matchId: 'match-1' });

  assert.equal(off.verdict.decisionSupport, undefined);
  assert.ok(on.verdict.decisionSupport);
  assert.deepEqual(pick(on.verdict), pick(off.verdict));
});

test('决策辅助失败回退 heuristic：LLM 抛错也不影响 verdict', async () => {
  const base = createFakeLlm({ mode: 'normal' });
  const repos = seed();
  const engine = createDialogueEngine({
    repos,
    clock,
    config: { 'dialogue.max_rounds': 3 },
    llm: {
      async complete(request) {
        if (request.purpose === 'dialogue.decision_support') throw new Error('decision support down');
        return base.complete(request);
      }
    }
  });
  const result = await engine.runPair({ matchId: 'match-1' });

  assert.equal(result.status, 'done');
  assert.ok(result.verdict);
  assert.ok(result.verdict.decisionSupport);
  assert.equal(result.verdict.decisionSupport.source, 'heuristic');
});

test('转录权限：参与者可读，非参与者 403；evaluate 返回存档 verdict', async () => {
  const { engine } = buildEngine({ mode: 'normal' });
  const result = await engine.runPair({ matchId: 'match-1' });

  const transcript = await engine.getTranscript({ userId: 'u-a', matchId: 'match-1' });
  assert.equal(transcript.messages.length, 6);
  assert.equal(transcript.status, 'done');
  assert.equal(transcript.summary, result.verdict.summary);

  await assert.rejects(() => engine.getTranscript({ userId: 'u-x', matchId: 'match-1' }), error => error.code === 'FORBIDDEN');
  await assert.rejects(() => engine.runPair({ matchId: 'missing' }), error => error.code === 'NOT_FOUND');

  const verdict = await engine.evaluate({ matchId: 'match-1' });
  assert.ok(verdict && verdict.reasons.length >= 3);
});

test('投影安全：dialogue_plan 里的画像不含出生日期/性别', async () => {
  const { engine, repos } = buildEngine({ mode: 'normal' });
  await engine.runPair({ matchId: 'match-1' });
  const session = await repos.dialogue.getSession('match-1');
  const serialized = JSON.stringify({ a: session.plan.sides.a, b: session.plan.sides.b });
  assertProjectionSafe({ a: session.plan.sides.a, b: session.plan.sides.b });
  assert.ok(!/birth_date|birthDate|gender_preference|"gender"/.test(serialized));
});

test('本人资料注入：记忆/指令/知识库按仓储包裹结构读到，并进提示词', async () => {
  const base = createFakeLlm({ mode: 'normal' });
  const captured = [];
  const llm = {
    async complete(request) {
      captured.push(request);
      return base.complete(request);
    }
  };
  const repos = seed();
  repos.agent = {
    // 真实仓储：入参 { userId }，返回 { items } 包裹，字段为 text / excerpt
    async listMemories({ userId }) {
      assert.equal(userId, 'u-a');
      return { items: [{ text: '家里有只橘猫，周末常带它去公园' }], nextCursor: null };
    },
    async getInstruction({ userId }) {
      assert.equal(userId, 'u-a');
      return { userId, text: '回答简短一点，不要替我保证任何事' };
    },
    async listKnowledge({ userId }) {
      assert.equal(userId, 'u-a');
      return { items: [{ name: '关于我.md', status: 'parsed', excerpt: '周末喜欢爬山和做饭' }], nextCursor: null };
    },
    async findThreadByMatch() { return null; }
  };
  const engine = createDialogueEngine({ repos, llm, clock, config: { 'dialogue.max_rounds': 3 } });
  const result = await engine.runPair({ matchId: 'match-1' });

  assert.equal(result.status, 'done');
  const promptText = captured.map(item => JSON.stringify(item)).join('\n');
  assert.match(promptText, /家里有只橘猫/);
  assert.match(promptText, /回答简短一点，不要替我保证任何事/);
  assert.match(promptText, /关于我\.md: 周末喜欢爬山和做饭/);
});

test('缺资料回问：分身不编造，黑箱对话当场暂停并给本人留幂等提问线程', async () => {
  const threads = new Map();
  const threadMessages = [];
  let seq = 0;
  const repos = seed();
  repos.agent = {
    async findThreadByMatch({ userId, matchId }) {
      for (const row of threads.values()) {
        if (row.userId === userId && row.matchId === matchId) return row;
      }
      return null;
    },
    async createThread({ userId, matchId = null, origin, title }) {
      seq += 1;
      const row = { id: `thread-${seq}`, userId, matchId, origin, title, status: 'open', hasOwnerReply: false };
      threads.set(row.id, row);
      return row;
    },
    async appendThreadMessage({ userId, threadId, role, content, meta = null }) {
      const row = { id: String(threadMessages.length + 1), threadId, role, content, meta };
      threadMessages.push(row);
      return row;
    }
  };

  const { engine, repos: used } = buildEngine({ mode: 'missing_info', repositories: repos });
  const result = await engine.runPair({ matchId: 'match-1' });

  // 缺资料 → 第一轮就中断，不继续黑箱对话，也不伪造 verdict
  assert.equal(result.status, 'paused');
  assert.equal(result.rounds, 1);
  assert.equal(result.verdict, null);
  assert.deepEqual(result.ownerQuestions.map(item => item.topics), [['老家', '过去的感情经历'], ['老家']]);

  assert.equal(threads.size, 2);
  const forA = [...threads.values()].find(row => row.userId === 'u-a');
  const forB = [...threads.values()].find(row => row.userId === 'u-b');
  assert.equal(forA.title, '和小 B匹配时，分身想问你');
  assert.equal(forB.title, '和小 A匹配时，分身想问你');
  assert.equal(forA.origin, 'match');

  assert.equal(threadMessages.length, 2);
  const messageA = threadMessages.find(row => row.threadId === forA.id);
  assert.equal(messageA.role, 'agent');
  assert.deepEqual(messageA.meta.topics, ['老家', '过去的感情经历']);
  assert.match(messageA.content, /「老家」「过去的感情经历」/);
  assert.match(messageA.content, /没敢替你编/);
  assert.match(messageA.content, /这点不回答/);

  // 外层话术承认没提过，不补细节；只聊了第一轮
  const session = await used.dialogue.getSession('match-1');
  assert.equal(session.status, 'paused');
  const rows = await used.dialogue.listMessages({ sessionId: session.id });
  assert.equal(rows.length, 2);
  assert.ok(rows.some(item => /还没跟你提过/.test(item.content)));

  // 本人还没回话：再跑仍暂停，线程与提问消息保持幂等
  const again = await engine.runPair({ matchId: 'match-1' });
  assert.equal(again.status, 'paused');
  assert.equal(threads.size, 2);
  assert.equal(threadMessages.length, 2);

  // 本人回复后（hasOwnerReply）重启：不再因缺资料暂停，正常走完
  forA.hasOwnerReply = true;
  forB.hasOwnerReply = true;
  const resumed = await engine.restartPair({ matchId: 'match-1' });
  assert.equal(resumed.status, 'done');
  assert.equal(resumed.rounds, 3);
  assert.equal(threadMessages.length, 2);
});
