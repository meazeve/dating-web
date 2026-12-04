'use strict';

/**
 * Lane C 局部常量（对话引擎）。
 * PENDING_CONTRACT：这些枚举/默认值尚未进入 backend/core/constants.cjs（共享文件只读）。
 * 需要地基确认后迁移：会话运行态、判据结果枚举、红娘介入类型、
 * 预算/超时/轮次上下限（契约 §11.4 只给 DIALOGUE_MAX_ROUNDS=5）。
 */

const { LIMITS, PRODUCT_DEFAULTS } = require('../../core/constants.cjs');

const PENDING_CONTRACT = Object.freeze([
  'RUN_STATUS',
  'CRITERION_RESULT',
  'INTERVENTION_KIND',
  'SPEAKERS',
  'LOCAL_CONFIG_DEFAULTS',
  'REASON_CARD_BANNED_WORDS',
  'CONFIDENCE',
  'SEVERITY',
  'SENSITIVITY',
  'DECISION_USE'
]);

/** runPair 的返回状态（不是 session.status，session 只认 pending/running/done/failed）。 */
const RUN_STATUS = Object.freeze({
  DONE: 'done',
  FAILED: 'failed',
  TIMEOUT: 'timeout',
  BUDGET_EXCEEDED: 'budget_exceeded',
  INSUFFICIENT_INFO: 'insufficient_info'
});

const SESSION_STATUS = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed'
});

const CRITERION_RESULT = Object.freeze({
  PASS: 'pass',
  FAIL: 'fail',
  UNKNOWN: 'unknown'
});

/** 红娘介入三类（+ 一个细分）：都不打分、不替用户表态。 */
const INTERVENTION_KIND = Object.freeze({
  NO_PROGRESS: 'no_progress',
  MUTUAL_AVOIDANCE: 'mutual_avoidance',
  WILLINGNESS_GAP: 'willingness_gap',
  INFO_GAP: 'info_gap'
});

const SPEAKERS = Object.freeze(['a_agent', 'b_agent', 'moderator']);

/** 决策辅助（decisionSupport）枚举：只是给用户看的推测等级，不参与任何计算。 */
const CONFIDENCE = Object.freeze({ LOW: 'low', MEDIUM: 'medium', HIGH: 'high' });
const SEVERITY = Object.freeze({ LOW: 'low', MEDIUM: 'medium', HIGH: 'high' });
const SENSITIVITY = Object.freeze({ NORMAL: 'normal', HIGH: 'high' });
const DECISION_USE = Object.freeze({ INFORMATIONAL: 'informational', HUMAN_REVIEW_ONLY: 'human_review_only' });

const LOCAL_CONFIG_DEFAULTS = Object.freeze({
  'dialogue.max_rounds': LIMITS.DIALOGUE_MAX_ROUNDS,
  'dialogue.min_rounds': 3,
  'dialogue.criteria_min': LIMITS.DIALOGUE_CRITERIA_MIN,
  'dialogue.criteria_max': LIMITS.DIALOGUE_CRITERIA_MAX,
  'dialogue.token_budget': 20000,
  'dialogue.round_timeout_ms': 8000,
  'dialogue.max_interventions': 3,
  'dialogue.history_summary_chars': 600,
  'dialogue.plan_via_llm': true,
  'dialogue.decision_support.enabled': true,
  'dialogue.decision_support.max_inferences': 3,
  'dialogue.decision_support.max_tradeoffs': 2,
  'dialogue.decision_support.max_tokens': 500
});

/** 理由卡黑名单：命中即视为「文学化夸张」，整条理由作废。 */
const REASON_CARD_BANNED_WORDS = Object.freeze([
  '命中注定', '天造地设', '天生一对', '灵魂伴侣', '绝配', '完美', '宿命', '唯一',
  '一定', '必然', '百分百', '百分之百', '成功率', '大概率会成'
]);

function readConfig(config, key, fallback) {
  if (config && typeof config.get === 'function') {
    const value = config.get(key);
    if (value !== undefined && value !== null) return value;
  } else if (config && typeof config === 'object' && Object.prototype.hasOwnProperty.call(config, key)) {
    const value = config[key];
    if (value !== undefined && value !== null) return value;
  }
  if (Object.prototype.hasOwnProperty.call(LOCAL_CONFIG_DEFAULTS, key)) return LOCAL_CONFIG_DEFAULTS[key];
  if (Object.prototype.hasOwnProperty.call(PRODUCT_DEFAULTS, key)) return PRODUCT_DEFAULTS[key].value;
  return fallback;
}

function numberConfig(config, key, fallback) {
  const raw = readConfig(config, key, fallback);
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

module.exports = Object.freeze({
  PENDING_CONTRACT,
  RUN_STATUS,
  SESSION_STATUS,
  CRITERION_RESULT,
  INTERVENTION_KIND,
  SPEAKERS,
  CONFIDENCE,
  SEVERITY,
  SENSITIVITY,
  DECISION_USE,
  LOCAL_CONFIG_DEFAULTS,
  REASON_CARD_BANNED_WORDS,
  readConfig,
  numberConfig
});
