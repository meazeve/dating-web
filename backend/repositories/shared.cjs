'use strict';

/**
 * 仓储层共享工具（零依赖，CommonJS）
 * ------------------------------------------------------------------
 * 只放三类东西：
 *   1. 统一错误 RepositoryError（code 取自 backend/core/constants.cjs API_ERRORS）；
 *   2. 入参校验与时间/游标工具（时间一律走 clock.now()）；
 *   3. 字段映射与白名单（12 字段 <-> p1_profiles 列、公开配置 key、通知 payload 脱敏）。
 * 不在本文件做任何 I/O，也不 import 具体 driver（避免循环依赖）。
 */

const constants = require('../core/constants.cjs');

const { API_ERRORS, ERROR_HTTP_STATUS, FIELD_BY_KEY, LIMITS, PRODUCT_DEFAULTS } = constants;

/**
 * 仓储统一错误。
 * code 必须是 constants.API_ERRORS 的 key；http 由常量映射，禁止调用方自定义。
 */
class RepositoryError extends Error {
  constructor(code, message, details) {
    const normalized = ERROR_HTTP_STATUS[code] ? code : 'INTERNAL';
    const meta = API_ERRORS[normalized];
    super(message || meta.message);
    this.name = 'RepositoryError';
    this.code = normalized;
    this.http = meta.http;
    this.details = details === undefined ? null : details;
  }
}

function repoError(code, message, details) {
  return new RepositoryError(code, message, details);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(value, name) {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw repoError('VALIDATION_ERROR', `缺少或非法的 ${name}`, { field: name });
  }
  return value.toLowerCase();
}

function optionalUuid(value, name) {
  if (value === undefined || value === null || value === '') return null;
  return requireUuid(value, name);
}

function requireString(value, name, { min = 1, max = 4000 } = {}) {
  if (typeof value !== 'string') {
    throw repoError('VALIDATION_ERROR', `${name} 必须是字符串`, { field: name });
  }
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw repoError('VALIDATION_ERROR', `${name} 长度必须在 ${min}-${max} 之间`, { field: name });
  }
  return value;
}

function optionalString(value, name, { max = 4000 } = {}) {
  if (value === undefined || value === null || value === '') return null;
  return requireString(value, name, { min: 1, max });
}

function requireOneOf(value, allowed, name) {
  if (!allowed.includes(value)) {
    throw repoError('VALIDATION_ERROR', `${name} 取值非法`, { field: name, allowed });
  }
  return value;
}

function requireInt(value, name, { min, max } = {}) {
  if (!Number.isInteger(value)) {
    throw repoError('VALIDATION_ERROR', `${name} 必须是整数`, { field: name });
  }
  if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
    throw repoError('VALIDATION_ERROR', `${name} 超出范围`, { field: name });
  }
  return value;
}

function toDate(value, name) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw repoError('VALIDATION_ERROR', `${name} 时间非法`, { field: name });
    return value;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  throw repoError('VALIDATION_ERROR', `${name} 时间非法`, { field: name });
}

function optionalDate(value, name) {
  if (value === undefined || value === null || value === '') return null;
  return toDate(value, name);
}

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function clampLimit(value, fallback = LIMITS.LIST_PAGE_SIZE) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, LIMITS.LIST_PAGE_SIZE_MAX);
}

/** 不透明游标：base64url(JSON {offset})，两个 driver 语义一致（offset 分页）。 */
function encodeCursor(offset) {
  if (!Number.isInteger(offset) || offset <= 0) return null;
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (!parsed || !Number.isInteger(parsed.o) || parsed.o < 0) return 0;
    return parsed.o;
  } catch {
    throw repoError('VALIDATION_ERROR', '游标非法', { field: 'cursor' });
  }
}

function page(items, offset) {
  const list = Array.isArray(items) ? items : [];
  const total = list.length;
  const start = Math.min(offset, total);
  const size = Math.max(0, total - start);
  return { items: list.slice(start) , pageSize: size, total, nextCursor: null };
}

/** 分页结果统一成形：items/nextCursor。 */
function makePage(items, offset, limit) {
  const list = Array.isArray(items) ? items : [];
  const start = Math.min(offset, list.length);
  const slice = list.slice(start, start + limit);
  const next = start + slice.length < list.length ? encodeCursor(start + slice.length) : null;
  return { items: slice, nextCursor: next };
}

