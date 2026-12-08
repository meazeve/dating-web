'use strict';

/**
 * 判据前置：对话开始前为每一方选 3~5 条判据 + 每轮话题，写入 dialogue_plan。
 *
 * 规则来源：kb/data/criteria.json 的 rules / topics.json 的 rules
 *   - 每方 3~5 条，来自 kb 既有判据，**不得自造 ID**；
 *   - V 阶段未覆盖 3 个话题前不进 R；
 *   - 敏感话题（sensitive=2）不进前两轮；
 *   - unknown 不默认通过（result 初始为 null，未判即 unknown）。
 *
 * 纯函数：只读 kb 与画像投影，不调模型、不读时间。
 */

const kb = require('./kb.cjs');
const { CRITERION_RESULT, readConfig, numberConfig, LOCAL_CONFIG_DEFAULTS } = require('./constants.cjs');
const { projectPeer } = require('../matching/profile.cjs');
const { pickCriteria } = require('../../matching/criteria.cjs');

const PLAN_VERSION = 1;

function clampCriteriaCount(config) {
  const min = Math.max(3, numberConfig(config, 'dialogue.criteria_min', LOCAL_CONFIG_DEFAULTS['dialogue.criteria_min']));
  const max = Math.min(5, numberConfig(config, 'dialogue.criteria_max', LOCAL_CONFIG_DEFAULTS['dialogue.criteria_max']));
  return { min: Math.min(min, max), max };
}

/**
 * 结构化字段已经能回答的判据不再问（避免把对话变成审讯）。
 * 只做保守判断：能确定「已经一致」或「已经明确冲突」的才跳过。
 */
function alreadyAnswered(criterion, a, b) {
  if (criterion.id === 'C01') {
    if (a.wantsKids && b.wantsKids) return true; // 婚育已由 L0 硬门处理
  }
  if (criterion.id === 'C23' || criterion.id === 'C24' || criterion.id === 'C25') {
    if (a.city && b.city && a.city !== b.city) return true; // 异地已由城市硬门处理
  }
  return false;
}

/**
 * 判据能否放进分身对话：依赖实名/举报/地理后台核验的判据（probe 明确标注
 * 「不做对话探测 / 不直接问 / 由 L0 计算」）不占轮次，否则会永远 unknown 并卡死同意。
 */
const NON_PROBE_PATTERN = /不做对话探测|不直接问|由 L0 地理计算/;

function isDialogueProbe(criterion) {
  return !NON_PROBE_PATTERN.test(String(criterion && criterion.probe || ''));
}

function eligibleCriterion(criterion, a, b) {
  return isDialogueProbe(criterion) && !alreadyAnswered(criterion, a, b);
}

function selectCriteria({ a, b, config }) {
  const { max } = clampCriteriaCount(config);
  // 规则真源在 backend/matching/criteria.cjs：gate ≤ 2、weight 降序、总数 ≤ max。
  const candidates = kb.orderedCriteria().filter(criterion => eligibleCriterion(criterion, a, b));
  const picked = pickCriteria(a, b, [], max, { candidates });
  const chosen = Array.isArray(picked) ? picked.slice() : [];
  // 兜底：极端情况下（全部被判为已回答 / 候选不足）补到 3 条下限，仍然保持 gate ≤ 2。
  // 已由结构化资料回答的判据放最后；后台核验类判据永不补进对话。
  if (chosen.length < 3) {
    let gateCount = chosen.filter(item => item.type === 'gate').length;
    const pool = kb.orderedCriteria()
      .filter(isDialogueProbe)
      .sort((x, y) => Number(eligibleCriterion(y, a, b)) - Number(eligibleCriterion(x, a, b)));
    for (const criterion of pool) {
      if (chosen.length >= 3) break;
      if (chosen.some(item => item.id === criterion.id)) continue;
      if (criterion.type === 'gate') {
        if (gateCount >= 2) continue;
        gateCount += 1;
      }
      chosen.push(criterion);
    }
  }
  return chosen;
}

