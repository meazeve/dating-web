'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, USER } = require('./fixtures/harness.cjs');
const { extractRules, sanitizeLlmFields } = require('../extract.cjs');
const { evaluateConfirmGate, describeGate } = require('../gate.cjs');
const fields = require('../fields.cjs');
const { ONBOARDING_STATES: S } = require('../../../core/constants.cjs');

const answered = (value, quote) => ({ status: 'answered', value, quote, confidence: 0.95 });
const EXPECTATION = '我想认识的人可以概括为：在广州、20—26 岁、愿意认真了解彼此的男生；可以从摄影、电影或校园生活聊起。双方都愿意时，只安排白天公共场所、约一小时的咖啡或散步';

async function historicalConfirm(messages, options = {}) {
  const h = createHarness({ grants: [] });
  const started = await h.engine.startSession({ userId: USER });
  const sessionId = started.session.id;
  for (const [role, content] of messages) {
    await h.repos.onboarding.appendMessage({ userId: USER, sessionId, role, content });
  }
  const draft = fields.emptyFields();
  for (const [key, value] of Object.entries({ gender: 'female', birth_date: '1996-05-12', city: '上海', occupation: '产品经理' })) {
    draft[key] = fields.sanitizeState(key, answered(value, String(value)));
  }
  if (options.draftName) draft.display_name = fields.sanitizeState('display_name', options.draftName);
  await h.repos.onboarding.saveDraft({ userId: USER, sessionId, versionNo: 0, fields: draft, openQuestions: [] });
  await h.repos.onboarding.updateSession({ userId: USER, sessionId, state: S.S4_CONFIRM });
  const result = await h.engine.confirm({ userId: USER, sessionId, confirmIdempotencyKey: h.nextId(), fields: options.edits });
  return { h, sessionId, result };
}

test('confirm 从首次真实原话恢复带括号称呼，存草稿但不替用户授权', async () => {
  const { h, result } = await historicalConfirm([['user', '林知夏（模拟测试）']]);
  assert.equal(result.profile.fields.display_name.value, '林知夏（模拟测试）');
  assert.equal(h.repos.debug.draft(USER).fields.display_name.value, '林知夏（模拟测试）');
  assert.equal(result.draftVersion, 2);
  assert.equal(result.admissionReason, 'term_not_accepted');
  assert.equal(result.blocked, true);
  assert.equal(h.repos.debug.versions(USER).length, 0);
});

test('confirm 历史恢复采用最新明确更正，忽略 agent 与他人称呼', async () => {
  const { result } = await historicalConfirm([
    ['user', '我叫小林'], ['agent', '我叫小夏'],
    ['user', '我的名字请用：林知夏（模拟测试）。'],
    ['user', '朋友的名字是张三'], ['agent', '我叫小梅']
  ]);
  assert.equal(result.profile.fields.display_name.value, '林知夏（模拟测试）');
});

test('confirm 已有有效称呼不被更早历史覆盖', async () => {
  const { result } = await historicalConfirm([['user', '我叫旧称呼']], { draftName: answered('新称呼', '我的名字请用新称呼') });
  assert.equal(result.profile.fields.display_name.value, '新称呼');
});

test('confirm 显式编辑、显式跳过、主动清空优先于历史恢复', async () => {
  for (const name of [answered('本次称呼', '本次称呼'), { status: 'skipped' }, { status: 'unknown', source: 'user_edit' }]) {
    const { result } = await historicalConfirm([['user', '林知夏（模拟测试）']], { edits: { display_name: name } });
    assert.equal(result.profile.fields.display_name.status, name.status);
    if (name.status === 'answered') assert.equal(result.profile.fields.display_name.value, '本次称呼');
    else assert.equal(result.profile.fields.display_name.value, undefined);
    assert.equal(result.pendingFields.includes('display_name'), name.status !== 'skipped' && name.status !== 'answered');
  }
  const { result } = await historicalConfirm([['user', '我叫小林']], { draftName: { status: 'skipped' } });
  assert.equal(result.profile.fields.display_name.status, 'skipped');
});

test('confirm 没有本人称呼原话不编造，也不采集 agent 人设', async () => {
  for (const messages of [[], [['agent', '我叫林知夏（模拟测试）']], [['user', '你说你叫林知夏（模拟测试）']], [['user', '朋友的名字是林知夏']]]) {
    const { result } = await historicalConfirm(messages);
    assert.equal(result.profile.fields.display_name.status, 'unknown');
    assert.equal(result.profile.fields.display_name.value, undefined);
    assert.ok(result.missingFields.includes('display_name'));
  }
});

