'use strict';

/**
 * onboarding 提示词模板加载器（Lane B）
 * ------------------------------------------------------------------
 * 模板放同目录 *.md / *.json，本文件只负责「读取 + 变量注入」。
 * 禁止在引擎里运行时拼超长 system prompt：需要新话术就加模板文件并升版本号。
 */

const fs = require('node:fs');
const path = require('node:path');

const PROMPT_VERSION = 'onboarding-prompts-2.0.1';

const TEMPLATE_FILES = Object.freeze({
  system: '00_system.md',
  s0Opening: 's0_opening.md',
  probe: 'probe.md',
  converge: 'converge.md',
  confirmSummary: 'confirm_summary.md',
  boundary: 'boundary.md',
  sensitiveConsent: 'sensitive_consent.md',
  extractSystem: 'extract.system.md'
});

const templates = Object.create(null);
for (const [name, file] of Object.entries(TEMPLATE_FILES)) {
  templates[name] = fs.readFileSync(path.join(__dirname, file), 'utf8')
    .replace(/\r\n/g, '\n')
    // 去掉模板顶部的版本注释（<!-- prompt: ... -->），避免泄漏到用户可见话术里
    .replace(/^\s*<!--[\s\S]*?-->\s*/, '')
    .trim();
}

const extractSchema = JSON.parse(fs.readFileSync(path.join(__dirname, 'extract.schema.json'), 'utf8'));
const questions = JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.zh.json'), 'utf8'));

const PLACEHOLDER = /\{\{([a-zA-Z0-9_]+)\}\}/g;

/**
 * 渲染模板。缺变量直接抛错——宁可启动/测试失败，也不要发出带 {{x}} 的提示词。
 * @param {keyof typeof TEMPLATE_FILES} name
 * @param {Record<string, string|number>} vars
 * @returns {string}
 */
function render(name, vars) {
  const tpl = templates[name];
  if (typeof tpl !== 'string') throw new Error(`未注册的 onboarding 模板：${name}`);
  const missing = [];
  const out = tpl.replace(PLACEHOLDER, (whole, key) => {
    if (!vars || !Object.prototype.hasOwnProperty.call(vars, key)) {
      missing.push(key);
      return whole;
    }
    return String(vars[key]);
  });
  if (missing.length > 0) {
    throw new Error(`onboarding 模板 ${name} 缺少变量：${[...new Set(missing)].join(',')}`);
  }
  return out;
}

function template(name) {
  const tpl = templates[name];
  if (typeof tpl !== 'string') throw new Error(`未注册的 onboarding 模板：${name}`);
  return tpl;
}

/**
 * 主问句。seed 提供时会按 seed 在 [question, ...variants] 里轮换，
 * 避免同一字段反复被问到同一句话（模板重复是最明显的「机器人感」来源）。
 */
function questionFor(fieldKey, seed) {
  const entry = questions.fields && questions.fields[fieldKey];
  if (!entry || typeof entry.question !== 'string') return null;
  const pool = [entry.question].concat(Array.isArray(entry.variants) ? entry.variants : []);
  if (!Number.isFinite(seed)) return pool[0];
  const idx = Math.abs(Math.trunc(seed)) % pool.length;
  return pool[idx];
}

/** 部分答案（如只说了年份/月份）的针对性追问，每个字段最多用一次。 */
function followUpFor(fieldKey) {
  const entry = questions.fields && questions.fields[fieldKey];
  return entry && typeof entry.followUp === 'string' ? entry.followUp : null;
}

/** 可选项提示（可附加在主问句后，给用户留白与选择）。 */
function optionsFor(fieldKey) {
  const entry = questions.fields && questions.fields[fieldKey];
  return entry && typeof entry.options === 'string' ? entry.options : null;
}

function isSensitiveQuestion(fieldKey) {
  const entry = questions.fields && questions.fields[fieldKey];
  return !!(entry && entry.sensitive);
}

/** 把枚举值渲染成中文（确认摘要、追问话术里都不能出现 bachelor / long_term 这种机器值）。 */
function labelValue(fieldKey, value) {
  const map = (questions.labels && questions.labels[fieldKey]) || null;
  if (map && typeof map[value] === 'string') return map[value];
  return value === undefined || value === null ? '' : String(value);
}

function labelValues(fieldKey, values) {
  const list = Array.isArray(values) ? values : [values];
  return list.map(v => labelValue(fieldKey, v)).filter(Boolean).join('、');
}

function orderFor(state) {
  const list = questions.order && questions.order[state];
  return Array.isArray(list) ? list.slice() : [];
}

function ackFor(seed) {
  const list = Array.isArray(questions.acks) && questions.acks.length > 0 ? questions.acks : ['好。'];
  const idx = Number.isFinite(seed) ? Math.abs(Math.trunc(seed)) % list.length : 0;
  return list[idx];
}

module.exports = Object.freeze({
  PROMPT_VERSION,
  QUESTION_VERSION: questions.version,
  SCHEMA_VERSION: extractSchema.$comment,
  TEMPLATE_FILES,
  render,
  template,
  questionFor,
  followUpFor,
  optionsFor,
  isSensitiveQuestion,
  labelValue,
  labelValues,
  orderFor,
  ackFor,
  schema: () => extractSchema,
  questions: () => questions
});