/** 12 字段中的 bio_text / expect_text 落在 p1_profiles 的 intro / expect 列。 */
const PROFILE_COLUMNS = Object.freeze({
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
  gender_preference: 'genderPreference'
});

/** bio_text/expect_text 在 p1_profiles 的历史列名（契约缺口，见 p4 README） */
const LEGACY_COLUMN_ALIASES = Object.freeze({ bio_text: 'intro', expect_text: 'expect' });

/** 匹配卡最小投影：只允许这三个字段（外加派生 age_band）。 */
const MATCH_CARD_FIELDS = Object.freeze(['display_name', 'age_band', 'city']);
const AFTER_MUTUAL_FIELDS = Object.freeze([
  'height_cm', 'education_level', 'occupation', 'relationship_status',
  'wants_kids', 'bio_text', 'expect_text', 'tags'
]);
/** 永不外泄的高敏字段 */
const NEVER_PROJECTED = Object.freeze(['gender', 'birth_date', 'gender_preference']);

/** 前端可读配置白名单；不得读 app_config 全表。 */
const PUBLIC_CONFIG_KEYS = Object.freeze([
  'matching.cadence',
  'matching.weekly_quota',
  'decision.ttl_hours',
  'date.proposals_min',
  'date.proposals_max',
  'date.confirm_ttl_hours',
  'safety.checkin_window_hours',
  'privacy.min_candidate_projection',
  'notifications.email_enabled',
  'demo.mode'
]);

const PRODUCT_DEFAULT_KEYS = Object.freeze(Object.keys(PRODUCT_DEFAULTS));

/** 通知 payload 不得含敏感字段/聊天原文：递归剔除。 */
const SENSITIVE_PAYLOAD_KEY_RE = /(birth_?date|birthday|gender|gender_?preference|message|content|detail|bio|expect|token|secret|email)/i;

function sanitizePayload(value, depth = 0) {
  if (depth > 4) return null;
  if (value === null || value === undefined) return value === undefined ? null : value;
  if (Array.isArray(value)) return value.map((item) => sanitizePayload(item, depth + 1));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, raw] of Object.entries(value)) {
      if (SENSITIVE_PAYLOAD_KEY_RE.test(key)) continue;
      out[key] = sanitizePayload(raw, depth + 1);
    }
    return out;
  }
  return value;
}

/** 本地时区无关的出生日期校验（YYYY-MM-DD + 已满 18 岁）。 */
function validateBirthDate(value, today) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw repoError('VALIDATION_ERROR', 'birth_date 必须是 YYYY-MM-DD', { field: 'birth_date' });
  }
  const born = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(born.getTime()) || born.toISOString().slice(0, 10) !== value) {
    throw repoError('VALIDATION_ERROR', 'birth_date 日期非法', { field: 'birth_date' });
  }
  const at = today instanceof Date ? today : new Date();
  if (born.getTime() > at.getTime()) {
    throw repoError('VALIDATION_ERROR', 'birth_date 不能是未来', { field: 'birth_date' });
  }
  const age = constants.deriveAgeBand(value, at);
  if (age === null) {
    throw repoError('VALIDATION_ERROR', 'birth_date 未满 18 岁', { field: 'birth_date' });
  }
  return value;
}

