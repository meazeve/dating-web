'use strict';

/**
 * 确认门槛（Lane B）
 * ------------------------------------------------------------------
 * 入池门槛来自契约 §6 的演示配置（app_config 可覆盖）：
 *   onboarding.admission_min_answered  默认 9/12
 *   onboarding.admission_min_confidence 默认 0.8（hard_gate 字段）
 *   terms + privacy 授权是 confirm 前置（§4.8 / §9.5）
 *
 * 输出结构化原因，绝不只回一个 false：缺哪些字段、哪些硬门置信度不足、缺哪个授权。
 * 注意：这里的 9/12 是「入池门槛」，不是「进入 S4 的收敛条件」（契约 §6.2）。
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
  const minAnswered = Number.isFinite(input.minAnswered) ? input.minAnswered : constants.LIMITS.ONBOARDING_MIN_ANSWERED;
  const minConfidence = Number.isFinite(input.minConfidence) ? input.minConfidence : constants.LIMITS.HARD_GATE_MIN_CONFIDENCE;
  const consents = {
    terms: !!(input.consents && input.consents.terms),
    privacy: !!(input.consents && input.consents.privacy)
  };

  const answered = fieldsUtil.answeredCount(fields);
  const missingFields = fieldsUtil.missingKeys(fields);
  const gates = fieldsUtil.lowConfidenceGates(fields, minConfidence);
  const reasons = [];

  if (!consents.terms || !consents.privacy) {
    reasons.push({
      code: 'term_not_accepted',
      message: '需要先同意条款与隐私政策',
      missingConsents: Object.entries(consents).filter(([, ok]) => !ok).map(([type]) => type)
    });
  }

  if (answered === 0) {
    reasons.push({ code: 'all_unknown', message: '还没有任何已答字段' });
  } else if (answered < minAnswered) {
    reasons.push({
      code: 'insufficient_fields',
      message: `已答 ${answered}/${total}，至少需要 ${minAnswered}`,
      answered,
      minAnswered,
      missingFields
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
  if (gate.answered < gate.minAnswered) {
    parts.push(`资料还差 ${gate.minAnswered - gate.answered} 项（已答 ${gate.answered}/${gate.total}）`);
  }
  if (gate.lowConfidenceGates && gate.lowConfidenceGates.length > 0) {
    parts.push(`硬门字段置信度不足：${gate.lowConfidenceGates.map(g => g.field).join('、')}`);
  }
  return parts.join('；') || null;
}

module.exports = Object.freeze({ evaluateConfirmGate, describeGate, isAnswered: status => status === FIELD_STATUSES.ANSWERED });