test('confirm 历史称呼后的明确拒答不被旧消息恢复', async () => {
  const { result } = await historicalConfirm([['user', '我叫小林'], ['user', '昵称先跳过，不想说']]);
  assert.equal(result.profile.fields.display_name.status, 'unknown');
});

test('完整期望原句保留约会边界，不冒充本人城市年龄性别', () => {
  const result = extractRules(EXPECTATION, { state: S.S4_CONFIRM }).fields;
  assert.equal(result.expect_text.value, EXPECTATION);
  for (const key of ['city', 'birth_date', 'gender', 'bio_text']) assert.equal(result[key], undefined, key);
});

test('确认态完整期望写草稿并针对实际缺项，不复读人设或泛问', async () => {
  const h = createHarness({ response: { reply: '这些我都记下了。说说我吧，我在上海做互联网，周末爱逛街听歌。你最近一次觉得有意思的事是什么？', extractedFields: {}, nextQuestion: null } });
  const started = await h.engine.startSession({ userId: USER });
  await h.repos.onboarding.updateSession({ userId: USER, sessionId: started.session.id, state: S.S4_CONFIRM });
  const result = await h.send(started.session.id, EXPECTATION);
  assert.equal(result.draft.fields.expect_text.value, EXPECTATION);
  assert.equal(result.draft.fields.gender.status, 'unknown');
  assert.equal(result.nextQuestion.fieldKey, 'display_name');
  assert.match(result.reply, /称呼|昵称/);
  assert.doesNotMatch(result.reply, /说说我|我在上海|有意思的事|还有什么/);
});

test('与缺项一致的合法自然回复原样保留，无 nextQuestion 也可采用', async () => {
  const reply = '林知夏，称呼记住了。方便聊聊你的性别吗？';
  const h = createHarness({ response: { reply, extractedFields: {}, nextQuestion: null } });
  const started = await h.engine.startSession({ userId: USER });
  const result = await h.send(started.session.id, '林知夏（模拟测试）');
  assert.equal(result.reply, reply);
  assert.equal(result.message.content, reply);
  assert.equal(result.nextQuestion.question, '方便聊聊你的性别吗？');
});

test('慢路径草稿按当前版本乐观锁，逐轮补充不冲突', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  for (const [i, content] of ['我叫小林', '我的昵称请用：林知夏（模拟测试）。', '我在广州'].entries()) {
    const result = await h.send(started.session.id, content);
    assert.equal(result.draftVersion, i + 1);
    assert.equal(h.repos.debug.draft(USER).versionNo, i + 1);
  }
});

test('原句及显式昵称纠正保留括号，不依赖模型', () => {
  for (const [content, state] of [
    ['林知夏（模拟测试）', S.S0_OPENING],
    ['我的昵称请用：林知夏（模拟测试）。', S.S4_CONFIRM],
    ['我的称呼改为：林知夏(模拟测试)。', S.S1_SELF],
    ['名字请用：林知夏（模拟测试）。', S.S4_CONFIRM],
    ['就写我叫林知夏（模拟测试）。', S.S4_CONFIRM]
  ]) {
    assert.equal(extractRules(content, { state }).fields.display_name?.value, content.includes('(模拟') ? '林知夏(模拟测试)' : '林知夏（模拟测试）');
  }
});

test('非规范键仅安全映射有原话证据的同义字段', () => {
  const content = '我的昵称请用：林知夏（模拟测试）。我平时喜欢徒步和读书。希望对方情绪稳定，喜欢户外。';
  const result = sanitizeLlmFields({
    nickname: answered('林知夏（模拟测试）', '我的昵称请用：林知夏（模拟测试）'),
    hobbies: answered('我平时喜欢徒步和读书', '我平时喜欢徒步和读书'),
    partner_expectations: answered('希望对方情绪稳定，喜欢户外', '希望对方情绪稳定，喜欢户外'),
    partner_age_range: answered([25, 32], '喜欢户外')
  }, content);
  assert.equal(result.fields.display_name?.value, '林知夏（模拟测试）');
  assert.match(result.fields.bio_text?.value || '', /徒步/);
  assert.match(result.fields.expect_text?.value || '', /情绪稳定/);
  assert.equal(result.dropped.some(item => item.key === 'partner_age_range'), true);
  assert.equal(sanitizeLlmFields({ name: answered('编造', '不存在的原话') }, content).fields.display_name, undefined);
});

