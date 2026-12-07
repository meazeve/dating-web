'use strict';

/**
 * L4 理由卡 + verdict。
 *
 * 结构固定：判据结论 + 共同点 + **一个**不确定性（共 3~5 条）。
 * 依据：契约 §11.4（verdict 至少含 score/reasons/risks/criteria）、
 *      docs/筛选清单与提示词.md ② 的 reason 规则（可追溯、禁空泛形容）。
 * 禁止文学化夸张：命中黑名单整条作废，改用确定性模板。
 */

const { CRITERION_RESULT, REASON_CARD_BANNED_WORDS } = require('./constants.cjs');

const SENSITIVE_PATTERNS = [
  /\d{4}-\d{2}-\d{2}/g, // 出生日期
  /性别[:：]\s*\S+/g,
  /生日[:：]\s*\S+/g,
  /身份证\S*/g
];

/** summary 是给用户看的亲友口吻段落（80~180 字），上限给到 200 字，避免截断成半句。 */
const SUMMARY_MAX_CHARS = 200;

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function sanitizeText(text, maxChars) {
  if (typeof text !== 'string') return null;
  let value = text.trim();
  if (!value) return null;
  for (const pattern of SENSITIVE_PATTERNS) value = value.replace(pattern, '');
  value = value.replace(/\s+/g, ' ').trim();
  if (!value) return null;
  if (REASON_CARD_BANNED_WORDS.some(word => value.includes(word))) return null;
  return value.slice(0, maxChars);
}

const GROUP_FALLBACK = Object.freeze({
  pass: group => `在「${group}」这一点上，两边说法是一致的`,
  fail: group => `在「${group}」这一点上，两边说法对不上`,
  unknown: group => `「${group}」这一条双方都没说清楚`
});

/**
 * 计算 verdict。
 * @param {object} input
 * @param {Array<{id:string,type:string,weight:number,group?:string,result:string}>} input.criteria
 * @param {{a:number|null,b:number|null}} input.willingness
 * @param {Array} [input.judgements] LLM 逐条说明 [{criterionId,result,note}]
 * @param {string[]} [input.commonGrounds]
 * @param {string|null} [input.uncertainty]
 * @param {string[]} [input.risks]
 * @param {string|null} [input.summary]
 * @param {string} [input.recommendation] LLM 三选一：invest | pass | conditional
 * @param {string[]} [input.conditions] conditional 时「满足什么才考虑」的具体条件
 * @param {{interventions?:Array, promptVersions?:object, rounds?:number, tokens?:object}} [input.meta]
 */