/**
 * 每轮话题：先 S，再 V，R 之前要求 V 已覆盖 ≥3 个话题；X 只插一次且在 2~3 轮。
 */
function planRounds(maxRounds, seed) {
  const s = kb.topicsForStage('S', { maxSensitive: 0 });
  const v = kb.topicsForStage('V', { maxSensitive: 1 });
  const r = kb.topicsForStage('R', { maxSensitive: 1 });
  const x = kb.topicsForStage('X', { maxSensitive: 0 });

  const order = [s[seed % Math.max(1, s.length)], s[(seed + 1) % Math.max(1, s.length)], v[seed % Math.max(1, v.length)]];
  if (maxRounds >= 4) order.push(v[(seed + 1) % Math.max(1, v.length)]);
  if (maxRounds >= 5) order.push(v[(seed + 2) % Math.max(1, v.length)]);
  while (order.length < maxRounds) order.push(v[order.length % Math.max(1, v.length)]);

  const rounds = order.map((topic, index) => ({ round: index + 1, topicId: topic ? topic.id : null }));
  // X 只在第 2~3 轮插入一次
  if (x.length && rounds.length >= 3) {
    const slot = 1; // rounds[1] = 第 2 轮
    rounds[slot] = { round: 2, topicId: x[seed % x.length].id };
  }
  // R 阶段：只有「R 之前」已经覆盖 ≥3 个 V 话题才允许（5 轮排不下，就不进 R）
  const stageOf = id => (kb.getTopic(id) ? kb.getTopic(id).stage : null);
  const vCoveredBefore = rounds.slice(0, -1).filter(item => stageOf(item.topicId) === 'V').length;
  if (vCoveredBefore >= 3 && r.length && rounds.length) {
    rounds[rounds.length - 1] = { round: rounds.length, topicId: r[seed % r.length].id };
  }
  return rounds;
}

function toCriterionEntry(criterion) {
  return {
    id: criterion.id,
    group: criterion.group,
    svr_stage: criterion.svr_stage,
    type: criterion.type,
    weight_default: Number(criterion.weight_default),
    question: criterion.question,
    probe: criterion.probe,
    pass_signal: criterion.pass_signal,
    fail_signal: criterion.fail_signal,
    unknown_handling: criterion.unknown_handling,
    ask_direction: criterion.ask_direction,
    result: null,
    note: null
  };
}

/**
 * 生成 dialogue_plan。
 * @param {{a:object,b:object,config?:object,promptVersions?:object}} input
 */
function buildPlan({ a, b, config = {}, promptVersions = null }) {
  const versions = promptVersions || require('../../prompts/dialogue/index.cjs').PROMPT_VERSIONS;
  const maxRounds = Math.max(3, Math.min(12, numberConfig(config, 'dialogue.max_rounds', 9)));
  const minRounds = Math.min(maxRounds, Math.max(3, numberConfig(config, 'dialogue.min_rounds', 9)));
  const selected = selectCriteria({ a, b, config });
  if (selected.length < 3) throw new Error('dialogue plan requires at least 3 criteria from kb');
  const entries = selected.map(toCriterionEntry);
  const seed = (a.userId.charCodeAt(0) + b.userId.charCodeAt(0)) % 6;
  const rounds = planRounds(maxRounds, seed);

  return Object.freeze({
    version: PLAN_VERSION,
    promptVersions: Object.freeze({ ...versions }),
    kb: Object.freeze({ criteria: kb.meta().criteriaVersion, topics: kb.meta().topicsVersion }),
    maxRounds,
    minRounds,
    rounds: Object.freeze(rounds),
    sides: Object.freeze({
      a: Object.freeze({
        direction: 'a2b',
        self: Object.freeze(projectPeer(a, 'after_mutual')),
        peer: Object.freeze(projectPeer(b, 'after_mutual')),
        criteria: Object.freeze(entries.map(item => Object.freeze({ ...item })))
      }),
      b: Object.freeze({
        direction: 'b2a',
        self: Object.freeze(projectPeer(b, 'after_mutual')),
        peer: Object.freeze(projectPeer(a, 'after_mutual')),
        criteria: Object.freeze(entries.map(item => Object.freeze({ ...item })))
      })
    }),
    // 扁平列表只放判定所需字段，verdict 逐条回填
    criteria: Object.freeze(entries.map(item => Object.freeze({
      id: item.id,
      type: item.type,
      weight: item.weight_default,
      result: null
    })))
  });
}

