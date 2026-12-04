'use strict';

/**
 * 年龄门（Lane D）
 * 契约：MVP_CONTRACT.md §5.1 / §11.5
 * 18+ 是硬门：注册/资料确认/匹配前都要过；birth_date 不复制到其他表。
 */

const { deriveAgeBand } = require('../../core/constants.cjs');

function ageFromBirthDate(birthDate, now) {
  const at = now instanceof Date ? now : new Date();
  const born = birthDate instanceof Date ? birthDate : new Date(String(birthDate) + 'T00:00:00Z');
  if (Number.isNaN(born.getTime()) || Number.isNaN(at.getTime())) return null;
  let age = at.getUTCFullYear() - born.getUTCFullYear();
  const monthDelta = at.getUTCMonth() - born.getUTCMonth();
  if (monthDelta < 0 || (monthDelta === 0 && at.getUTCDate() < born.getUTCDate())) age -= 1;
  return age;
}

function isAdult(birthDate, now) {
  const age = ageFromBirthDate(birthDate, now);
  return typeof age === 'number' && age >= 18;
}

function ageBandOf(birthDate, now) {
  return deriveAgeBand(birthDate, now);
}

/**
 * @throws {Error & {code:'VALIDATION_ERROR'|'FORBIDDEN', details?:object}}
 */
function assertAdult(birthDate, now, opts) {
  const options = opts || {};
  if (typeof birthDate !== 'string' || birthDate.trim() === '') {
    const error = new Error('缺少出生日期，无法完成年龄校验');
    error.code = 'VALIDATION_ERROR';
    error.details = { field: 'birth_date' };
    throw error;
  }
  const age = ageFromBirthDate(birthDate, now);
  if (age === null) {
    const error = new Error('出生日期不合法');
    error.code = 'VALIDATION_ERROR';
    error.details = { field: 'birth_date' };
    throw error;
  }
  if (age < 18) {
    const error = new Error(options.message || '本产品仅限 18 岁以上用户使用');
    error.code = 'FORBIDDEN';
    error.details = { field: 'birth_date', reason: 'under_age' };
    throw error;
  }
  return { age, ageBand: ageBandOf(birthDate, now) };
}

module.exports = { ageFromBirthDate, isAdult, ageBandOf, assertAdult };
