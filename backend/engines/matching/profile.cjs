'use strict';

/**
 * 画像归一化：把仓储返回的 ProfileSummary / ProfileProjection 收敛成一个稳定内部形状。
 *
 * 为什么要归一化：Lane A 的 `listEligiblePool` 既可能返回扁平 12 字段，也可能返回
 * `{fields:{...}}` 或 `{profile:{...}}`；置信度/字段状态在不同实现里命名不一致。
 * 引擎只认这一层输出，避免把仓储实现细节散落到门控/打分里。
 *
 * 隐私：本模块**保留** gender / birth_date 用于门控与派生 age_band，
 * 但绝不把它们写进 reasons、日志或对话提示词（见 projectPeer）。
 */

const { deriveAgeBand, GENDERS } = require('../../core/constants.cjs');
const { GATE_RESULT } = require('./constants.cjs');

const CONFIDENCE_KEYS = ['confidence', 'fieldConfidence', 'confidences', 'answerConfidence'];
const STATUS_KEYS = ['fieldStatuses', 'field_statuses', 'statuses'];

function pickValue(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/**
 * 兼容两种仓储形状（集成线适配）：
 *   - 嵌套 `{ fields: { birth_date: ... } }`（契约 §9.1 Profile）
 *   - 扁平列 `{ birthDate: ... }`（Lane A memory/supabase 的 ProfileSummary）
 * 只做取值别名，不改变任何门控/打分语义。
 */
function readField(fields, raw, snakeKey, camelKey) {
  return pickValue(fields[snakeKey], fields[camelKey], raw ? raw[camelKey] : undefined);
}

function asStringArray(value) {
  if (!Array.isArray(value)) {
    if (typeof value === 'string' && value.trim()) return [value.trim()];
    return [];
  }
  return value
    .filter(item => typeof item === 'string' && item.trim())
    .map(item => item.trim());
}

function normalizeCity(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\s+/g, '').replace(/市$/, '');
  return trimmed.length ? trimmed : null;
}

function normalizeTag(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase().replace(/\s+/g, '');
  return trimmed.length ? trimmed : null;
}

function normalizeTags(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,，、\s]+/) : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const tag = normalizeTag(item);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function ageFromBirthDate(birthDate, now) {
  if (typeof birthDate !== 'string') return null;
  const born = new Date(birthDate + 'T00:00:00Z');
  if (Number.isNaN(born.getTime())) return null;
  const at = now instanceof Date ? now : new Date();
  let age = at.getUTCFullYear() - born.getUTCFullYear();
  const monthDelta = at.getUTCMonth() - born.getUTCMonth();
  if (monthDelta < 0 || (monthDelta === 0 && at.getUTCDate() < born.getUTCDate())) age -= 1;
  return age >= 0 && age < 130 ? age : null;
}

function normalizeRange(raw, keys) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const minRaw = pickValue(...keys.min.map(key => source[key]));
  const maxRaw = pickValue(...keys.max.map(key => source[key]));
  const min = Number.isFinite(Number(minRaw)) && minRaw !== undefined && minRaw !== null ? Number(minRaw) : null;
  const max = Number.isFinite(Number(maxRaw)) && maxRaw !== undefined && maxRaw !== null ? Number(maxRaw) : null;
  if (min === null && max === null) return null;
  return { min: min === null ? 18 : min, max: max === null ? 99 : max };
}

/**
 * @param {object} raw 仓储返回的画像（扁平或嵌套 fields/profile）
 * @param {{now?:Date}} [opts]
 * @returns {object} 归一化画像；不抛错，缺失即 null（由门控判 unknown）
 */
