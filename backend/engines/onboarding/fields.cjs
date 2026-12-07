'use strict';

/**
 * 12 字段状态工具（Lane B）
 * ------------------------------------------------------------------
 * 字段名单/类型/敏感性一律取 backend/core/constants.cjs（= 字段.schema.json），
 * 本文件不复制枚举字面量，只做「校验 / 合并 / 计数 / 敏感字段单独记录」。
 *
 * 状态规则（契约 §4.1）：answered 必须有 value；unknown/skipped/pending 不得带 value。
 * 没提到就是 unknown：unknown 永远不计入 answered，也不构成通过。
 */

const constants = require('../../core/constants.cjs');

const {
  FIELDS,
  FIELD_KEYS,
  FIELD_BY_KEY,
  FIELD_STATUSES,
  FIELD_SOURCES,
  HARD_GATE_FIELDS,
  deriveAgeBand
} = constants;

const STATUS_LIST = Object.values(FIELD_STATUSES);
const SOURCE_LIST = Object.values(FIELD_SOURCES);
const HIGH_SENSITIVE = Object.freeze(
  FIELDS.filter(field => field.sensitivity === constants.SENSITIVITY.HIGH).map(field => field.key)
);

function def(key) {
  return FIELD_BY_KEY[key] || null;
}

function isFieldKey(key) {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(FIELD_BY_KEY, key);
}

/** 空字段状态：unknown 不带 value，但保留 type/sensitivity 供投影与审计。 */
function emptyState(key) {
  const d = def(key);
  if (!d) throw new Error(`未知字段：${String(key)}`);
  return { status: FIELD_STATUSES.UNKNOWN, type: d.type, sensitivity: d.sensitivity };
}

function emptyFields() {
  const out = Object.create(null);
  for (const key of FIELD_KEYS) out[key] = emptyState(key);
  return out;
}

function isRealDate(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/**
 * 校验字段值。返回 {ok:true,value} 或 {ok:false,reason}（reason 只含字段名与规则，不含值）。
 */
function validateValue(key, value, options = {}) {
  const d = def(key);
  if (!d) return { ok: false, reason: 'unknown_field' };
  const now = options.now instanceof Date ? options.now : new Date();
  const s = d.schema || {};

  if (s.kind === 'enum') {
    return typeof value === 'string' && s.values.includes(value)
      ? { ok: true, value }
      : { ok: false, reason: 'not_in_enum' };
  }

  if (s.kind === 'enum_array') {
    if (!Array.isArray(value) || value.length < 1 || value.length > (s.maxItems || 5)) {
      return { ok: false, reason: 'array_size' };
    }
    const unique = [...new Set(value)];
    if (unique.length !== value.length) return { ok: false, reason: 'array_duplicate' };
    if (!unique.every(item => typeof item === 'string' && s.values.includes(item))) {
      return { ok: false, reason: 'not_in_enum' };
    }
    return { ok: true, value: unique };
  }

  if (s.kind === 'integer') {
    if (!Number.isInteger(value)) return { ok: false, reason: 'not_integer' };
    if (value < s.minimum || value > s.maximum) return { ok: false, reason: 'out_of_range' };
    return { ok: true, value };
  }

  if (s.kind === 'date') {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return { ok: false, reason: 'bad_date_format' };
    }
    const [y, m, day] = value.split('-').map(Number);
    if (!isRealDate(y, m, day)) return { ok: false, reason: 'bad_date' };
    const born = Date.UTC(y, m - 1, day);
    if (born > now.getTime()) return { ok: false, reason: 'future_date' };
    const age = deriveAgeBand(value, now);
    if (age === null) return { ok: false, reason: 'under_age' };
    return { ok: true, value };
  }

  // string kinds
  if (typeof value !== 'string') return { ok: false, reason: 'not_string' };
  const min = s.minLength === undefined ? 0 : s.minLength;
  const max = s.maxLength === undefined ? 2000 : s.maxLength;
  if (value.length < min) return { ok: false, reason: 'too_short' };
  if (value.length > max) return { ok: false, reason: 'too_long' };
  return { ok: true, value };
}