/** 12 字段值校验 + 归一化；返回可直接落库的 camelCase 片段。 */
function normalizeProfileFields(input, { today = new Date() } = {}) {
  if (!isPlainObject(input)) {
    throw repoError('VALIDATION_ERROR', 'fields 必须是对象', { field: 'fields' });
  }
  const out = {};
  for (const [key, raw] of Object.entries(input)) {
    const meta = FIELD_BY_KEY[key];
    if (!meta) {
      throw repoError('VALIDATION_ERROR', `未知字段：${key}`, { field: key });
    }
    if (raw === undefined) continue;
    const camel = PROFILE_COLUMNS[key];
    if (raw === null) {
      out[camel] = null;
      continue;
    }
    switch (key) {
      case 'display_name':
        out[camel] = requireString(raw, key, { min: 1, max: LIMITS.DISPLAY_NAME_MAX_CHARS });
        break;
      case 'gender':
        out[camel] = requireOneOf(raw, constants.GENDERS, key);
        break;
      case 'birth_date':
        out[camel] = validateBirthDate(raw, today);
        break;
      case 'city':
        out[camel] = requireString(raw, key, { min: 1, max: LIMITS.CITY_MAX_CHARS });
        break;
      case 'height_cm':
        out[camel] = requireInt(raw, key, { min: LIMITS.HEIGHT_MIN_CM, max: LIMITS.HEIGHT_MAX_CM });
        break;
      case 'education_level':
        out[camel] = requireOneOf(raw, constants.EDUCATION_LEVELS, key);
        break;
      case 'occupation':
        out[camel] = requireString(raw, key, { min: 1, max: LIMITS.OCCUPATION_MAX_CHARS });
        break;
      case 'relationship_status': {
        if (!Array.isArray(raw) || raw.length < 1 || raw.length > 5) {
          throw repoError('VALIDATION_ERROR', 'relationship_status 需要 1-5 项', { field: key });
        }
        out[camel] = raw.map((item) => requireOneOf(item, constants.RELATIONSHIP_STATUSES, key));
        break;
      }
      case 'wants_kids':
        out[camel] = requireOneOf(raw, constants.WANTS_KIDS, key);
        break;
      case 'bio_text':
      case 'expect_text':
        out[camel] = raw === '' ? '' : requireString(raw, key, { min: 1, max: LIMITS.TEXT_FIELD_MAX_CHARS });
        break;
      case 'gender_preference': {
        if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4) {
          throw repoError('VALIDATION_ERROR', 'gender_preference 需要 1-4 项', { field: key });
        }
        out[camel] = raw.map((item) => requireOneOf(item, constants.GENDERS, key));
        break;
      }
      default:
        throw repoError('VALIDATION_ERROR', `未知字段：${key}`, { field: key });
    }
  }
  return out;
}

function normalizeTags(tags) {
  if (tags === undefined || tags === null) return undefined;
  if (!Array.isArray(tags)) throw repoError('VALIDATION_ERROR', 'tags 必须是数组', { field: 'tags' });
  if (tags.length > LIMITS.TAGS_MAX) {
    throw repoError('VALIDATION_ERROR', `tags 最多 ${LIMITS.TAGS_MAX} 个`, { field: 'tags' });
  }
  const cleaned = tags.map((tag) => {
    const text = requireString(tag, 'tags', { min: 1, max: LIMITS.TAG_MAX_CHARS }).trim();
    return text;
  });
  if (new Set(cleaned).size !== cleaned.length) {
    throw repoError('VALIDATION_ERROR', 'tags 不允许重复', { field: 'tags' });
  }
  return cleaned;
}

/** 视图对象：把内部 profile 行切成对外的 Projection（无 birth_date/gender/偏好）。 */
function toProjection(profile, stage) {
  const base = {
    userId: profile.userId,
    displayName: profile.displayName || '',
    ageBand: profile.ageBand || constants.deriveAgeBand(profile.birthDate, new Date()),
    city: profile.city || ''
  };
  if (stage === 'after_mutual') {
    base.heightCm = profile.heightCm === undefined ? null : profile.heightCm;
    base.educationLevel = profile.educationLevel === undefined ? null : profile.educationLevel;
    base.occupation = profile.occupation === undefined ? null : profile.occupation;
    base.relationshipStatus = profile.relationshipStatus || [];
    base.wantsKids = profile.wantsKids === undefined ? null : profile.wantsKids;
    base.bioText = profile.bioText === undefined ? null : profile.bioText;
    base.expectText = profile.expectText === undefined ? null : profile.expectText;
    base.tags = profile.tags || [];
  }
  for (const forbidden of NEVER_PROJECTED) delete base[forbidden];
  return base;
}

function defaultClock() {
  return { now: () => new Date() };
}

function defaultLogger() {
  const noop = () => {};
  return { debug: noop, info: noop, warn: noop, error: noop };
}

module.exports = Object.freeze({
  RepositoryError,
  repoError,
  isPlainObject,
  requireUuid,
  optionalUuid,
  requireString,
  optionalString,
  requireOneOf,
  requireInt,
  toDate,
  optionalDate,
  iso,
  clampLimit,
  encodeCursor,
  decodeCursor,
  page,
  makePage,
  PROFILE_COLUMNS,
  LEGACY_COLUMN_ALIASES,
  MATCH_CARD_FIELDS,
  AFTER_MUTUAL_FIELDS,
  NEVER_PROJECTED,
  PUBLIC_CONFIG_KEYS,
  PRODUCT_DEFAULT_KEYS,
  sanitizePayload,
  validateBirthDate,
  normalizeProfileFields,
  normalizeTags,
  toProjection,
  defaultClock,
  defaultLogger
});