function toProfile(raw, opts = {}) {
  if (!raw || typeof raw !== 'object') throw new TypeError('profile must be an object');
  const now = opts.now instanceof Date ? opts.now : new Date();
  const nested = pickValue(raw.fields, raw.profile, raw.profileFields);
  const fields = nested && typeof nested === 'object' ? nested : raw;

  const userId = pickValue(raw.userId, raw.user_id, raw.id, fields.user_id);
  if (typeof userId !== 'string' || !userId) throw new TypeError('profile.userId is required');

  const confidence = {};
  for (const key of CONFIDENCE_KEYS) {
    const source = raw[key] || (nested && nested[key]);
    if (source && typeof source === 'object') Object.assign(confidence, source);
  }
  const fieldStatus = {};
  for (const key of STATUS_KEYS) {
    const source = raw[key] || (nested && nested[key]);
    if (source && typeof source === 'object') Object.assign(fieldStatus, source);
  }

  const gender = typeof fields.gender === 'string' && GENDERS.includes(fields.gender) ? fields.gender : null;
  const genderPreference = asStringArray(readField(fields, raw, 'gender_preference', 'genderPreference'))
    .filter(value => GENDERS.includes(value));
  const birthDateRaw = readField(fields, raw, 'birth_date', 'birthDate');
  const birthDate = typeof birthDateRaw === 'string' ? birthDateRaw : null;
  const age = Number.isFinite(Number(pickValue(raw.age, fields.age)))
    ? Number(pickValue(raw.age, fields.age))
    : ageFromBirthDate(birthDate, now);

  const prefsRaw = pickValue(raw.prefs, raw.preferences, fields.prefs, fields.preferences) || {};
  const agePreference = normalizeRange(prefsRaw, {
    min: ['ageMin', 'age_min', 'minAge', 'min_age'],
    max: ['ageMax', 'age_max', 'maxAge', 'max_age']
  });
  const cityPreference = normalizeCity(pickValue(prefsRaw.city, prefsRaw.cityPreference, prefsRaw.city_preference));

  const tags = normalizeTags(pickValue(raw.tags, fields.tags));
  const relationshipStatus = asStringArray(readField(fields, raw, 'relationship_status', 'relationshipStatus'));
  const wantsKidsRaw = readField(fields, raw, 'wants_kids', 'wantsKids');
  const wantsKids = typeof wantsKidsRaw === 'string' ? wantsKidsRaw : null;
  const heightCmValue = Number(readField(fields, raw, 'height_cm', 'heightCm'));
  const heightCm = Number.isFinite(heightCmValue) ? heightCmValue : null;
  const educationRaw = readField(fields, raw, 'education_level', 'educationLevel');
  const education = typeof educationRaw === 'string' ? educationRaw : null;
  const occupationRaw = readField(fields, raw, 'occupation', 'occupation');
  const occupation = typeof occupationRaw === 'string' ? occupationRaw.trim() : null;

  const answeredKeys = [];
  const ANSWER_KEYS = ['display_name', 'gender', 'birth_date', 'city', 'height_cm', 'education_level',
    'occupation', 'relationship_status', 'wants_kids', 'bio_text', 'expect_text', 'gender_preference'];
  const CAMEL_ALIAS = {
    display_name: 'displayName',
    birth_date: 'birthDate',
    height_cm: 'heightCm',
    education_level: 'educationLevel',
    relationship_status: 'relationshipStatus',
    wants_kids: 'wantsKids',
    bio_text: 'bioText',
    expect_text: 'expectText',
    gender_preference: 'genderPreference'
  };
  for (const key of ANSWER_KEYS) {
    const value = readField(fields, raw, key, CAMEL_ALIAS[key] || key);
    const empty = value === undefined || value === null || value === '' ||
      (Array.isArray(value) && value.length === 0);
    if (!empty && fieldStatus[key] !== 'unknown' && fieldStatus[key] !== 'skipped') answeredKeys.push(key);
  }

  const declaredAnswered = Number(pickValue(raw.answeredCount, raw.answered_count));
  const answeredCount = Number.isFinite(declaredAnswered) ? declaredAnswered : answeredKeys.length;

  const city = normalizeCity(fields.city);
  const reviewStatus = pickValue(raw.reviewStatus, raw.review_status, 'not_required');
  const admission = raw.admission && typeof raw.admission === 'object' ? raw.admission : {};
  const admitted = pickValue(raw.admitted, admission.admitted, raw.poolEligible, raw.pool_eligible);
  const status = pickValue(raw.status, 'active');

  return Object.freeze({
    userId,
    status,
    reviewStatus,
    admitted: admitted === undefined ? null : Boolean(admitted),
    gender,
    genderPreference: Object.freeze(genderPreference),
    birthDate,
    age,
    ageBand: deriveAgeBand(birthDate, now),
    city,
    cityPreference,
    agePreference,
    tags: Object.freeze(tags),
    relationshipStatus: Object.freeze(relationshipStatus),
    wantsKids,
    heightCm,
    education,
    occupation,
    displayName: typeof readField(fields, raw, 'display_name', 'displayName') === 'string'
      ? readField(fields, raw, 'display_name', 'displayName').trim()
      : null,
    confidence: Object.freeze({ ...confidence }),
    fieldStatus: Object.freeze({ ...fieldStatus }),
    answeredCount,
    answeredKeys: Object.freeze(answeredKeys)
  });
}

/**
 * 硬门字段置信度：显式给出则用它，未给出时按「字段有值 = 1，无值 = 0」处理。
 * 返回 null 表示无法判断（字段缺失），由门控记为 unknown。
 */
function gateConfidence(profile, fieldKey) {
  const declared = profile.confidence[fieldKey];
  if (Number.isFinite(Number(declared)) && declared !== null && declared !== undefined) {
    return Math.max(0, Math.min(1, Number(declared)));
  }
  const value = fieldKey === 'gender' ? profile.gender
    : fieldKey === 'gender_preference' ? (profile.genderPreference.length ? profile.genderPreference : null)
      : undefined;
  if (value === undefined) return null;
  return value ? 1 : null;
}

/**
 * 对外投影：只给匹配对象看的最小集（契约 §5.1）。
 * 永远不含 birth_date / gender / gender_preference。
 * @param {object} profile 归一化画像
 * @param {'match_card'|'after_mutual'} [stage]
 */
function projectPeer(profile, stage = 'match_card') {
  const base = {
    displayName: profile.displayName,
    ageBand: profile.ageBand,
    city: profile.city
  };
  if (stage !== 'after_mutual') return base;
  return {
    ...base,
    heightCm: profile.heightCm,
    education: profile.education,
    occupation: profile.occupation,
    relationshipStatus: [...profile.relationshipStatus],
    wantsKids: profile.wantsKids,
    tags: [...profile.tags]
  };
}

/** 内部审计投影：给 pair-score 的 reasons 用，仍不含高敏字段原值。 */
function auditSummary(profile) {
  return {
    userId: profile.userId,
    city: profile.city,
    ageBand: profile.ageBand,
    relationshipStatus: [...profile.relationshipStatus],
    wantsKids: profile.wantsKids,
    tags: [...profile.tags],
    answeredCount: profile.answeredCount
  };
}

module.exports = Object.freeze({
  toProfile,
  gateConfidence,
  projectPeer,
  auditSummary,
  normalizeCity,
  normalizeTags,
  GATE_RESULT
});
