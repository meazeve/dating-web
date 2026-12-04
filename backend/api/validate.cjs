'use strict';

/**
 * 请求校验（Lane D）
 * 契约：MVP_CONTRACT.md §5 / §8.1 / §9
 * 错误 details 只放字段名，不返回值本身。
 */

const {
  FIELD_BY_KEY,
  FIELD_KEYS,
  FIELD_STATUSES,
  LIMITS,
  deriveAgeBand,
  REPORT_REASONS,
  CONSENT_TYPES
} = require('../core/constants.cjs');
const { ApiError } = require('./errors.cjs');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUS_VALUES = Object.values(FIELD_STATUSES);

/** 本地扩展同意类型（PENDING_CONTRACT：等待 constants 增加 ai_agent / sensitive_profile）。 */
const LOCAL_CONSENT_TYPES = Object.freeze(
  Array.from(new Set([...CONSENT_TYPES, 'ai_agent', 'sensitive_profile']))
);

function bad(field, message) {
  return new ApiError('VALIDATION_ERROR', message || ('字段 ' + field + ' 不合法'), { field });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertPlainObject(value, field) {
  if (!isPlainObject(value)) throw bad(field, '字段 ' + field + ' 必须是对象');
  return value;
}

function assertUuid(value, field) {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw bad(field, '字段 ' + field + ' 必须是 UUID');
  return value;
}

function assertString(value, field, opts) {
  const options = opts || {};
  if (typeof value !== 'string') throw bad(field, '字段 ' + field + ' 必须是字符串');
  if (options.min !== undefined && value.trim().length < options.min) throw bad(field);
  if (options.max !== undefined && value.length > options.max) throw bad(field);
  return value;
}

function assertBoolean(value, field) {
  if (typeof value !== 'boolean') throw bad(field, '字段 ' + field + ' 必须是布尔值');
  return value;
}

function assertEnum(value, values, field) {
  if (!values.includes(value)) throw bad(field, '字段 ' + field + ' 取值不在枚举内');
  return value;
}

function assertInteger(value, field, min, max) {
  if (!Number.isInteger(value) || (min !== undefined && value < min) || (max !== undefined && value > max)) {
    throw bad(field);
  }
  return value;
}

function assertIsoDateTime(value, field) {
  if (typeof value !== 'string') throw bad(field, '字段 ' + field + ' 必须是 ISO 8601 时间');
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw bad(field, '字段 ' + field + ' 必须是 ISO 8601 时间');
  return new Date(time);
}

function assertDateOnly(value, field) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw bad(field, '字段 ' + field + ' 必须是 YYYY-MM-DD');
  }
  const time = Date.parse(value + 'T00:00:00Z');
  if (Number.isNaN(time)) throw bad(field, '字段 ' + field + ' 必须是合法日期');
  const parsed = new Date(time);
  if (parsed.toISOString().slice(0, 10) !== value) throw bad(field, '字段 ' + field + ' 必须是合法日期');
  return value;
}

/** 18+ 年龄门：birth_date 不能是未来，且必须满 18 岁。 */
function assertAdultBirthDate(value, field, now) {
  assertDateOnly(value, field);
  const current = now instanceof Date ? now : new Date();
  const born = Date.parse(value + 'T00:00:00Z');
  if (born > current.getTime()) throw bad(field, '字段 ' + field + ' 不能是未来日期');
  if (deriveAgeBand(value, current) === null) {
    throw bad(field, '必须年满 18 岁');
  }
  return value;
}

function validateFieldValue(fieldKey, value, now) {
  const meta = FIELD_BY_KEY[fieldKey];
  if (!meta) throw bad(fieldKey, '未知字段 ' + fieldKey);
  const schema = meta.schema;
  switch (schema.kind) {
    case 'string': {
      if (typeof value !== 'string') throw bad(fieldKey);
      if (schema.minLength !== undefined && value.length < schema.minLength) throw bad(fieldKey);
      if (schema.maxLength !== undefined && value.length > schema.maxLength) throw bad(fieldKey);
      return value;
    }
    case 'integer':
      return assertInteger(value, fieldKey, schema.minimum, schema.maximum);
    case 'enum':
      return assertEnum(value, schema.values, fieldKey);
    case 'enum_array': {
      if (!Array.isArray(value)) throw bad(fieldKey);
      if (value.length < schema.minItems || value.length > schema.maxItems) throw bad(fieldKey);
      const unique = new Set();
      for (const item of value) {
        assertEnum(item, schema.values, fieldKey);
        unique.add(item);
      }
      if (unique.size !== value.length) throw bad(fieldKey, '字段 ' + fieldKey + ' 不能重复');
      return value.slice();
    }
    case 'date':
      if (fieldKey === 'birth_date') return assertAdultBirthDate(value, fieldKey, now);
      return assertDateOnly(value, fieldKey);
    default:
      throw bad(fieldKey, '字段 ' + fieldKey + ' 不支持校验');
  }
}

