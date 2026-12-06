'use strict';

/**
 * L0 硬门（方向性）。
 *
 * 规则来源：契约 §5.2 / §11.3、docs/双向匹配打分算法设计.md §2、
 * kb/data/criteria.json 的 rules（gate 类判据 A→B / B→A 独立计算）。
 *
 * 关键约定：
 *   1. 方向性：gate(A→B) 与 gate(B→A) 各算各的，不合并成一个总分再卡阈值。
 *   2. unknown 不通过：缺字段、置信度不足、undisclosed 一律记 unknown，
 *      `scoreMatch` 只接受两个 'pass'（见 backend/matching/score.cjs）。
 *   3. 敏感字段不外泄：gender / gender_preference / birth_date 只出现在
 *      `audit.details` 的**字段名**里，reason 文案不写这些字段的取值。
 */

const { GATE_RESULT, GATE_CHECK, ACCOUNT_CHECK, SKIP_REASON } = require('./constants.cjs');
const { provinceOf } = require('../../core/constants.cjs');
const { gateConfidence } = require('./profile.cjs');

/** wants_kids 归为三态：明确要 / 明确不要 / 开放（可谈）。 */
function kidsStance(value) {
  if (value === 'yes') return 'yes';
  if (value === 'no') return 'no';
  if (value === 'maybe' || value === 'undecided') return 'open';
  return null;
}

function check(result, checkName, code, extra) {
  return { check: checkName, status: result, code, ...(extra || {}) };
}

/**
 * 单方向门控：from 想不想见 to。
 * @returns {{direction:'a2b'|'b2a', status:string, checks:Array}}
 */
function evaluateDirection(from, to, options = {}) {
  const minConfidence = Number.isFinite(options.minConfidence) ? options.minConfidence : 0.8;
  const strictGender = options.strictGender !== false;
  const checks = [];

  // 1) 双向性别取向（strict_gender_gate 关闭时只记录不拦）
  if (!strictGender) {
    checks.push(check(GATE_RESULT.PASS, GATE_CHECK.GENDER, 'gender_gate_disabled'));
  } else if (from.genderPreference.length === 0) {
    checks.push(check(GATE_RESULT.UNKNOWN, GATE_CHECK.GENDER, 'gender_preference_missing', { field: 'gender_preference' }));
  } else if (!to.gender) {
    checks.push(check(GATE_RESULT.UNKNOWN, GATE_CHECK.GENDER, 'gender_missing', { field: 'gender' }));
  } else if (to.gender === 'undisclosed') {
    checks.push(check(GATE_RESULT.UNKNOWN, GATE_CHECK.GENDER, 'gender_undisclosed', { field: 'gender' }));
  } else if ((gateConfidence(from, 'gender_preference') ?? 0) < minConfidence) {
    checks.push(check(GATE_RESULT.UNKNOWN, GATE_CHECK.GENDER, 'low_confidence_gender_preference', {
      field: 'gender_preference', confidence: gateConfidence(from, 'gender_preference')
    }));
  } else if ((gateConfidence(to, 'gender') ?? 0) < minConfidence) {
    checks.push(check(GATE_RESULT.UNKNOWN, GATE_CHECK.GENDER, 'low_confidence_gender', {
      field: 'gender', confidence: gateConfidence(to, 'gender')
    }));
  } else if (!from.genderPreference.includes(to.gender)) {
    checks.push(check(GATE_RESULT.FAIL, GATE_CHECK.GENDER, 'gender_not_in_preference', { field: 'gender_preference' }));
  } else {
    checks.push(check(GATE_RESULT.PASS, GATE_CHECK.GENDER, 'gender_mutual'));
  }

  // 2) 18+（法定硬门，unknown 不通过）
  if (!Number.isFinite(to.age)) {
    checks.push(check(GATE_RESULT.UNKNOWN, GATE_CHECK.AGE_MINOR, 'age_missing', { field: 'birth_date' }));
  } else if (to.age < 18) {
    checks.push(check(GATE_RESULT.FAIL, GATE_CHECK.AGE_MINOR, 'under_18', { field: 'birth_date' }));
  } else {
    checks.push(check(GATE_RESULT.PASS, GATE_CHECK.AGE_MINOR, 'adult'));
  }

  // 3) 年龄偏好（未设置 = 不限制；设置了但对方年龄未知 = unknown）
  if (!from.agePreference) {
    checks.push(check(GATE_RESULT.PASS, GATE_CHECK.AGE_PREFERENCE, 'age_preference_unspecified'));
  } else if (!Number.isFinite(to.age)) {
    checks.push(check(GATE_RESULT.UNKNOWN, GATE_CHECK.AGE_PREFERENCE, 'age_missing', { field: 'birth_date' }));
  } else if (to.age < from.agePreference.min || to.age > from.agePreference.max) {
    checks.push(check(GATE_RESULT.FAIL, GATE_CHECK.AGE_PREFERENCE, 'age_out_of_range', { field: 'age_preference' }));
  } else {
    checks.push(check(GATE_RESULT.PASS, GATE_CHECK.AGE_PREFERENCE, 'age_in_range'));
  }

  // 4) 省份 / 池（产品确认 2026-12-06：省份是硬门槛，同城加分但不强制；
  //    缺城市 = unknown；未收录城市回退为「市名即省名」，即退化为同城硬门）
  const expectedCity = from.cityPreference || from.city;
  if (!expectedCity || !to.city) {
    checks.push(check(GATE_RESULT.UNKNOWN, GATE_CHECK.CITY, 'city_missing', { field: 'city' }));
  } else if (provinceOf(expectedCity) !== provinceOf(to.city)) {
    checks.push(check(GATE_RESULT.FAIL, GATE_CHECK.CITY, 'province_mismatch', { field: 'city' }));
  } else {
    checks.push(check(GATE_RESULT.PASS, GATE_CHECK.CITY, expectedCity === to.city ? 'city_same' : 'province_same'));
  }

  // 5) 关系期待（都写了才谈得上兼容；没写 = unknown，不默认通过）
  if (from.relationshipStatus.length === 0 || to.relationshipStatus.length === 0) {
    checks.push(check(GATE_RESULT.UNKNOWN, GATE_CHECK.RELATIONSHIP, 'relationship_missing', { field: 'relationship_status' }));
  } else {
    const shared = from.relationshipStatus.filter(item => to.relationshipStatus.includes(item));
    if (shared.length === 0) {
      checks.push(check(GATE_RESULT.FAIL, GATE_CHECK.RELATIONSHIP, 'relationship_incompatible', { field: 'relationship_status' }));
    } else {
      checks.push(check(GATE_RESULT.PASS, GATE_CHECK.RELATIONSHIP, 'relationship_shared', { shared }));
    }
  }

  // 6) 婚育硬门：明确 yes × 明确 no 直接不匹配；未表态算 unknown
  const fromStance = kidsStance(from.wantsKids);
  const toStance = kidsStance(to.wantsKids);
  if (!fromStance || !toStance) {
    checks.push(check(GATE_RESULT.UNKNOWN, GATE_CHECK.KIDS, 'kids_unstated', { field: 'wants_kids' }));
  } else if ((fromStance === 'yes' && toStance === 'no') || (fromStance === 'no' && toStance === 'yes')) {
    checks.push(check(GATE_RESULT.FAIL, GATE_CHECK.KIDS, 'kids_conflict', { field: 'wants_kids' }));
  } else {
    checks.push(check(GATE_RESULT.PASS, GATE_CHECK.KIDS, 'kids_compatible', { from: fromStance, to: toStance }));
  }

  return { direction: options.direction || 'a2b', status: aggregate(checks), checks };
}