function clampConfidence(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return Math.round(n * 100) / 100;
}

/**
 * 规范化一个字段状态；非法/幻觉值返回 null（调用方丢弃，不写草稿）。
 * @returns {{status:string,value?:*,confidence:number,type:string,source:string,sensitivity:string,quote?:string}|null}
 */
function sanitizeState(key, raw, options = {}) {
  const d = def(key);
  if (!d) return null;
  if (!raw || typeof raw !== 'object') return null;
  const status = raw.status;
  if (!STATUS_LIST.includes(status)) return null;

  const next = {
    status,
    confidence: clampConfidence(raw.confidence),
    type: [...Object.values(constants.FIELD_TYPES)].includes(raw.type) ? raw.type : d.type,
    source: SOURCE_LIST.includes(raw.source) ? raw.source : FIELD_SOURCES.AGENT_EXTRACT,
    sensitivity: d.sensitivity
  };

  if (typeof raw.quote === 'string' && raw.quote.trim().length > 0) {
    next.quote = raw.quote.trim().slice(0, 2000);
  }

  if (status === FIELD_STATUSES.ANSWERED) {
    const checked = validateValue(key, raw.value, options);
    if (!checked.ok) return null;
    next.value = checked.value;
  }
  // unknown / skipped / pending 一律不带 value（契约 §4.1 的硬规则）
  return next;
}

/**
 * 合并新旧状态。
 * - 已 answered 的字段不会被 unknown/pending 覆盖（信息不倒退）。
 * - answered 覆盖 answered 时，置信度更高者胜；同分时保留 existing（规则抽取优先）。
 */
function mergeState(prev, next) {
  if (!next) return prev;
  if (!prev) return next;

  const prevAnswered = prev.status === FIELD_STATUSES.ANSWERED;
  const nextAnswered = next.status === FIELD_STATUSES.ANSWERED;

  if (prevAnswered && !nextAnswered) return prev;
  if (!prevAnswered && nextAnswered) return next;
  if (prevAnswered && nextAnswered) {
    const explicitCorrection = next.source === FIELD_SOURCES.AGENT_EXTRACT
      && /(?:请用|改为|改成|更正|纠正)/.test(next.quote || '');
    if (explicitCorrection || next.confidence >= prev.confidence + 0.0001) {
      return { ...next, quote: next.quote || prev.quote };
    }
    return prev;
  }
  // 都非 answered
  if (prev.status === FIELD_STATUSES.SKIPPED) return prev;
  if (next.status === FIELD_STATUSES.SKIPPED) return next;
  if (prev.status === FIELD_STATUSES.PENDING && next.status === FIELD_STATUSES.UNKNOWN) return prev;
  // 空字段状态（unknown）没有 confidence，按 0 处理，否则 pending 会被它挡掉
  const prevConfidence = Number.isFinite(prev.confidence) ? prev.confidence : 0;
  const nextConfidence = Number.isFinite(next.confidence) ? next.confidence : 0;
  return nextConfidence >= prevConfidence ? { ...next, quote: next.quote || prev.quote } : prev;
}

function normalizeFields(raw) {
  const out = emptyFields();
  if (!raw || typeof raw !== 'object') return out;
  for (const key of FIELD_KEYS) {
    const entry = raw[key];
    if (!entry || typeof entry !== 'object') continue;
    const clean = sanitizeState(key, entry);
    if (clean) out[key] = clean;
  }
  return out;
}

/** 应用补丁（抽取结果），返回新对象，不修改入参。 */
function applyPatch(fields, patch) {
  const out = { ...(fields || emptyFields()) };
  if (!patch || typeof patch !== 'object') return out;
  for (const [key, entry] of Object.entries(patch)) {
    if (!isFieldKey(key)) continue;
    const clean = sanitizeState(key, entry);
    if (!clean) continue;
    out[key] = mergeState(out[key], clean);
  }
  return out;
}

