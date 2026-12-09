'use strict';

/**
 * 提示词模板单测（任务 5）
 * 模板可版本化、占位符必须渲染、12 个字段都有追问话术、敏感字段有标记。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const constants = require('../../../core/constants.cjs');
const prompts = require('../../../prompts/onboarding/manifest.cjs');

const DIR = path.join(__dirname, '../../..', 'prompts', 'onboarding');

test('模板文件齐全且不含未渲染占位符残留（加载时已 trim/去注释）', () => {
  for (const file of Object.values(prompts.TEMPLATE_FILES)) {
    const full = path.join(DIR, file);
    assert.equal(fs.existsSync(full), true, `${file} 不存在`);
    const tpl = fs.readFileSync(full, 'utf8');
    assert.equal(tpl.length > 50, true, `${file} 太短`);
  }

  const opening = prompts.template('s0Opening');
  assert.equal(opening.startsWith('<!--'), false, '模板版本注释要被剥掉');
  assert.equal(opening.includes('{{'), true, '模板里应当保留占位符写法');

  for (const name of ['system', 'probe', 'converge', 'confirmSummary', 'boundary', 'boundaryTurn', 'extractSystem']) {
    const tpl = prompts.template(name);
    assert.equal(tpl.trim().length > 0, true, `${name} 为空`);
    assert.equal(tpl.includes('<!--'), false, `${name} 仍有 HTML 注释`);
  }
});

test('render 注入变量：全部替换', () => {
  const text = prompts.render('s0Opening', { question: '怎么称呼你？' });
  assert.match(text, /怎么称呼你/);
  assert.equal(/\{\{/.test(text), false);

  const probe = prompts.render('probe', { ack: '好，记下了。', question: '你现在常住哪个城市？' });
  assert.match(probe, /记下了/);
  assert.match(probe, /哪个城市/);

  const summary = prompts.render('confirmSummary', { summary_lines: '- 城市：上海', open_questions: '暂无' });
  assert.match(summary, /上海/);
  assert.match(summary, /暂无/);

  const converge = prompts.render('converge', { answered: 9, total: 12, missing: '出生日期', forced_note: '' });
  assert.match(converge, /9/);
  assert.match(converge, /出生日期/);

  const boundary = prompts.render('boundary', { topic: '医疗诊断', question: '我们继续聊资料吧。' });
  assert.match(boundary, /医疗诊断/);

  const boundaryTurn = prompts.render('boundaryTurn', { topic: '医疗诊断' });
  assert.match(boundaryTurn, /医疗诊断/);
  assert.match(boundaryTurn, /自然婉拒|不套固定句式/);
});

test('缺变量必须抛错，而不是把 {{x}} 发给模型', () => {
  assert.throws(() => prompts.render('probe', { ack: '好' }), /缺少变量/);
  assert.throws(() => prompts.render('not_a_template', {}), /未注册/);
});

test('12 个字段都有追问话术；敏感字段被标记', () => {
  for (const key of constants.FIELD_KEYS) {
    const question = prompts.questionFor(key);
    assert.equal(typeof question, 'string', `${key} 缺追问话术`);
    assert.equal(question.length > 4, true, `${key} 话术太短`);
    assert.equal(question.includes('{{'), false);
  }

  for (const key of ['gender', 'birth_date', 'gender_preference']) {
    assert.equal(prompts.isSensitiveQuestion(key), true, `${key} 应标记 sensitive`);
  }
  assert.equal(prompts.isSensitiveQuestion('city'), false);
  assert.equal(prompts.questionFor('unknown_field'), null);
});

test('状态追问顺序只使用已登记字段', () => {
  const states = ['S0_opening', 'S1_self', 'S2_expect', 'S3_gaps'];
  for (const state of states) {
    const order = prompts.orderFor(state);
    assert.equal(order.length > 0, true, `${state} 缺顺序`);
    for (const key of order) {
      assert.equal(constants.FIELD_KEYS.includes(key), true, `${state} 出现未登记字段 ${key}`);
    }
  }
  assert.deepEqual(prompts.orderFor('nope'), []);
});

test('枚举值有中文标签（确认摘要不能出现 bachelor / long_term）', () => {
  assert.equal(prompts.labelValue('education_level', 'bachelor'), '本科');
  assert.equal(prompts.labelValue('relationship_status', 'long_term'), '长期稳定');
  assert.equal(prompts.labelValues('gender_preference', ['male']), '男生');
  assert.equal(prompts.labelValue('city', '上海'), '上海');
});

test('确定性：同一 seed 的 ack 稳定，schema 可直接给适配器', () => {
  assert.equal(prompts.ackFor(3), prompts.ackFor(3));
  assert.equal(typeof prompts.ackFor(0), 'string');

  const schema = prompts.schema();
  assert.equal(typeof schema, 'object');
  assert.equal(typeof schema.properties, 'object');
  assert.equal(schema.properties.extractedFields === undefined ? false : true, true);
  assert.equal(prompts.PROMPT_VERSION, 'onboarding-prompts-2.1.3');
});