function buildVerdict(input) {
  const criteria = input.criteria || [];
  const notes = new Map();
  for (const item of input.judgements || []) {
    const note = sanitizeText(item.note, 40);
    if (note) notes.set(item.criterionId, note);
  }

  const weightTotal = criteria.reduce((sum, item) => sum + (Number(item.weight) || 0), 0);
  let weightedPass = 0;
  let gateFailed = false;
  let passCount = 0;
  let unknownCount = 0;
  let failCount = 0;
  for (const item of criteria) {
    const weight = Number(item.weight) || 0;
    if (item.result === CRITERION_RESULT.PASS) {
      weightedPass += weight;
      passCount += 1;
    } else if (item.result === CRITERION_RESULT.UNKNOWN || item.result === null || item.result === undefined) {
      unknownCount += 1;
    } else if (item.result === CRITERION_RESULT.FAIL) {
      failCount += 1;
      if (item.type === 'gate') gateFailed = true;
    }
  }

  const criteriaScore = gateFailed || weightTotal === 0 ? 0 : weightedPass / weightTotal;
  const willingnessA = typeof input.willingness.a === 'number' ? input.willingness.a : null;
  const willingnessB = typeof input.willingness.b === 'number' ? input.willingness.b : null;
  const measured = [willingnessA, willingnessB].filter(value => value !== null);
  const willingnessAvg = measured.length ? measured.reduce((sum, value) => sum + value, 0) / measured.length : 0.5;
  const score = clamp01(criteriaScore * (0.5 + 0.5 * clamp01(willingnessAvg)));

  const reasons = buildReasons({
    criteria,
    notes,
    passCount,
    failCount,
    unknownCount,
    commonGrounds: input.commonGrounds || [],
    uncertainty: input.uncertainty
  });

  const risks = (input.risks || []).map(item => sanitizeText(item, 40)).filter(Boolean).slice(0, 3);
  // 双方分身没有都点头时，红娘不触发总结：summary 必须留空，不给用户伪造结论。
  const summary = input.summarySuppressed
    ? null
    : (sanitizeText(input.summary, SUMMARY_MAX_CHARS) ||
      `${passCount}/${criteria.length} 条判据谈清楚，${unknownCount} 条还待确认`);
  const agentConsent = input.agentConsent && typeof input.agentConsent === 'object'
    ? Object.freeze({
      a: input.agentConsent.a === true,
      b: input.agentConsent.b === true,
      mutual: input.agentConsent.mutual === true
    })
    : null;
  const privateThinking = input.privateThinking && typeof input.privateThinking === 'object'
    ? Object.freeze({
      a: Object.freeze(Array.isArray(input.privateThinking.a) ? input.privateThinking.a.map(item => Object.freeze({ ...item })) : []),
      b: Object.freeze(Array.isArray(input.privateThinking.b) ? input.privateThinking.b.map(item => Object.freeze({ ...item })) : [])
    })
    : null;

  /* 结论三选一：LLM 给了合法值就用；没给就按证据推——硬门挂了=pass，unknown 多=conditional，其余=invest。 */
  const RECOMMENDATIONS = ['invest', 'pass', 'conditional'];
  const llmRecommendation = RECOMMENDATIONS.includes(input.recommendation) ? input.recommendation : null;
  let recommendation = llmRecommendation;
  if (!recommendation) {
    recommendation = gateFailed ? 'pass'
      : (unknownCount >= 3 || criteriaScore < 0.5 ? 'conditional' : 'invest');
  }
  /* 证据不足以支持 invest 时降级为 conditional，不许硬投。 */
  if (recommendation === 'invest' && (gateFailed || unknownCount >= 3)) recommendation = 'conditional';
  /* conditions 只在 LLM 的 recommendation 合法且是 conditional 时采纳；否则清空（确定性兜底自己补）。 */
  const conditions = llmRecommendation === 'conditional'
    ? (input.conditions || []).map(item => sanitizeText(item, 60)).filter(Boolean).slice(0, 3)
    : [];
  if (recommendation === 'conditional' && conditions.length === 0) {
    const unknownLabels = criteria
      .filter(item => item.result === CRITERION_RESULT.UNKNOWN || item.result === null || item.result === undefined)
      .map(item => item.group || item.question || item.id)
      .filter(Boolean);
    if (unknownLabels.length) conditions.push(`把「${unknownLabels[0]}」聊出明确说法`);
    else conditions.push('再聊一两轮，把没说清的事说清');
  }

  return Object.freeze({
    score,
    recommendation,
    conditions: Object.freeze(conditions),
    reasons: Object.freeze(reasons),
    risks: Object.freeze(risks),
    criteria: Object.freeze(criteria.map(item => Object.freeze({
      id: item.id,
      result: item.result === null || item.result === undefined ? CRITERION_RESULT.UNKNOWN : item.result
    }))),
    willingness: Object.freeze({ a: willingnessA, b: willingnessB, average: willingnessAvg }),
    summary,
    uncertainty: reasons.find(item => item.kind === 'uncertainty')?.text || null,
    insufficientInfo: unknownCount >= 3,
    breakdown: Object.freeze({
      weightTotal,
      weightedPass: Number(weightedPass.toFixed(4)),
      criteriaScore: Number(criteriaScore.toFixed(4)),
      gateFailed,
      passCount,
      failCount,
      unknownCount,
      willingnessFactor: Number((0.5 + 0.5 * clamp01(willingnessAvg)).toFixed(4)),
      formula: 'criteriaScore * (0.5 + 0.5 * willingnessAvg)；unknown 不给分；gate 类 fail 直接 0'
    }),
    ...(agentConsent ? { agentConsent } : {}),
    ...(privateThinking ? { privateThinking } : {}),
    meta: Object.freeze({ ...(input.meta || {}) })
  });
}

