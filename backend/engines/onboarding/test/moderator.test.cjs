'use strict';

/**
 * 循环防护与部分答案追问（契约补充）：
 *   - 部分答案（只说了年月）优先用针对性追问，且不重复原问句；
 *   - 同一字段问 ≥2 次仍无答案 → 红娘干预跳过该字段（用户不可见，落日志），换下一个。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createHarness, USER } = require('./fixtures/harness.cjs');

test('部分答案：只说年月时用针对性追问（含「哪一天」），不再回放原问句', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  await h.chat(started.session.id, ['我叫阿岚', '我是女生', '我在上海', '我做产品']);

  const r1 = await h.send(started.session.id, '1993年11月');
  assert.equal(r1.nextQuestion.fieldKey, 'birth_date');
  assert.match(r1.nextQuestion.question, /哪一天|具体日子/);
  assert.equal(r1.session.progress.answered >= 4, true);

  const r2 = await h.send(started.session.id, '记不清具体日子了');
  // 该字段已问 2 次：第 3 次选择时应被红娘跳过，不再问出生日期
  assert.notEqual(r2.nextQuestion && r2.nextQuestion.fieldKey, 'birth_date');
  const intervened = h.logs.some(item => item.event === 'onboarding.moderator_intervention' && item.payload && item.payload.field === 'birth_date');
  assert.equal(intervened, true, '应记录红娘干预日志（用户不可见）');
});

test('问句变体轮换：同一字段第二次被问时不会再是同一句', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  await h.chat(started.session.id, ['我叫阿岚', '我是女生']);

  const first = await h.send(started.session.id, '嗯');
  const target = first.nextQuestion.fieldKey;
  const q1 = first.nextQuestion.question;
  const second = await h.send(started.session.id, '嗯');
  if (second.nextQuestion && second.nextQuestion.fieldKey === target) {
    assert.notEqual(second.nextQuestion.question, q1, '同字段重复提问必须换句式');
  }
});