/** fail 优先于 unknown，unknown 优先于 pass。 */
function aggregate(checks) {
  if (checks.some(item => item.status === GATE_RESULT.FAIL)) return GATE_RESULT.FAIL;
  if (checks.some(item => item.status === GATE_RESULT.UNKNOWN)) return GATE_RESULT.UNKNOWN;
  return GATE_RESULT.PASS;
}

/**
 * 账号级入池检查（非方向性；契约 §4.8 / §6.1 / §11.3）。
 * @returns {{eligible:boolean, reason:string|null, checks:Array}}
 */
function checkAccountEligibility(profile, options = {}) {
  const maleRequiresReview = options.maleRequiresReview !== false;
  const checks = [];

  if (profile.status !== 'active') {
    const reason = profile.status === 'suspended' ? SKIP_REASON.SUSPENDED : SKIP_REASON.NOT_ADMITTED;
    checks.push({ check: ACCOUNT_CHECK.STATUS, status: GATE_RESULT.FAIL, code: 'status_' + profile.status });
    return { eligible: false, reason, checks };
  }
  checks.push({ check: ACCOUNT_CHECK.STATUS, status: GATE_RESULT.PASS, code: 'status_active' });

  const needsReview = maleRequiresReview && profile.gender === 'male';
  if (needsReview && profile.reviewStatus === 'pending') {
    checks.push({ check: ACCOUNT_CHECK.REVIEW, status: GATE_RESULT.FAIL, code: 'review_pending' });
    return { eligible: false, reason: SKIP_REASON.MALE_REVIEW_PENDING, checks };
  }
  if (profile.reviewStatus === 'rejected') {
    checks.push({ check: ACCOUNT_CHECK.REVIEW, status: GATE_RESULT.FAIL, code: 'review_rejected' });
    return { eligible: false, reason: SKIP_REASON.NOT_ADMITTED, checks };
  }
  checks.push({ check: ACCOUNT_CHECK.REVIEW, status: GATE_RESULT.PASS, code: 'review_ok' });

  if (profile.admitted !== true) {
    checks.push({ check: ACCOUNT_CHECK.ADMITTED, status: GATE_RESULT.FAIL, code: 'not_admitted' });
    return { eligible: false, reason: SKIP_REASON.NOT_ADMITTED, checks };
  }
  checks.push({ check: ACCOUNT_CHECK.ADMITTED, status: GATE_RESULT.PASS, code: 'admitted' });

  if (profile.gender === 'undisclosed') {
    checks.push({ check: ACCOUNT_CHECK.ADMITTED, status: GATE_RESULT.FAIL, code: 'gender_undisclosed' });
    return { eligible: false, reason: SKIP_REASON.NOT_ADMITTED, checks };
  }

  return { eligible: true, reason: null, checks };
}

/** 封禁：active 且 scope 属于 matching/all 才算拦（login 封禁在 API 层处理）。 */
function banBlocksMatching(ban) {
  if (!ban) return false;
  const status = ban.status || 'active';
  if (status !== 'active') return false;
  const scope = ban.scope || 'all';
  return scope === 'matching' || scope === 'all';
}

module.exports = Object.freeze({
  evaluateDirection,
  aggregate,
  checkAccountEligibility,
  banBlocksMatching,
  kidsStance
});