function buildReasons({ criteria, notes, passCount, failCount, unknownCount, commonGrounds, uncertainty }) {
  const reasons = [];
  const push = (kind, text) => {
    const clean = sanitizeText(text, 60);
    if (!clean) return;
    if (reasons.some(item => item.text === clean)) return;
    reasons.push({ kind, text: clean });
  };

  // A. 判据结论（最多 3 条，先 pass 后 fail，unknown 留到「不确定性」）
  const passes = criteria.filter(item => item.result === CRITERION_RESULT.PASS);
  const fails = criteria.filter(item => item.result === CRITERION_RESULT.FAIL);
  for (const item of passes.slice(0, 3)) {
    const group = item.group || item.id;
    push('criterion', notes.get(item.id) ? `${GROUP_FALLBACK.pass(group)}：${notes.get(item.id)}` : GROUP_FALLBACK.pass(group));
  }
  if (fails.length && reasons.length < 3) {
    const item = fails[0];
    const group = item.group || item.id;
    push('criterion', notes.get(item.id) ? `${GROUP_FALLBACK.fail(group)}：${notes.get(item.id)}` : GROUP_FALLBACK.fail(group));
  }

  // B. 共同点（最多 2 条，且给「不确定性」预留一席，总量不超 5）
  const commonBudget = Math.max(0, 4 - reasons.length);
  for (const item of (commonGrounds || []).slice(0, Math.min(2, commonBudget))) {
    push('common', `共同点：${item}`);
  }

  // C. 一个不确定性（必须恰好一条）
  const unknownItem = criteria.find(item => item.result === CRITERION_RESULT.UNKNOWN || item.result === null || item.result === undefined);
  const uncertaintyText = sanitizeText(uncertainty, 50) ||
    (unknownItem ? GROUP_FALLBACK.unknown(unknownItem.group || unknownItem.id) + '，建议见面时确认' : null);
  if (uncertaintyText) push('uncertainty', uncertaintyText);

  // 兜底：至少 3 条，用可追溯的计数陈述补齐（不编造内容）
  if (reasons.length < 3) {
    push('criterion', `本轮覆盖 ${criteria.length} 条判据，${passCount} 条一致、${failCount} 条不一致、${unknownCount} 条待确认`);
  }
  if (reasons.length < 3) {
    push('uncertainty', '双方都还有没聊到的部分，先按目前已聊的内容判断');
  }
  if (reasons.length < 3) {
    push('criterion', `目前只确认了 ${passCount} 条一致点，信息还不够充分`);
  }

  return reasons.slice(0, 5);
}

/**
 * 结果卡（给用户看的「为什么值得见」）：最多 3 条，且必须同时含
 *   - 至少一条判据通过项（有 pass 时）；
 *   - 恰好一条不确定项。
 * 文案只允许「判据 + 事实」模板，禁止文学化夸张与分数。
 *
 * @param {{criteria?:Array, verdict?:object, uncertainty?:string|null, commonGrounds?:string[], max?:number}} input
 */
function buildReasonCard(input = {}) {
  const criteria = Array.isArray(input.criteria) ? input.criteria : [];
  const max = Number.isFinite(input.max) ? Math.max(2, Math.min(3, input.max)) : 3;
  const items = [];
  const push = (kind, text, criterionId) => {
    const clean = sanitizeText(text, 60);
    if (!clean) return;
    if (items.some(item => item.text === clean)) return;
    items.push({ kind, text: clean, criterionId: criterionId || null });
  };

  const passes = criteria.filter(item => item.result === CRITERION_RESULT.PASS);
  for (const item of passes.slice(0, max - 1)) {
    const label = item.question || item.group || item.id;
    const note = sanitizeText(item.note, 30);
    push('criterion_pass', note ? `「${label}」说法一致：${note}` : `「${label}」上双方说法一致`, item.id);
  }

  if (!items.length) {
    for (const ground of (input.commonGrounds || []).slice(0, 1)) {
      push('common', `共同点：${ground}`);
    }
  }

  const unknownItem = criteria.find(item => item.result === CRITERION_RESULT.UNKNOWN ||
    item.result === null || item.result === undefined);
  const unknownLabel = unknownItem ? (unknownItem.question || unknownItem.group || unknownItem.id) : null;
  const uncertaintyText = sanitizeText(input.uncertainty, 50) ||
    (unknownLabel ? `「${unknownLabel}」还没聊透，建议见面时确认` : '还有没聊到的部分，建议见面时确认');
  if (uncertaintyText) push('uncertainty', uncertaintyText, unknownItem ? unknownItem.id : null);

  return Object.freeze({
    items: Object.freeze(items.slice(0, max).map(item => Object.freeze(item))),
    count: Math.min(items.length, max),
    hasPass: items.some(item => item.kind === 'criterion_pass'),
    hasUncertainty: items.some(item => item.kind === 'uncertainty'),
    uncertainty: items.find(item => item.kind === 'uncertainty') || null
  });
}

module.exports = Object.freeze({ buildVerdict, buildReasonCard, sanitizeText, clamp01, GROUP_FALLBACK });
