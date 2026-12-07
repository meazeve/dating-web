'use strict';

/**
 * 确认门槛（Lane B）
 * ------------------------------------------------------------------
 * 入池要求：ENTRY_FIELDS（称呼/性别/出生日期/常住城市/职业）5 项全部 answered；
 * 其余 7 项为选填，不阻塞入池。terms + privacy 授权是 confirm 前置。
 * 输出结构化原因，绝不只回一个 false：缺哪些字段、哪些硬门置信度不足、缺哪个授权。
 */

const constants = require('../../core/constants.cjs');
const fieldsUtil = require('./fields.cjs');

const { FIELD_STATUSES } = constants;

/**
 * @param {object} input
 * @param {object} input.fields 规范化后的 12 字段
 * @param {{terms:boolean,privacy:boolean}} input.consents
 * @param {number} input.minAnswered
 * @param {number} input.minConfidence
 * @returns {{
 *   canConfirm:boolean, answered:number, total:number, minAnswered:number, minConfidence:number,
 *   admissionReason:string, reasons:Array<object>,
 *   missingFields:string[], lowConfidenceGates:Array<object>,
 *   consents:{terms:boolean,privacy:boolean}
 * }}
 */
function evaluateConfirmGate(input) {
  const fields = input.fields || fieldsUtil.emptyFields();
  const total = constants.FIELD_KEYS.length;
  const minAnswered = Number.isFinite(input.minAnswered) ? input.minAnswered : constants.ENTRY_FIELDS.length;
  const minConfidence = Number.isFinite(input.minConfidence) ? input.minConfidence : constants.LIMITS.HARD_GATE_MIN_CONFIDENCE;
  const consents = {
    terms: !!(input.consents && input.consents.terms),
    privacy: !!(input.consents && input.consents.privacy)
  };

  const answered = fieldsUtil.answeredCount(fields);
  const missingFields = constants.ENTRY_FIELDS.filter(key => !fields[key] || fields[key].status !== FIELD_STATUSES.ANSWERED);
  const gates = fieldsUtil.lowConfidenceGates(fields, minConfidence);
  const reasons = [];

  /* 入池按「5 项关键字段是否全有答案」判定，而不是按回答数量——
     答了 5 项选填但缺性别照样不该入池。 */
  const missingEntry = constants.ENTRY_FIELDS.filter(key => {
    const entry = fields[key];
    return !entry || entry.status !== FIELD_STATUSES.ANSWERED;
  });

  if (!consents.terms || !consents.privacy) {
    reasons.push({
      code: 'term_not_accepted',
      message: '需要先同意条款与隐私政策',
      missingConsents: Object.entries(consents).filter(([, ok]) => !ok).map(([type]) => type)
    });
  }

  if (answered === 0) {
    reasons.push({ code: 'all_unknown', message: '还没有任何已答字段' });
  } else if (missingEntry.length > 0) {
    reasons.push({
      code: 'insufficient_fields',
      message: missingEntry.map(key => `${constants.FIELD_BY_KEY[key].label}还没有填写`).join('；'),
      answered,
      minAnswered,
      missingFields: missingEntry
    });
  }

  if (gates.length > 0) {
    reasons.push({
      code: 'low_confidence_gates',
      message: `硬门字段置信度低于 ${minConfidence}`,
      fields: gates.map(gate => ({ field: gate.field, confidence: gate.confidence, required: gate.required }))
    });
  }

  let admissionReason = 'pass';
  if (reasons.some(r => r.code === 'term_not_accepted')) admissionReason = 'term_not_accepted';
  else if (reasons.some(r => r.code === 'all_unknown')) admissionReason = 'all_unknown';
  else if (reasons.some(r => r.code === 'insufficient_fields')) admissionReason = 'insufficient_fields';
  else if (reasons.some(r => r.code === 'low_confidence_gates')) admissionReason = 'low_confidence_gates';

  return {
    canConfirm: reasons.length === 0,
    answered,
    total,
    minAnswered,
    minConfidence,
    admissionReason,
    reasons,
    missingFields,
    lowConfidenceGates: gates,
    consents
  };
}

/** 给 confirmed=true 但 admitted=false 的场景生成给人看的一句话（不暴露敏感值）。 */
function describeGate(gate) {
  if (!gate || gate.canConfirm) return null;
  const parts = [];
  if (gate.consents && (!gate.consents.terms || !gate.consents.privacy)) {
    parts.push('需要先同意条款与隐私政策');
  }
  for (const key of gate.missingFields || []) {
    parts.push(`${constants.FIELD_BY_KEY[key].label}还没有填写`);
  }
  for (const item of gate.lowConfidenceGates || []) {
    if (!(gate.missingFields || []).includes(item.field)) {
      parts.push(`${constants.FIELD_BY_KEY[item.field].label}还需要你确认一下`);
    }
  }
  return parts.join('；') || null;
}

module.exports = Object.freeze({ evaluateConfirmGate, describeGate, isAnswered: status => status === FIELD_STATUSES.ANSWERED });
