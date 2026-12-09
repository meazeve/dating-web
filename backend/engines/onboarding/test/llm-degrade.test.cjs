'use strict';

/**
 * LLM 适配器降级单测（契约 §11.1 / §11.2）
 * 超时 / 坏 JSON / 缺 reply：
 *   - 规则能抽出东西 → 降级继续（只用规则，不编造）；
 *   - 规则什么也没有 → 保存用户消息后返回 502 UPSTREAM_LLM，不写脏草稿。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createHarness, USER } = require('./fixtures/harness.cjs');

test('超时 + 规则有信号：降级继续，字段来自规则', async () => {
  const h = createHarness({ llmMode: 'timeout' });
  const started = await h.engine.startSession({ userId: USER });

  const r = await h.send(started.session.id, '我在上海，做产品经理');

  assert.equal(r.degraded, 'timeout');
  assert.equal(r.extracted.city.value, '上海');
  assert.equal(r.extracted.occupation.value, '产品经理');
  assert.equal(r.message.role, 'agent');
  assert.equal(r.message.content.length > 0, true, '降级也要有回复，不能空消息');
  assert.equal(h.repos.debug.userMessages(started.session.id).length, 1);
});

test('坏 JSON + 规则有信号：按规则继续，不把整段模型文本当回复', async () => {
  const h = createHarness({ llmMode: 'bad-json' });
  const started = await h.engine.startSession({ userId: USER });

  const r = await h.send(started.session.id, '身高168，本科毕业');

  assert.equal(r.degraded, 'UPSTREAM_LLM');
  assert.equal(r.extracted.height_cm.value, 168);
  assert.equal(r.extracted.education_level.value, 'bachelor');
  assert.equal(/走神/.test(r.message.content), false, '不可解析的模型文本不能直接发给用户');
  assert.equal(h.repos.debug.draft(USER).fields.height_cm.value, 168);
});

test('坏 JSON + 规则没信号：502，用户消息已保存，草稿不变脏', async () => {
  const h = createHarness({ llmMode: 'bad-json' });
  const started = await h.engine.startSession({ userId: USER });

  await assert.rejects(
    () => h.send(started.session.id, '今天天气不错'),
    err => err.code === 'UPSTREAM_LLM'
      && err.http === 502
      && err.details.saved === true
      && typeof err.details.messageId === 'string'
  );

  assert.equal(h.repos.debug.userMessages(started.session.id).length, 1, '用户消息必须已保存');
  const draft = h.repos.debug.draft(USER);
  assert.equal(draft === null || draft.fields.height_cm === undefined, true);
  const session = h.repos.debug.session(started.session.id);
  assert.equal(session.state, 'S0_opening', '失败不推进状态');
});

test('超时 + 规则没信号：同样 502', async () => {
  const h = createHarness({ llmMode: 'timeout' });
  const started = await h.engine.startSession({ userId: USER });

  await assert.rejects(
    () => h.send(started.session.id, '嗯嗯'),
    err => err.code === 'UPSTREAM_LLM' && err.details.reason === 'timeout'
  );
});

test('缺 reply：视为不可解析', async () => {
  const h = createHarness({ llmMode: 'no-reply' });
  const started = await h.engine.startSession({ userId: USER });

  await assert.rejects(
    () => h.send(started.session.id, '随便看看'),
    err => err.code === 'UPSTREAM_LLM'
  );
});

test('适配器调用形状：purpose + system + jsonSchema + 禁止直接拼超长 prompt', async () => {
  const h = createHarness({ llmMode: 'ok', reply: '了解。' });
  const started = await h.engine.startSession({ userId: USER });
  await h.send(started.session.id, '我叫阿岚');

  const call = h.llm.calls[0];
  assert.equal(call.purpose, 'onboarding_turn');
  assert.equal(typeof call.system, 'string');
  assert.equal(call.system.length > 0, true);
  assert.equal(call.system.includes('{{'), false, '模板变量必须已渲染');
  assert.equal(Array.isArray(call.messages), true);
  assert.equal(call.messages[0].role, 'system');
  assert.equal(call.messages[call.messages.length - 1].content, '我叫阿岚');
  assert.equal(typeof call.jsonSchema, 'object');
  assert.equal(h.llm.calls.length, 1, '一条消息只调一次模型');
});

test('模型幻觉字段（引用不在原话里）被丢弃，不相关追问按实际缺项纠正', async () => {
  const h = createHarness({
    response: {
      reply: '知道了，那你平时喜欢做什么？',
      extractedFields: {
        birth_date: { status: 'answered', value: '1990-01-01', confidence: 0.99, type: 'fact', source: 'agent_extract', quote: '我1990年出生的' }
      },
      openQuestions: [],
      nextQuestion: null,
      kbGaps: []
    }
  });
  const started = await h.engine.startSession({ userId: USER });

  const r = await h.send(started.session.id, '今天加班到很晚，有点累');

  assert.equal(Object.keys(r.extracted).includes('birth_date'), false);
  assert.equal(r.nextQuestion.fieldKey, 'display_name');
  assert.match(r.message.content, /称呼|昵称|名字/);
  const field = h.repos.debug.draft(USER).fields.birth_date;
  assert.equal(field === undefined || field.status === 'unknown', true, '幻觉不能落库');
});

test('模型补充字段（有原话引用）被接受，置信度被压到 0.85 以下', async () => {
  const h = createHarness({
    response: {
      reply: '深圳挺好的，那边节奏快。',
      extractedFields: {
        city: { status: 'answered', value: '深圳', confidence: 0.99, type: 'fact', source: 'agent_extract', quote: '深圳' }
      },
      openQuestions: [],
      nextQuestion: null,
      kbGaps: []
    }
  });
  const started = await h.engine.startSession({ userId: USER });

  const r = await h.send(started.session.id, '我最近搬到深圳啦');

  assert.equal(r.extracted.city.value, '深圳');
  assert.equal(r.extracted.city.confidence <= 0.85, true);
  assert.equal(r.degraded, null);
});

test('越界话题：不回答，转 kb_gaps，仍给安全回复', async () => {
  const h = createHarness({ llmMode: 'ok', reply: '这个我答不了。' });
  const started = await h.engine.startSession({ userId: USER });

  const r = await h.send(started.session.id, '我最近确诊了抑郁症，该吃什么药？');

  assert.equal(r.degraded, 'boundary_redirect');
  assert.equal(r.kbGaps.some(item => item.reason === 'out_of_scope'), true);
  assert.equal(r.message.content.length > 0, true);
  assert.equal(/吃什么药/.test(r.message.content), false, '不能复述越界内容');
});

test('越界话题：模型自然婉拒只要合规就采用，不再套固定模板', async () => {
  const reply = '这种事我真不敢给建议，还是听医生的更稳。对了，平时怎么称呼你？';
  const h = createHarness({ llmMode: 'ok', reply });
  const started = await h.engine.startSession({ userId: USER });

  const r = await h.send(started.session.id, '我最近确诊了抑郁症，该吃什么药？');

  assert.equal(r.degraded, 'boundary_redirect');
  assert.equal(r.message.content, reply);
  assert.equal(h.llm.calls.length, 1, '越界轮也要交给模型');
  assert.match(h.llm.calls[0].system, /超出资料收集范围/);
});

test('越界话题：模型回复复述越界细节时退回安全模板', async () => {
  const h = createHarness({ llmMode: 'ok', reply: '确诊后按医嘱吃药，别拖。平时怎么称呼你？' });
  const started = await h.engine.startSession({ userId: USER });

  const r = await h.send(started.session.id, '我最近确诊了抑郁症，该吃什么药？');

  assert.equal(r.degraded, 'boundary_redirect');
  assert.equal(/确诊|吃药/.test(r.message.content), false, '不能复述越界细节');
  assert.match(r.message.content, /答不准/);
});

test('越界话题：模型不可用时退回固定安全模板', async () => {
  const h = createHarness({ llmMode: 'timeout' });
  const started = await h.engine.startSession({ userId: USER });

  const r = await h.send(started.session.id, '我最近确诊了抑郁症，该吃什么药？');

  assert.equal(r.degraded, 'boundary_redirect');
  assert.match(r.message.content, /答不准/);
  assert.equal(/吃什么药/.test(r.message.content), false);
});