/**
 * 校验 `/api/profile` 与 confirm 的 fields 结构。
 * @returns {{fields:object, ignored:string[]}}
 */
function validateFieldsPayload(rawFields, now, opts) {
  const options = opts || {};
  const fields = assertPlainObject(rawFields, 'fields');
  const accepted = Object.create(null);
  const ignored = [];
  for (const [key, rawState] of Object.entries(fields)) {
    if (!Object.prototype.hasOwnProperty.call(FIELD_BY_KEY, key)) {
      if (options.ignoreUnknown) {
        ignored.push(key);
        continue;
      }
      throw bad(key, '未知字段 ' + key);
    }
    const state = assertPlainObject(rawState, key);
    const status = assertEnum(state.status, STATUS_VALUES, key + '.status');
    const entry = { status };
    if (status === FIELD_STATUSES.ANSWERED) {
      if (!Object.prototype.hasOwnProperty.call(state, 'value') || state.value === null || state.value === undefined) {
        throw bad(key, '字段 ' + key + ' 为 answered 时必须提供 value');
      }
      entry.value = validateFieldValue(key, state.value, now);
    } else if (state.value !== undefined && state.value !== null) {
      throw bad(key, '字段 ' + key + ' 非 answered 时不得带 value');
    }
    if (state.confidence !== undefined && state.confidence !== null) {
      if (typeof state.confidence !== 'number' || state.confidence < 0 || state.confidence > 1) {
        throw bad(key + '.confidence');
      }
      entry.confidence = state.confidence;
    }
    if (state.type !== undefined && state.type !== null) {
      entry.type = assertString(state.type, key + '.type', { min: 1, max: 40 });
    }
    if (state.source !== undefined && state.source !== null) {
      entry.source = assertString(state.source, key + '.source', { min: 1, max: 40 });
    }
    accepted[key] = entry;
  }
  if (Object.keys(accepted).length === 0 && !options.allowEmpty) {
    throw bad('fields', 'fields 至少包含一个字段');
  }
  return { fields: accepted, ignored };
}

function validateTags(rawTags) {
  if (rawTags === undefined || rawTags === null) return undefined;
  if (!Array.isArray(rawTags)) throw bad('tags', '字段 tags 必须是数组');
  if (rawTags.length > LIMITS.TAGS_MAX) throw bad('tags', '标签数量不能超过 ' + LIMITS.TAGS_MAX);
  const seen = new Set();
  for (const tag of rawTags) {
    if (typeof tag !== 'string' || tag.length === 0 || tag.length > LIMITS.TAG_MAX_CHARS) throw bad('tags');
    if (seen.has(tag)) throw bad('tags', '标签不能重复');
    seen.add(tag);
  }
  return rawTags.slice();
}

function parseLimit(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback === undefined ? LIMITS.LIST_PAGE_SIZE : fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > LIMITS.LIST_PAGE_SIZE_MAX) {
    throw bad('limit', 'limit 必须是 1-' + LIMITS.LIST_PAGE_SIZE_MAX + ' 的整数');
  }
  return parsed;
}

function parseCursor(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 200) throw bad('cursor');
  return value;
}

/** query 里重复参数只取第一个（URLSearchParams.get 语义）。 */
function queryValue(query, key) {
  if (!query) return undefined;
  const value = query[key];
  if (Array.isArray(value)) return value[0];
  return value;
}

function queryFlag(query, key) {
  const value = queryValue(query, key);
  return value === 'true' || value === '1';
}

function assertReportReason(reason) {
  return assertEnum(reason, REPORT_REASONS, 'reason');
}

module.exports = {
  LOCAL_CONSENT_TYPES,
  isPlainObject,
  assertPlainObject,
  assertUuid,
  assertString,
  assertBoolean,
  assertEnum,
  assertInteger,
  assertIsoDateTime,
  assertDateOnly,
  assertAdultBirthDate,
  validateFieldValue,
  validateFieldsPayload,
  validateTags,
  parseLimit,
  parseCursor,
  queryValue,
  queryFlag,
  assertReportReason
};