/**
 * 校验 plan：判据 3~5 条、ID 必须存在于 kb、结果只能是 pass/fail/unknown。
 * @returns {{ok:boolean, errors:string[]}}
 */
function validatePlan(plan) {
  const errors = [];
  if (!plan || typeof plan !== 'object') return { ok: false, errors: ['plan is not an object'] };
  const ids = new Set();
  const lists = [
    Array.isArray(plan.criteria) ? plan.criteria : null,
    plan.sides && plan.sides.a && Array.isArray(plan.sides.a.criteria) ? plan.sides.a.criteria : null,
    plan.sides && plan.sides.b && Array.isArray(plan.sides.b.criteria) ? plan.sides.b.criteria : null
  ];
  for (const list of lists) {
    if (!list) { errors.push('criteria list missing'); continue; }
    if (list.length < 3 || list.length > 5) errors.push(`criteria count ${list.length} out of 3..5`);
    for (const item of list) {
      if (!kb.hasCriterion(item.id)) errors.push(`unknown criterion id ${item.id}`);
      ids.add(item.id);
      if (item.result !== null && item.result !== undefined && !Object.values(CRITERION_RESULT).includes(item.result)) {
        errors.push(`invalid result ${item.result}`);
      }
    }
  }
  if (ids.size < 3) errors.push('fewer than 3 distinct criteria');
  return { ok: errors.length === 0, errors };
}

/**
 * 用 LLM 的建议重排/裁剪 plan（可选）。只接受 kb 内已有 ID；不合法则原样返回。
 * 传入 a/b 时同样过滤后台核验类与结构化资料已回答的判据，避免把 C01/C05 塞回来。
 * @param {object} plan
 * @param {string[]} suggestedIds
 * @param {{a?:object,b?:object}} [profiles]
 */
function applyPlanSuggestion(plan, suggestedIds, profiles = {}) {
  if (!Array.isArray(suggestedIds)) return plan;
  const { a, b } = profiles || {};
  const valid = suggestedIds.filter(id => kb.hasCriterion(id));
  const allowed = (a && b)
    ? valid.filter(id => eligibleCriterion(kb.getCriterion(id), a, b))
    : valid.filter(id => isDialogueProbe(kb.getCriterion(id)));
  const unique = [...new Set(allowed)];
  if (unique.length < 3 || unique.length > 5) return plan;
  const existing = plan.criteria.map(item => item.id);
  if (unique.every(id => existing.includes(id)) && unique.length === existing.length &&
      unique.every((id, index) => id === existing[index])) {
    return plan;
  }
  const entries = unique.map(id => {
    const criterion = kb.getCriterion(id);
    return Object.freeze(toCriterionEntry(criterion));
  });
  return Object.freeze({
    ...plan,
    sides: Object.freeze({
      a: Object.freeze({ ...plan.sides.a, criteria: Object.freeze(entries.map(item => Object.freeze({ ...item }))) }),
      b: Object.freeze({ ...plan.sides.b, criteria: Object.freeze(entries.map(item => Object.freeze({ ...item }))) })
    }),
    criteria: Object.freeze(entries.map(item => Object.freeze({
      id: item.id, type: item.type, weight: item.weight_default, result: null
    }))),
    planSource: 'llm_adjusted'
  });
}

module.exports = Object.freeze({
  buildPlan,
  validatePlan,
  applyPlanSuggestion,
  planRounds,
  selectCriteria,
  alreadyAnswered,
  isDialogueProbe,
  eligibleCriterion,
  clampCriteriaCount,
  PLAN_VERSION,
  readConfig
});
