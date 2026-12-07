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
const REPEAT_LIMIT = 3;
const LOW_DENSITY_CHARS = 8;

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

/** 归一化一句话：去空白/标点/表情，只比较「说的信息」是否同一句。 */
function normalizeUtterance(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

/**
 * 红娘静默监测（开源 agent 仿真对话里的常见问题）：
 *   - repeat_3：同一句信息在连续低进展轮次里出现 3 次以上；
 *   - low_density：最近两轮全是 no_info/deflect，或短句兜底占比过高；
 *   - over_probe：同一判据连续三轮追问仍没结论。
 * 只返回问题类型，不产出用户可见的话；红娘默认不出现在对话里。
 */
function detectDialogueIssue({ rounds, criteria, interventions = [] }) {
  const played = (rounds || []).filter(round => round && (round.a || round.b));
  if (played.length < 2) return null;
  const deadlock = detectDeadlock({ rounds: played, criteria, interventions });
  if (deadlock) return deadlock;

  const already = new Set((interventions || []).map(item => item.kind));
  const recent = played.slice(-3);
  const lowProgress = recent.length >= 2 && recent.every(round => {
    const turns = [round.a, round.b].filter(Boolean);
    return turns.length > 0 && turns.every(turn => turn.signal !== 'new_info');
  });
  // 判据一条都没推进时，即使双方都说 new_info，也要检查是不是在复读同一句。
  const noCriteriaProgress = !(criteria || []).some(item => item.result !== null && item.result !== undefined);

  if ((lowProgress || noCriteriaProgress) && !already.has(INTERVENTION_KIND.REPEAT_3)) {
    const counts = new Map();
    for (const round of recent) {
      for (const side of ['a', 'b']) {
        const turn = round[side];
        const text = normalizeUtterance(turn && turn.utterance);
        if (text.length < 4) continue;
        const entry = counts.get(text) || { count: 0, sample: turn.utterance };
        entry.count += 1;
        counts.set(text, entry);
      }
    }
    for (const [text, entry] of counts) {
      if (entry.count >= REPEAT_LIMIT) {
        return {
          kind: INTERVENTION_KIND.REPEAT_3,
          evidence: { repeated: String(entry.sample).slice(0, 40), count: entry.count, normalized: text.slice(0, 40) }
        };
      }
    }
  }

  if (!already.has(INTERVENTION_KIND.LOW_DENSITY)) {
    const lastTwo = played.slice(-2);
    const noSignal = lastTwo.every(round => {
      const turns = [round.a, round.b].filter(Boolean);
      return turns.length > 0 && turns.every(turn => turn.signal === 'no_info' || turn.signal === 'deflect');
    });
    const shortTurns = lastTwo.flatMap(round => [round.a, round.b].filter(Boolean))
      .filter(turn => normalizeUtterance(turn.utterance).length < LOW_DENSITY_CHARS);
    if (noSignal || shortTurns.length >= 3) {
      return { kind: INTERVENTION_KIND.LOW_DENSITY, evidence: { noSignal, shortTurns: shortTurns.length } };
    }
  }

  if (!already.has(INTERVENTION_KIND.OVER_PROBE)) {
    const asked = new Map();
    for (const round of played.slice(-4)) {
      for (const side of ['a', 'b']) {
        const turn = round[side];
        if (!turn || !turn.criterionId) continue;
        asked.set(turn.criterionId, (asked.get(turn.criterionId) || 0) + 1);
      }
    }
    for (const [criterionId, count] of asked) {
      const item = (criteria || []).find(entry => entry.id === criterionId);
      if (count >= 3 && item && item.result === CRITERION_RESULT.UNKNOWN) {
        return { kind: INTERVENTION_KIND.OVER_PROBE, evidence: { criterionId, count } };
      }
    }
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
  [INTERVENTION_KIND.INFO_GAP]: '有一处双方都没说清楚，这条先记为待补充。',
  [INTERVENTION_KIND.LOW_DENSITY]: '最近两轮信息量太低，换一个具体问题。',
  [INTERVENTION_KIND.REPEAT_3]: '同一句已经重复三次，换一个没聊过的点。',
  [INTERVENTION_KIND.OVER_PROBE]: '这条已经追问三次，先放下，换话题。'
});

/** 红娘给分身的内部提示：只对后续轮次生效，不进入对话记录。 */
const FALLBACK_COACHING = Object.freeze({
  [INTERVENTION_KIND.NO_PROGRESS]: '最近两轮没有新信息。请给一个具体细节，或换一个没覆盖的角度；不要重复上一轮句式。',
  [INTERVENTION_KIND.MUTUAL_AVOIDANCE]: '双方都在回避同一个话题。先接住对方，再把话题降一档；对方明确不想聊就放过。',
  [INTERVENTION_KIND.WILLINGNESS_GAP]: '双方见面的意愿不一致。不要再追问意愿；把已知差异说清楚，其余留给本人决定。',
  [INTERVENTION_KIND.INFO_GAP]: '有一条关键信息双方都没说清。下一轮只补这一条，问法要具体；补不到就记为待确认。',
  [INTERVENTION_KIND.LOW_DENSITY]: '最近两轮信息密度太低。下一轮请给出一个生活细节或具体安排，再问一个开放问题；不要只说「差不多」「看情况」。',
  [INTERVENTION_KIND.REPEAT_3]: '同一句信息已经重复三次。停止复述，换一个还没聊到的具体点；不要重复对方刚说过的话。',
  [INTERVENTION_KIND.OVER_PROBE]: '同一条判据已经追问三次仍没有答案。停止追问，换话题，或直接记为待本人确认。'
});

function fallbackCoaching(kind) {
  return FALLBACK_COACHING[kind] || '下一轮换一个具体、没聊过的点，不要重复。';
}

/**
 * 内部教练输出的护栏：只接受给分身的动作指令，不接受分数/替用户表态。
 * @returns {{ok:boolean, guidance:string, needsHuman:boolean, dropped:string[]}}
 */
function guardCoachReply(parsed, kind) {
  const dropped = [];
  if (!parsed || typeof parsed !== 'object') {
    return { ok: true, guidance: fallbackCoaching(kind), needsHuman: true, dropped: ['unparsed'] };
  }
  for (const key of ['score', 'matchScore', 'probability', 'successRate']) {
    if (Object.prototype.hasOwnProperty.call(parsed, key)) dropped.push(`field:${key}`);
  }
  const guidance = typeof parsed.guidance === 'string' ? parsed.guidance.trim() : '';
  const banned = [
    ...REASON_CARD_BANNED_WORDS.filter(word => guidance.includes(word)),
    ...SPEAK_FOR_USER.filter(pattern => pattern.test(guidance)).map(pattern => String(pattern))
  ];
  if (!guidance || banned.length || SCORE_PATTERN.test(guidance)) {
    if (!guidance) dropped.push('empty_guidance');
    if (banned.length) dropped.push(...banned.map(item => `banned:${item}`));
    if (SCORE_PATTERN.test(guidance)) dropped.push('scoring_language');
    return { ok: true, guidance: fallbackCoaching(kind), needsHuman: true, dropped };
  }
  return {
    ok: true,
    guidance: guidance.slice(0, 120),
    needsHuman: Boolean(parsed.needsHuman),
    dropped
  };
}

/** 写入 intervention_log 的静默条目：visible=false，用户侧 API 不下发。 */
function coachLogEntry({ kind, evidence, guidance, needsHuman, round, at }) {
  return Object.freeze({
    kind,
    round,
    at: at instanceof Date ? at.toISOString() : at,
    guidance,
    // 兼容旧字段：message 只留在内部审计里，前端不会再展示。
    message: guidance,
    evidence: Object.freeze({ ...(evidence || {}) }),
    needsHuman: Boolean(needsHuman),
    visible: false,
    scored: false,
    spokeForUser: false
  });
}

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
  detectDialogueIssue,
  guardModeratorReply,
  guardCoachReply,
  fallbackIntervention,
  fallbackCoaching,
  interventionLogEntry,
  coachLogEntry,
  summarizeSignals
});