function answeredKeys(fields) {
  return FIELD_KEYS.filter(key => fields[key] && fields[key].status === FIELD_STATUSES.ANSWERED);
}

function answeredCount(fields) {
  return answeredKeys(fields).length;
}

/** 缺哪些字段：未 answered（unknown/skipped/pending 都算缺）。 */
function missingKeys(fields) {
  return FIELD_KEYS.filter(key => !fields[key] || fields[key].status !== FIELD_STATUSES.ANSWERED);
}

function pendingKeys(fields) {
  return FIELD_KEYS.filter(key => fields[key] && fields[key].status === FIELD_STATUSES.PENDING);
}

/**
 * hard_gate 字段是否达到最低置信度。
 * unknown / 未答 也视为不满足（返回 confidence 0），而不是“跳过不算失败”。
 */
function lowConfidenceGates(fields, minConfidence) {
  const out = [];
  for (const key of HARD_GATE_FIELDS) {
    const entry = fields[key] || emptyState(key);
    const confidence = entry.status === FIELD_STATUSES.ANSWERED ? clampConfidence(entry.confidence) : 0;
    if (confidence < minConfidence) {
      out.push({ field: key, confidence, required: minConfidence, status: entry.status });
    }
  }
  return out;
}

/**
 * 敏感字段单独记录：只允许在「本人会话 / 审计」里出现，不进候选卡、不进日志。
 * 返回 {keys, values, entries}；values 仅用于本人读回与确认写入。
 */
function sensitiveSnapshot(fields) {
  const entries = Object.create(null);
  const values = Object.create(null);
  const keys = [];
  for (const key of HIGH_SENSITIVE) {
    const entry = (fields && fields[key]) || emptyState(key);
    keys.push(key);
    entries[key] = {
      status: entry.status,
      confidence: entry.confidence || 0,
      sensitivity: constants.SENSITIVITY.HIGH
    };
    if (entry.status === FIELD_STATUSES.ANSWERED) values[key] = entry.value;
  }
  return { keys, entries, values };
}

/** 确认请求的 fields 载荷：12 字段全量，去掉 sensitivity 等引擎内部键。 */
function buildConfirmPayload(fields) {
  const out = Object.create(null);
  for (const key of FIELD_KEYS) {
    const entry = (fields && fields[key]) || emptyState(key);
    const clean = { status: entry.status };
    if (entry.status === FIELD_STATUSES.ANSWERED) clean.value = entry.value;
    clean.confidence = clampConfidence(entry.confidence);
    clean.type = entry.type || def(key).type;
    clean.source = entry.source || FIELD_SOURCES.AGENT_EXTRACT;
    if (entry.quote) clean.quote = entry.quote;
    out[key] = clean;
  }
  return out;
}

/** 本人视图：12 字段原值 + 派生 age_band（§5.1 本人读取是唯一原值出口）。 */
function toOwnerFields(fields, now) {
  const out = Object.create(null);
  for (const key of FIELD_KEYS) {
    const entry = (fields && fields[key]) || emptyState(key);
    out[key] = { ...entry };
  }
  const birth = out.birth_date && out.birth_date.status === FIELD_STATUSES.ANSWERED ? out.birth_date.value : null;
  out.age_band = { status: birth ? FIELD_STATUSES.ANSWERED : FIELD_STATUSES.UNKNOWN, value: birth ? deriveAgeBand(birth, now) : undefined, derivedFrom: 'birth_date' };
  if (!out.age_band.value) delete out.age_band.value;
  return out;
}

module.exports = Object.freeze({
  HIGH_SENSITIVE,
  isFieldKey,
  emptyState,
  emptyFields,
  validateValue,
  clampConfidence,
  sanitizeState,
  mergeState,
  normalizeFields,
  applyPatch,
  answeredKeys,
  answeredCount,
  missingKeys,
  pendingKeys,
  lowConfidenceGates,
  sensitiveSnapshot,
  buildConfirmPayload,
  toOwnerFields
});