test('期望对象自然表述可采集，但不能推断本人性别', () => {
  for (const content of ['想找情绪稳定、愿意沟通的男生', '我想认识温柔、有责任心的女生']) {
    const extracted = extractRules(content, { state: S.S2_EXPECT }).fields;
    assert.equal(extracted.expect_text?.value, content);
    assert.equal(extracted.gender, undefined);
    assert.equal(sanitizeLlmFields({ gender: answered('female', content) }, content).fields.gender, undefined);
  }
});

test('AI人设转述不是用户事实，有引用也不能入草稿', () => {
  const content = '你说你是男生，28岁，在上海做程序员，身高178，本科毕业。';
  assert.deepEqual(Object.keys(extractRules(content, { state: S.S0_OPENING }).fields), []);
  const result = sanitizeLlmFields({
    gender: answered('male', '男生'), city: answered('上海', '上海'),
    occupation: answered('程序员', '程序员'), height_cm: answered(178, '身高178')
  }, content);
  assert.equal(Object.keys(result.fields).length, 0);
});

test('确认态保存补资料并回复，仍须显式确认及同意', async () => {
  const h = createHarness({ llmMode: 'throw', engineConfig: { onboarding: { max_turns: { max: 1 } } } });
  const started = await h.engine.startSession({ userId: USER });
  await h.send(started.session.id, '我叫小林');
  const result = await h.send(started.session.id, '我的昵称请用：林知夏（模拟测试）。');
  assert.equal(result.state, S.S4_CONFIRM);
  assert.equal(result.session.canAcceptMessage, true);
  assert.equal(result.draft.fields.display_name.value, '林知夏（模拟测试）');
  assert.equal(result.message.role, 'agent');
  assert.match(result.reply, /性别/);
  assert.equal(h.repos.debug.versions(USER).length, 0);
  const snapshot = await h.engine.getSession({ userId: USER, sessionId: started.session.id });
  assert.equal(snapshot.fields.display_name.value, '林知夏（模拟测试）');
  assert.equal(snapshot.confirmGate.canConfirm, false);
});

test('明确纠正可覆盖同置信度旧答案', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  await h.send(started.session.id, '我叫小林');
  const result = await h.send(started.session.id, '我的昵称请用：林知夏（模拟测试）。');
  assert.equal(result.draft.fields.display_name.value, '林知夏（模拟测试）');
});

test('模型泛问/性别推断不能覆盖具体缺项及跳过决定', async () => {
  const h = createHarness({ response: {
    reply: '我是男生，你是女生吧？还有什么想补充的吗？',
    extractedFields: {}, nextQuestion: { fieldKey: 'gender', question: '你是女生吧？' }, openQuestions: ['还有什么想补充的吗？']
  } });
  const started = await h.engine.startSession({ userId: USER });
  const first = await h.send(started.session.id, '林知夏（模拟测试）');
  assert.equal(first.nextQuestion.fieldKey, 'gender');
  assert.match(first.reply, /性别/);
  assert.doesNotMatch(first.reply, /你是女生吧|还有什么|我是男生/);
  const skipped = await h.send(started.session.id, '这个先跳过');
  assert.equal(skipped.draft.fields.gender.status, 'skipped');
  assert.notEqual(skipped.nextQuestion?.fieldKey, 'gender');
  assert.doesNotMatch(skipped.reply, /性别|还有什么|女生吧/);
  assert.equal(skipped.openQuestions.some(q => /性别|还有什么/.test(q)), false);
});

test('阻塞提示仅含真实必填缺项，期望对象不误报硬阻塞', () => {
  const draft = fields.emptyFields();
  for (const [key, value] of Object.entries({ gender: 'female', birth_date: '1996-05-12', city: '上海', occupation: '产品经理' })) {
    draft[key] = fields.sanitizeState(key, answered(value, String(value)));
  }
  const gate = evaluateConfirmGate({ fields: draft, consents: { terms: true, privacy: true }, minAnswered: 5, minConfidence: 0.8 });
  assert.deepEqual(gate.missingFields, ['display_name']);
  assert.equal(describeGate(gate), '称呼还没有填写');
  draft.display_name = fields.sanitizeState('display_name', answered('林知夏（模拟测试）', '林知夏（模拟测试）'));
  const allowed = evaluateConfirmGate({ fields: draft, consents: { terms: true, privacy: true }, minAnswered: 5, minConfidence: 0.8 });
  assert.equal(allowed.canConfirm, true);
  assert.deepEqual(allowed.missingFields, []);
});
