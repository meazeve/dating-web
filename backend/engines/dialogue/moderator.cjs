'use strict';

/**
 * 红娘（协调者）：死锁识别 + 介入记录 + 输出护栏。
 *
 * 死锁四类：无进展 / 意愿分歧 / 互相回避 / 信息缺口（任务书另列三类介入，
 * 本实现把「无进展」与「互相回避」归为同一族的中止型介入，测试覆盖三类起）。
 *
 * 红线（每次介入都要过一遍护栏）：
 *   - 不打分：任何 score / 百分比 / 成功率字段直接丢弃；
 *   - 不替用户表态：命中「他其实想见你 / 你们应该见面」类表达整条作废；
 *   - 不编造：needsHuman 标记后交给真人补充队列，不伪造答案；
 *   - 每次介入都写 intervention_log（随 verdict 落库 + 一条 moderator 消息）。
 */

const { INTERVENTION_KIND, REASON_CARD_BANNED_WORDS, CRITERION_RESULT } = require('./constants.cjs');

const SCORE_PATTERN = /\d{1,3}\s*%|成功率|匹配度|合适度|分数|打分/;
const SPEAK_FOR_USER = [/他其实想见你/, /她其实想见你/, /你们应该见面/, /你们必须见/, /替你(决定|表态)/];

/** 从轮次记录里统计信号。 */
function summarizeSignals(rounds) {
  const turns = [];
  for (const round of rounds) {
    for (const side of ['a', 'b']) {
      const turn = round[side];
      if (turn) turns.push({ round: round.round, side, ...turn });
    }
  }
  const deflection = { a: 0, b: 0 };
  const noInfo = { a: 0, b: 0 };
  for (const turn of turns) {
    if (turn.signal === 'deflect') deflection[turn.side] += 1;
    if (turn.signal === 'no_info') noInfo[turn.side] += 1;
  }
  return { turns, deflection, noInfo };
}

/**
 * 死锁判定。返回 null 表示还能继续聊。
 * @param {{rounds:Array, criteria:Array, interventions:Array}} input
 */
function detectDeadlock({ rounds, criteria, interventions = [] }) {
  const played = rounds.filter(round => round && (round.a || round.b));
  if (played.length < 2) return null;
  const { deflection, noInfo } = summarizeSignals(played);
  const already = new Set(interventions.map(item => item.kind));

  const lastTwo = played.slice(-2);
  const stalls = lastTwo.every(round => {
    const turns = [round.a, round.b].filter(Boolean);
    return turns.length > 0 && turns.every(turn => turn.signal === 'no_info' || turn.signal === 'deflect');
  });
  if (stalls && !already.has(INTERVENTION_KIND.NO_PROGRESS)) {
    return {
      kind: INTERVENTION_KIND.NO_PROGRESS,
      evidence: { stalledRounds: lastTwo.map(round => round.round), noInfo }
    };
  }

  const mutualAvoid = deflection.a >= 2 && deflection.b >= 2;
  if (mutualAvoid && !already.has(INTERVENTION_KIND.MUTUAL_AVOIDANCE)) {
    return { kind: INTERVENTION_KIND.MUTUAL_AVOIDANCE, evidence: { deflection } };
  }

  const willingnessA = played.map(round => round.a && round.a.willingness).filter(value => typeof value === 'number');
  const willingnessB = played.map(round => round.b && round.b.willingness).filter(value => typeof value === 'number');
  if (willingnessA.length && willingnessB.length) {
    const a = willingnessA[willingnessA.length - 1];
    const b = willingnessB[willingnessB.length - 1];
    if (Math.abs(a - b) >= 0.5 && !already.has(INTERVENTION_KIND.WILLINGNESS_GAP)) {
      return { kind: INTERVENTION_KIND.WILLINGNESS_GAP, evidence: { willingnessA: a, willingnessB: b } };
    }
  }

  const unknowns = (criteria || []).filter(item => item.result === CRITERION_RESULT.UNKNOWN).length;
  if (unknowns >= 2 && !already.has(INTERVENTION_KIND.INFO_GAP)) {
    return { kind: INTERVENTION_KIND.INFO_GAP, evidence: { unknowns } };
  }

  return null;
}

/**
 * 介入内容护栏：不合规的字段丢弃，不合规的句子作废。
 * @returns {{ok:boolean, message:string|null, followUp:string|null, needsHuman:boolean, dropped:string[]}}
 */
function guardModeratorReply(parsed) {
  const dropped = [];
  if (!parsed || typeof parsed !== 'object') return { ok: false, message: null, followUp: null, needsHuman: true, dropped: ['unparsed'] };

  for (const key of ['score', 'matchScore', 'willingness', 'probability', 'successRate']) {
    if (Object.prototype.hasOwnProperty.call(parsed, key)) dropped.push(`field:${key}`);
  }

  const message = typeof parsed.message === 'string' ? parsed.message.trim() : '';
  const followUp = typeof parsed.followUp === 'string' ? parsed.followUp.trim() : '';
  if (!message) return { ok: false, message: null, followUp: null, needsHuman: true, dropped: [...dropped, 'empty_message'] };

  const banned = [
    ...REASON_CARD_BANNED_WORDS.filter(word => message.includes(word)),
    ...SPEAK_FOR_USER.filter(pattern => pattern.test(message)).map(pattern => String(pattern))
  ];
  if (banned.length) return { ok: false, message: null, followUp: null, needsHuman: true, dropped: [...dropped, ...banned.map(item => `banned:${item}`)] };
  if (SCORE_PATTERN.test(message) || SCORE_PATTERN.test(followUp)) {
    return { ok: false, message: null, followUp: null, needsHuman: true, dropped: [...dropped, 'scoring_language'] };
  }

  return {
    ok: true,
    message: message.slice(0, 120),
    followUp: followUp ? followUp.slice(0, 60) : null,
    needsHuman: Boolean(parsed.needsHuman),
    dropped
  };
}

/** 护栏失败时的确定性兜底话术（不依赖模型，不含分数与表态）。 */
const FALLBACK_TEXT = Object.freeze({
  [INTERVENTION_KIND.NO_PROGRESS]: '这条好像聊不动，先放着，等见面时再确认。',
  [INTERVENTION_KIND.MUTUAL_AVOIDANCE]: '你们都在绕开这个话题，先换个更轻的聊吧。',
  [INTERVENTION_KIND.WILLINGNESS_GAP]: '你们对见面的意愿不太一样，先把差异说清楚再决定。',
  [INTERVENTION_KIND.INFO_GAP]: '有一处双方都没说清楚，这条先记为待补充。'
});

function fallbackIntervention(kind, needsHuman = true) {
  return {
    ok: true,
    message: FALLBACK_TEXT[kind] || '这条先记为待补充。',
    followUp: '同一对用户这点会在见面时再确认。',
    needsHuman,
    dropped: ['fallback']
  };
}

/**
 * 写入 intervention_log 的条目（结构化，便于审计；不含聊天原文以外的隐私）。
 */
function interventionLogEntry({ kind, evidence, reply, round, at }) {
  return Object.freeze({
    kind,
    round,
    at: at instanceof Date ? at.toISOString() : at,
    message: reply.message,
    followUp: reply.followUp,
    needsHuman: Boolean(reply.needsHuman),
    evidence: Object.freeze({ ...(evidence || {}) }),
    scored: false,
    spokeForUser: false
  });
}

module.exports = Object.freeze({
  detectDeadlock,
  guardModeratorReply,
  fallbackIntervention,
  interventionLogEntry,
  summarizeSignals
});
