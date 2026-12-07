'use strict';

/**
 * 任务书 §2 的对外 API：createDialogueEngine({llm, clock, config})
 *   - planCriteria：3~5 条 kb 判据（question/judge/weight）
 *   - run：默认 9 轮双分身对话 + 四类红娘仲裁 + 硬预算 + 结果卡
 * 全部离线：确定性 fake llm，clock 注入，不真实 sleep。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createDialogueEngine } = require('../index.cjs');
const { createFakeLlm } = require('./fake-llm.cjs');
const { makeProfile } = require('../../matching/testing/fake-repositories.cjs');
const { hasCriterion } = require('../kb.cjs');
const { CRITERION_RESULT, INTERVENTION_KIND } = require('../constants.cjs');

const NOW = new Date('2026-12-07T10:00:00Z');
const CLOCK = { now: () => NOW };

function profiles() {
  const a = makeProfile({ userId: 'u-a', displayName: '小 A', tags: ['爬山', '咖啡'] });
  const b = makeProfile({
    userId: 'u-b',
    displayName: '小 B',
    tags: ['爬山', '独立电影'],
    fields: { gender: 'male', gender_preference: ['female'], city: '上海', occupation: '后端工程师' }
  });
  return { a, b };
}

function build({ mode = 'normal', config = {}, clock = CLOCK } = {}) {
  const llm = createFakeLlm({ mode });
  const engine = createDialogueEngine({
    llm,
    clock,
    config: { 'dialogue.max_rounds': 5, ...config }
  });
  return { engine, llm };
}

function assertNoScoring(text) {
  assert.ok(!/%|匹配度|成功率|合适度|分数/.test(text), text);
}

test('工厂可无仓储：planCriteria / run 存在；runPair 无仓储时显式报错', async () => {
  const { engine } = build();
  assert.equal(typeof engine.planCriteria, 'function');
  assert.equal(typeof engine.run, 'function');
  await assert.rejects(
    () => engine.runPair({ matchId: 'm-1' }),
    error => error.code === 'VALIDATION_ERROR'
  );
});

test('planCriteria：3~5 条、ID 来自 kb、judge 是可判定枚举、weight 在 [0,1]', () => {
  const { engine } = build();
  const { a, b } = profiles();
  const plan = engine.planCriteria({ selfProfile: a, targetProfile: b });

  assert.ok(plan.length >= 3 && plan.length <= 5, String(plan.length));
  assert.equal(new Set(plan.map(item => item.id)).size, plan.length);
  for (const item of plan) {
    assert.ok(hasCriterion(item.id), item.id);
    assert.equal(typeof item.question, 'string');
    assert.ok(item.question.length > 0);
    assert.equal(typeof item.judge, 'string');
    assert.ok(item.judge.includes('unknown'));
    assert.ok(item.weight >= 0 && item.weight <= 1);
    assert.equal(typeof item.passSignal, 'string');
    assert.equal(typeof item.failSignal, 'string');
  }
});

test('planCriteria：反向（B 看 A）同样可用，且不依赖模型调用', () => {
  const { engine, llm } = build();
  const { a, b } = profiles();
  const forward = engine.planCriteria({ selfProfile: a, targetProfile: b });
  const backward = engine.planCriteria({ selfProfile: b, targetProfile: a });
  assert.ok(forward.length >= 3 && backward.length >= 3);
  assert.equal(llm.calls.length, 0);
});

test('run：3~5 轮、A/B 交替、判据结果三态、verdict 结构完整', async () => {
  const { engine } = build();
  const { a, b } = profiles();
  const result = await engine.run({ a, b });

  assert.equal(result.status, 'done');
  assert.ok(result.rounds >= 3 && result.rounds <= 5, String(result.rounds));
  assert.ok(result.turns.length >= result.rounds * 2);

  const agentTurns = result.turns.filter(turn => turn.speaker === 'a_agent' || turn.speaker === 'b_agent');
  assert.equal(agentTurns.length, result.rounds * 2);
  for (const round of new Set(agentTurns.map(turn => turn.round))) {
    const speakers = agentTurns.filter(turn => turn.round === round).map(turn => turn.speaker);
    assert.deepEqual(speakers, ['a_agent', 'b_agent']);
  }

  assert.ok(result.criteriaResults.length >= 3 && result.criteriaResults.length <= 5);
  for (const item of result.criteriaResults) {
    assert.ok([CRITERION_RESULT.PASS, CRITERION_RESULT.FAIL, CRITERION_RESULT.UNKNOWN].includes(item.result));
    assert.ok(hasCriterion(item.id));
  }

  assert.ok(result.verdict);
  assert.ok(result.verdict.score >= 0 && result.verdict.score <= 1);
  assert.ok(Array.isArray(result.verdict.reasons) && result.verdict.reasons.length >= 3);
  assert.ok(Array.isArray(result.verdict.risks));
  assert.ok(Array.isArray(result.verdict.criteria));
  assert.equal(result.interventionLog.length, 0);
  // 确定性路径只挂 heuristic（不额外调模型）
  assert.ok(result.verdict.decisionSupport);
  assert.equal(result.verdict.decisionSupport.source, 'heuristic');
});

test('默认至少 9 轮：不配置轮数时跑满 9 轮，A/B 各 9 次发言', async () => {
  const llm = createFakeLlm({ mode: 'normal' });
  const engine = createDialogueEngine({ llm, clock: CLOCK });
  const { a, b } = profiles();
  const result = await engine.run({ a, b });

  assert.equal(result.status, 'done');
  assert.equal(result.rounds, 9);
  const agentTurns = result.turns.filter(turn => turn.speaker === 'a_agent' || turn.speaker === 'b_agent');
  assert.equal(agentTurns.length, 18);
});

test('结果卡：≤3 条、含判据通过项 + 一个不确定项、无文学化空话', async () => {
  const { engine } = build();
  const { a, b } = profiles();
  const result = await engine.run({ a, b });

  const card = result.reasonCard;
  assert.ok(card.items.length >= 2 && card.items.length <= 3);
  assert.equal(card.hasPass, true);
  assert.equal(card.hasUncertainty, true);
  assert.equal(card.items.filter(item => item.kind === 'uncertainty').length, 1);
  assert.ok(card.items.some(item => item.kind === 'criterion_pass'));
  for (const item of card.items) {
    assert.equal(typeof item.text, 'string');
    assert.ok(item.text.length > 0);
    assertNoScoring(item.text);
    assert.ok(!/命中注定|天造地设|灵魂伴侣|绝配|完美|百分百|一定|必然/.test(item.text), item.text);
  }
});

test('unknown 不算通过：全部 unknown 时 score=0、insufficientInfo=true、无 pass 判据', async () => {
  const { engine } = build({ mode: 'info_gap' });
  const { a, b } = profiles();
  const result = await engine.run({ a, b });

  assert.equal(result.status, 'done');
  assert.ok(result.criteriaResults.length >= 3);
  assert.ok(result.criteriaResults.every(item => item.result === CRITERION_RESULT.UNKNOWN));
  assert.equal(result.verdict.score, 0);
  assert.equal(result.verdict.insufficientInfo, true);
  // 双方分身没有都同意，红娘不触发总结：没有理由卡、没有 summary。
  assert.equal(result.reasonCard, null);
  assert.equal(result.verdict.summary, null);
  assert.equal(result.verdict.agentConsent.mutual, false);
  assert.ok(result.unresolved.length >= 3);
  for (const item of result.unresolved) {
    assert.ok(hasCriterion(item.id));
    assert.ok(typeof item.handling === 'string');
  }
});

test('红娘①无进展：连续两轮 no_info 触发 no_progress，留痕且不打分/不替用户表态', async () => {
  const { engine } = build({ mode: 'stall' });
  const { a, b } = profiles();
  const result = await engine.run({ a, b });

  assert.ok(result.interventionLog.some(item => item.kind === INTERVENTION_KIND.NO_PROGRESS));
  for (const entry of result.interventionLog) {
    assert.equal(entry.scored, false);
    assert.equal(entry.spokeForUser, false);
    assert.equal(typeof entry.round, 'number');
    assert.ok(entry.at);
    assertNoScoring(entry.message);
    assert.ok(entry.evidence && typeof entry.evidence === 'object');
  }
  // 红娘默认不出现在对话里：内部提示只进 interventionLog，不写 turns。
  assert.ok(!result.turns.some(turn => turn.speaker === 'moderator'));
  assert.ok(result.interventionLog.every(entry => entry.visible === false));
});

test('红娘②互相回避：双方连续 deflect 触发 mutual_avoidance，同类只介入一次', async () => {
  const { engine } = build({ mode: 'avoid' });
  const { a, b } = profiles();
  const result = await engine.run({ a, b });
  const kinds = result.interventionLog.map(item => item.kind);

  assert.ok(kinds.includes(INTERVENTION_KIND.MUTUAL_AVOIDANCE), kinds.join(','));
  assert.equal(kinds.filter(kind => kind === INTERVENTION_KIND.MUTUAL_AVOIDANCE).length, 1);
});

test('红娘③意愿分歧：willingness 1 vs 0 触发 willingness_gap，聊满 3 轮后终止判定', async () => {
  const { engine } = build({ mode: 'willingness_gap' });
  const { a, b } = profiles();
  const result = await engine.run({ a, b });

  assert.equal(result.interventionLog.length, 1);
  assert.equal(result.interventionLog[0].kind, INTERVENTION_KIND.WILLINGNESS_GAP);
  assert.equal(result.interventionLog[0].evidence.willingnessA, 1);
  assert.equal(result.interventionLog[0].evidence.willingnessB, 0);
  assert.equal(result.verdict.willingness.a, 1);
  assert.equal(result.verdict.willingness.b, 0);
  assert.ok(result.rounds >= 3);
  assert.equal(result.status, 'done');
});

test('红娘④信息缺口：≥2 条 unknown 触发 info_gap，并进入 unresolved 队列', async () => {
  const { engine } = build({ mode: 'info_gap' });
  const { a, b } = profiles();
  const result = await engine.run({ a, b });

  assert.equal(result.interventionLog.length, 1);
  assert.equal(result.interventionLog[0].kind, INTERVENTION_KIND.INFO_GAP);
  assert.equal(result.interventionLog[0].needsHuman, true);
  assert.ok(result.unresolved.length >= 2);
  assertNoScoring(result.interventionLog[0].message);
});

test('预算熔断：每对 token >20000 立即出 verdict，最多 2 次调用', async () => {
  const { engine, llm } = build({ mode: 'budget', config: { 'dialogue.token_budget': 20000 } });
  const { a, b } = profiles();
  const result = await engine.run({ a, b });

  assert.equal(result.status, 'budget_exceeded');
  assert.ok(result.tokens.tokens >= 20000, String(result.tokens.tokens));
  assert.equal(result.tokens.calls <= 2, true);
  assert.equal(llm.calls.length <= 2, true);
  assert.ok(result.verdict, '超预算仍保留审计用 verdict');
  // 预算熔断时拿不到双方完整表态，不触发红娘总结。
  assert.equal(result.reasonCard, null);
  assert.equal(result.verdict.agentConsent.mutual, false);
});

test('单轮超时：clock 驱动（不真实 sleep），连续超时返回 timeout 且不伪造 verdict', async () => {
  let ticks = 0;
  const clock = {
    now: () => new Date(NOW.getTime() + ticks),
    setTimeout: fn => {
      const handle = setImmediate(() => { ticks += 8000; fn(); });
      return handle;
    },
    clearTimeout: handle => clearImmediate(handle)
  };
  const { engine } = build({ mode: 'hang', clock, config: { 'dialogue.max_rounds': 3 } });
  const { a, b } = profiles();
  const result = await engine.run({ a, b });

  assert.equal(result.status, 'timeout');
  assert.equal(result.verdict, null);
  assert.equal(result.reasonCard, null);
  assert.ok(result.tokens.tokens > 0);
});

test('LLM 异常：连续失败返回 failed，不伪造 verdict', async () => {
  const { engine } = build({ mode: 'throw' });
  const { a, b } = profiles();
  const result = await engine.run({ a, b });

  assert.equal(result.status, 'failed');
  assert.equal(result.verdict, null);
});

test('判据前置校验：自造 ID / 条数越界直接拒绝（不得绕过 kb）', async () => {
  const { engine } = build();
  const { a, b } = profiles();
  await assert.rejects(
    () => engine.run({ a, b, planA: [{ id: 'C99' }, { id: 'C01' }, { id: 'C02' }] }),
    /unknown criterion id/
  );
  await assert.rejects(
    () => engine.run({ a, b, planA: [{ id: 'C01' }, { id: 'C02' }] }),
    /3-5/
  );
  await assert.rejects(
    () => engine.run({ a, b, planA: ['C01', 'C02', 'C03', 'C04', 'C05', 'C06'] }),
    /3-5/
  );
});

test('显式 planA/planB 生效：criteriaResults 与 plan 对齐，并保持 3~5 条', async () => {
  const { engine } = build({ config: { 'dialogue.max_rounds': 3 } });
  const { a, b } = profiles();
  const planA = [{ id: 'C02' }, { id: 'C04' }, { id: 'C09' }];
  const planB = [{ id: 'C02' }, { id: 'C05' }, { id: 'C20' }];
  const result = await engine.run({ a, b, planA, planB });

  assert.equal(result.status, 'done');
  assert.deepEqual(result.criteriaResults.map(item => item.id), ['C02', 'C04', 'C09', 'C05', 'C20']);
  assert.ok(result.criteriaResults.length <= 5);
});

test('确定性：同一对重复 2 次，判据/verdict/结果卡完全一致', async () => {
  const { a, b } = profiles();
  const first = await build().engine.run({ a, b });
  const second = await build().engine.run({ a, b });

  assert.deepEqual(first.criteriaResults, second.criteriaResults);
  assert.deepEqual(first.verdict, second.verdict);
  assert.deepEqual(first.reasonCard, second.reasonCard);
  assert.deepEqual(first.interventionLog, second.interventionLog);
});

test('投影安全：plan 与 turns 不含出生日期/性别取向；模型不参与打分（verdict 来源标注 deterministic）', async () => {
  const { engine } = build();
  const { a, b } = profiles();
  const result = await engine.run({ a, b });
  const serialized = JSON.stringify({ plan: result.plan, turns: result.turns });

  assert.ok(!/birth_date|birthDate|gender_preference|genderPreference/.test(serialized));
  assert.ok(!/"gender"\s*:/.test(serialized));
  assert.equal(result.verdict.meta.source, 'deterministic');
  assert.equal(result.reasonCardSource, 'template');
});
