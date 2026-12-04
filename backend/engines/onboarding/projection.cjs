'use strict';

/**
 * 资料投影（Lane B）
 * ------------------------------------------------------------------
 * 契约 §5.1：
 *   - 候选卡最小投影：display_name / age_band / city / 照片授权 / 匹配理由；
 *   - 高敏感（gender / birth_date / gender_preference）永不直接返回给匹配对象；
 *   - birth_date 只返回派生 age_band；
 *   - after_mutual 才放行 height_cm / education_level / occupation /
 *     relationship_status / wants_kids / bio_text / expect_text / tags；
 *   - 本人读取是唯一原值出口。
 *
 * 本文件的输出是白名单构造，不是「从原始行里删字段」——这样新增字段不会意外泄漏。
 */

const constants = require('../../core/constants.cjs');
const { deriveAgeBand } = constants;

const FORBIDDEN_KEYS = Object.freeze([
  'birth_date', 'birthDate', 'birthday',
  'gender', 'gender_preference', 'genderPreference',
  'sensitivity', 'sensitive', 'quote'
]);

const CARD_FIELDS = Object.freeze(['display_name', 'city']);
const AFTER_MUTUAL_FIELDS = Object.freeze([
  'height_cm', 'education_level', 'occupation', 'relationship_status',
  'wants_kids', 'bio_text', 'expect_text'
]);

const CAMEL = Object.freeze({
  display_name: 'displayName',
  gender: 'gender',
  birth_date: 'birthDate',
  city: 'city',
  height_cm: 'heightCm',
  education_level: 'educationLevel',
  occupation: 'occupation',
  relationship_status: 'relationshipStatus',
  wants_kids: 'wantsKids',
  bio_text: 'bioText',
  expect_text: 'expectText',
  gender_preference: 'genderPreference',
  age_band: 'ageBand'
});

function pick(profile, key) {
  if (!profile || typeof profile !== 'object') return undefined;
  if (profile.fields && profile.fields[key] && typeof profile.fields[key] === 'object') {
    const entry = profile.fields[key];
    return entry.status === constants.FIELD_STATUSES.ANSWERED ? entry.value : undefined;
  }
  if (Object.prototype.hasOwnProperty.call(profile, key)) return profile[key];
  if (Object.prototype.hasOwnProperty.call(profile, CAMEL[key])) return profile[CAMEL[key]];
  return undefined;
}

function userIdOf(profile) {
  if (!profile) return null;
  return profile.userId || profile.user_id || null;
}

function tagsOf(profile) {
  const raw = (profile && (profile.tags || profile.tags_jsonb)) || [];
  if (!Array.isArray(raw)) return [];
  return raw.filter(tag => typeof tag === 'string').slice(0, constants.LIMITS.TAGS_MAX);
}

function photosOf(profile) {
  const raw = (profile && (profile.photos || profile.profile_photos)) || [];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(photo => photo && typeof photo === 'object')
    .map(photo => ({ id: photo.id || null, url: photo.url || null, isPrimary: !!photo.isPrimary }))
    .slice(0, constants.LIMITS.PHOTO_MAX);
}

function ageBandOf(profile, now) {
  const birth = pick(profile, 'birth_date');
  if (typeof birth !== 'string') return null;
  return deriveAgeBand(birth, now instanceof Date ? now : new Date());
}

function nonEmpty(value) {
  return value !== undefined && value !== null && value !== '';
}

/**
 * 候选卡投影：只暴露 display_name / age_band / city / tags（+ 授权照片）。
 * 绝不出现 birth_date / gender / gender_preference，即使入参里有。
 */
function projectMatchCard(profile, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const card = {
    userId: userIdOf(profile),
    displayName: nonEmpty(pick(profile, 'display_name')) ? String(pick(profile, 'display_name')) : null,
    ageBand: ageBandOf(profile, now),
    city: nonEmpty(pick(profile, 'city')) ? String(pick(profile, 'city')) : null,
    tags: tagsOf(profile),
    photos: photosOf(profile),
    revealed: false
  };
  assertNoSensitive(card);
  return card;
}

/**
 * mutual_yes 之后的投影：加 7 个 medium 字段 + tags。
 * 依然不返回 birth_date / gender / gender_preference。
 */
function projectAfterMutual(profile, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const out = projectMatchCard(profile, { now });
  for (const key of AFTER_MUTUAL_FIELDS) {
    const value = pick(profile, key);
    const camel = CAMEL[key];
    if (value === undefined) {
      out[camel] = key === 'relationship_status' ? [] : null;
    } else if (key === 'relationship_status') {
      out[camel] = Array.isArray(value) ? value.slice() : [];
    } else {
      out[camel] = value;
    }
  }
  out.revealed = true;
  assertNoSensitive(out);
  return out;
}

/** 本人视图：12 字段原值 + 派生 age_band（唯一原值出口，§5.1）。 */
function projectOwnProfile(profile, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const fields = Object.create(null);
  for (const key of constants.FIELD_KEYS) {
    if (profile && profile.fields && profile.fields[key]) {
      const entry = profile.fields[key];
      fields[key] = { status: entry.status };
      if (entry.status === constants.FIELD_STATUSES.ANSWERED) fields[key].value = entry.value;
      if (typeof entry.confidence === 'number') fields[key].confidence = entry.confidence;
      if (entry.type) fields[key].type = entry.type;
      if (entry.source) fields[key].source = entry.source;
    } else {
      const value = pick(profile, key);
      fields[key] = { status: nonEmpty(value) ? constants.FIELD_STATUSES.ANSWERED : constants.FIELD_STATUSES.UNKNOWN };
      if (nonEmpty(value)) fields[key].value = value;
    }
  }
  const birth = fields.birth_date && fields.birth_date.status === constants.FIELD_STATUSES.ANSWERED
    ? fields.birth_date.value
    : null;
  return {
    userId: userIdOf(profile),
    fields,
    derived: { ageBand: birth ? deriveAgeBand(birth, now) : null },
    tags: tagsOf(profile),
    photos: photosOf(profile)
  };
}

/**
 * 断言对象里没有敏感字段名（用于「宁可测试失败，也不要泄漏」的自检）。
 * @param {*} value
 * @param {string} [path]
 */
function assertNoSensitive(value, path = '$') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSensitive(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.includes(key)) {
      throw new Error(`投影中出现了禁止字段：${path}.${key}`);
    }
    assertNoSensitive(child, `${path}.${key}`);
  }
}

/**
 * 日志脱敏：把敏感字段名与已知敏感值替换成 [redacted]。
 * 引擎只允许把本函数的返回值交给 logger。
 */
function redact(payload, sensitiveValues = []) {
  const values = sensitiveValues.filter(v => typeof v === 'string' && v.length >= 2);
  const walk = node => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out = Object.create(null);
      for (const [key, child] of Object.entries(node)) {
        if (FORBIDDEN_KEYS.includes(key)) {
          out[key] = '[redacted]';
        } else {
          out[key] = walk(child);
        }
      }
      return out;
    }
    if (typeof node === 'string') {
      return values.reduce((acc, secret) => acc.split(secret).join('[redacted]'), node);
    }
    return node;
  };
  return walk(payload);
}

module.exports = Object.freeze({
  FORBIDDEN_KEYS,
  CARD_FIELDS,
  AFTER_MUTUAL_FIELDS,
  projectMatchCard,
  projectAfterMutual,
  projectOwnProfile,
  assertNoSensitive,
  redact
});
