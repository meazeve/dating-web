'use strict';

/**
 * Lane C 局部常量（匹配引擎）
 * ------------------------------------------------------------------
 * PENDING_CONTRACT：以下枚举/默认值尚未进入 `backend/core/constants.cjs`（共享文件只读）。
 * 需要地基确认后迁移的项：
 *   - 门控结果枚举 GATE_RESULT / 门控检查项 GATE_CHECK / 账号级检查 ACCOUNT_CHECK
 *   - 跳过原因 SKIP_REASON（契约 §9.7 `skipped[].reason` 只给了两个示例值）
 *   - 候选与批量参数（candidate_k / pool_limit / pool_split / similarity_weights）
 * 共享文件中已有的（MATCH_STATUSES、PRODUCT_DEFAULTS、LIMITS、deriveAgeBand 等）一律复用，
 * 不在此复制。
 */

const { PRODUCT_DEFAULTS } = require('../../core/constants.cjs');

const PENDING_CONTRACT = Object.freeze([
  'GATE_RESULT',
  'GATE_CHECK',
  'ACCOUNT_CHECK',
  'SKIP_REASON',
  'CANDIDATE_BOUNDS',
  'LOCAL_CONFIG_DEFAULTS',
  'PAIR_CHECK_ORDER'
]);

/** 门控三态。unknown 一律不通过（契约 §5.2 / kb rules）。 */
const GATE_RESULT = Object.freeze({
  PASS: 'pass',
  FAIL: 'fail',
  UNKNOWN: 'unknown'
});

/** 方向性硬门检查项（A→B 与 B→A 各自独立计算，不合并）。 */
const GATE_CHECK = Object.freeze({
  GENDER: 'gender',
  AGE_MINOR: 'age_minor',
  AGE_PREFERENCE: 'age_preference',
  CITY: 'city',
  RELATIONSHIP: 'relationship',
  KIDS: 'kids'
});

/** 账号级（非方向性）入池检查，不参与 scoreMatch，只做前置硬停。 */
const ACCOUNT_CHECK = Object.freeze({
  STATUS: 'status',
  REVIEW: 'review',
  ADMITTED: 'admitted',
  BAN: 'ban',
  BLOCK: 'block',
  QUOTA: 'quota'
});

/** 契约 §9.7 响应里 skipped[].reason 的取值（前两个来自契约原文）。 */
const SKIP_REASON = Object.freeze({
  INSUFFICIENT_FIELDS: 'insufficient_fields',
  MALE_REVIEW_PENDING: 'male_review_pending',
  NOT_ADMITTED: 'not_admitted',
  SUSPENDED: 'suspended',
  BANNED: 'banned',
  WEEKLY_QUOTA_REACHED: 'weekly_quota_reached',
  NO_CANDIDATE: 'no_candidate'
});

const CANDIDATE_BOUNDS = Object.freeze({ MIN_K: 3, MAX_K: 8 });

/**
 * 本地默认配置（PENDING_CONTRACT）。读取顺序仍是 app_config > 环境变量 > 此处默认值，
 * 本文件只提供最后一级，且不绕过 `config.get(key, fallback)`。
 */
const LOCAL_CONFIG_DEFAULTS = Object.freeze({
  'matching.candidate_k': 5,
  'matching.pool_limit': 200,
  // readConfig 里 LOCAL_CONFIG_DEFAULTS 优先于调用方的 fallback，所以这行才是分池口径的真开关。
  'matching.pool_split': 'province',
  /** 分身对话从未跑完（失败/超时/预算）且从未发布给用户：超过这个小时数直接作废，避免僵尸 match 锁住两人。 */
  'matching.dialogue_expiry_hours': Object.freeze({ hours: 24 }),
  /** 字段/标签权重，和为 1；改这里等于改 L2 排序，必须同步评测。 */
  'matching.similarity_weights': Object.freeze({
    tags: 0.3,
    city: 0.12,
    relationship: 0.15,
    kids: 0.13,
    education: 0.08,
    occupation: 0.07,
    height: 0.05,
    age_band: 0.1
  }),
  /** 置信权重饱和点：答满 250 条视为完全可信（duolicious w(n) 的分母）。 */
  'matching.confidence_saturation': 250,
  /** 每个标签折算成多少条「已回答信号」；PENDING_CONTRACT 的本地口径。 */
  'matching.tag_signal_weight': 2
});

/** 检查顺序固定，保证同一输入输出同一份 reasons 顺序。 */
const PAIR_CHECK_ORDER = Object.freeze([
  GATE_CHECK.GENDER,
  GATE_CHECK.AGE_MINOR,
  GATE_CHECK.AGE_PREFERENCE,
  GATE_CHECK.CITY,
  GATE_CHECK.RELATIONSHIP,
  GATE_CHECK.KIDS
]);

/**
 * 读配置：兼容 `{get(key, fallback)}` 与普通对象；读不到则回落到 LOCAL_CONFIG_DEFAULTS /
 * PRODUCT_DEFAULTS / 显式 fallback。
 * @param {{get?:Function}} config
 * @param {string} key
 * @param {*} fallback
 */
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

/**
 * PRODUCT_DEFAULTS 里的条目是 `{value: {...}}` 形状，config.get 也可能返回同形状；
 * 统一取内层 value。
 */
function readConfigValue(config, key, fallback) {
  const raw = readConfig(config, key, fallback);
  if (raw && typeof raw === 'object' && !Array.isArray(raw) &&
      Object.prototype.hasOwnProperty.call(raw, 'value') && Object.keys(raw).length === 1) {
    return raw.value;
  }
  return raw;
}

module.exports = Object.freeze({
  PENDING_CONTRACT,
  GATE_RESULT,
  GATE_CHECK,
  ACCOUNT_CHECK,
  SKIP_REASON,
  CANDIDATE_BOUNDS,
  LOCAL_CONFIG_DEFAULTS,
  PAIR_CHECK_ORDER,
  readConfig,
  readConfigValue
});
