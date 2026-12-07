'use strict';

/**
 * 任务书 API 形状回归（Lane B）
 * ------------------------------------------------------------------
 * 锁定任务书要求的入口与返回结构（与契约 §11.2 的方法是同一实现的不同名字）：
 *   startSession({userId, forceNew}) -> {session, openingMessage, state}
 *   handleMessage({userId, sessionId, text, clientMessageId})
 *     -> {reply, extractedFields, state, turnCount, draft, canConfirm, openQuestions}
 *   resume({userId, sessionId?})
 *   confirm({userId, sessionId, fields, termsVersion, idempotencyKey})
 *     -> {profile, state, eligible}
 * 同时锁住：中文口语抽取、LLM 不能跳状态、敏感提示只发一次、拒答不算已答、公开投影无出生日期。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const constants = require('../../../core/constants.cjs');
const projection = require('../projection.cjs');
const { createHarness, GOOD_CONVERSATION, USER, OTHER_USER } = require('./fixtures/harness.cjs');

const S = constants.ONBOARDING_STATES;
const KEY = '00000000-0000-4000-8000-000000000b01';

async function reachConfirm(h) {
  const started = await h.engine.startSession({ userId: USER });
  const results = await h.chat(started.session.id, GOOD_CONVERSATION);
  return { sessionId: started.session.id, last: results[results.length - 1] };
}

test('startSession：返回 {session, openingMessage, state}，阈值来自 constants', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });

  assert.equal(started.state, S.S0_OPENING);
  assert.equal(started.session.state, S.S0_OPENING);
  assert.equal(started.session.turnCount, 0);
  assert.match(started.session.id, /^[0-9a-f-]{36}$/);
  assert.equal(started.openingMessage.role, 'agent');
  assert.match(started.openingMessage.content, /称呼/);
  assert.equal(started.settings.maxTurns, constants.LIMITS.ONBOARDING_MAX_TURNS);
  assert.equal(started.settings.minAnswered, constants.LIMITS.ONBOARDING_MIN_ANSWERED);
  assert.equal(started.settings.minConfidence, constants.LIMITS.HARD_GATE_MIN_CONFIDENCE);

  const again = await h.engine.startSession({ userId: USER });
  assert.equal(again.session.id, started.session.id, '未 forceNew 时续用同一会话');
  const fresh = await h.engine.startSession({ userId: USER, forceNew: true });
  assert.notEqual(fresh.session.id, started.session.id, 'forceNew 开新会话');
});

test('handleMessage：中文口语「95 年、杭州、做产品、想找认真的」按规则落库，年份只记 pending', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });

  const r = await h.engine.handleMessage({
    userId: USER,
    sessionId: started.session.id,
    text: '95 年、杭州、做产品、想找认真的',
    clientMessageId: h.nextId()
  });

  assert.equal(typeof r.reply, 'string');
  assert.equal(r.reply.length > 0, true);
  assert.equal(r.state, S.S0_OPENING);
  assert.equal(r.turnCount, 1);
  assert.equal(r.canConfirm, false);
  assert.equal(r.extractedFields.city.value, '杭州');
  assert.equal(r.extractedFields.occupation.value, '产品');
  assert.deepEqual(r.extractedFields.relationship_status.value, ['long_term']);
  assert.equal(r.extractedFields.birth_date.status, 'pending', '只给年份不猜月日');
  assert.equal('value' in r.extractedFields.birth_date, false);
  assert.equal(r.extractedFields.gender, undefined, '「想找认真的」不能被当成性别');
  assert.equal(r.draft.versionNo, 1);
  assert.equal(r.draft.fields.city.value, '杭州');
  assert.equal(Array.isArray(r.openQuestions), true);

  const system = h.llm.calls[0].system;
  assert.match(system, /不猜、不补、不编/);
  assert.match(system, /不替用户表态/);
  assert.match(system, /可参考的判据/);
  assert.match(system, /可参考的话题/);
  assert.match(system, /T\d{2}\(/);
  assert.equal(system.includes('{{'), false, '模板变量必须全部渲染');
});

test('clientMessageId 幂等：同一 id 重放不重复推进轮次，也不产生第二个草稿版本', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  const id = h.nextId();

  const first = await h.engine.handleMessage({ userId: USER, sessionId: started.session.id, text: '我叫阿岚', clientMessageId: id });
  const second = await h.engine.handleMessage({ userId: USER, sessionId: started.session.id, text: '我叫阿岚', clientMessageId: id });

  assert.equal(second.replayed, true);
  assert.equal(second.reply, first.reply);
  assert.equal(second.turnCount, 1);
  assert.equal(second.draft.versionNo, first.draft.versionNo);
  assert.equal(h.repos.debug.userMessages(started.session.id).length, 1);
});

test('resume：带 sessionId 返回可续聊快照；不带则复用当前活跃会话', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  await h.chat(started.session.id, ['我叫阿岚', '我是女生']);

  const r = await h.engine.resume({ userId: USER, sessionId: started.session.id });
  assert.equal(r.resumed, true);
  assert.equal(r.reused, true);
  assert.equal(r.session.id, started.session.id);
  assert.equal(r.state, S.S1_SELF);
  assert.equal(r.session.turnCount, 2);
  assert.equal(r.messages.length, 5, '开场 + 2 轮问答');
  assert.equal(r.draft.versionNo, 2);
  assert.equal(r.canConfirm, false);
  assert.equal(Array.isArray(r.openQuestions), true);
  assert.match(r.openingMessage.content, /称呼/);

  const auto = await h.engine.resume({ userId: USER });
  assert.equal(auto.session.id, started.session.id);
  assert.equal(auto.resumed, true);

  await assert.rejects(
    () => h.engine.resume({ userId: OTHER_USER, sessionId: started.session.id }),
    err => err.code === 'FORBIDDEN'
  );
});

test('confirm：接受 idempotencyKey 别名，返回 {profile, state, eligible}，公开投影无出生日期', async () => {
  const h = createHarness();
  const { sessionId, last } = await reachConfirm(h);
  assert.equal(last.state, S.S4_CONFIRM);

  const r = await h.engine.confirm({
    userId: USER,
    sessionId,
    idempotencyKey: KEY,
    draftVersion: last.draftVersion,
    fields: { birth_date: { status: 'answered', value: '1995-03-12', confidence: 1 } },
    termsVersion: h.consentVersion
  });

  assert.equal(r.confirmed, true);
  assert.equal(r.blocked, false);
  assert.equal(r.state, S.S5_POOL_ELIGIBLE);
  assert.equal(r.eligible, true);
  assert.equal(r.canConfirm, false);
  assert.equal(r.profile.userId, USER);
  assert.equal(r.profile.fields.birth_date.value, '1995-03-12', '本人视图允许原值');
  assert.equal(r.profile.derived.ageBand, '30-34');

  const card = projection.projectMatchCard(r.profile);
  assert.equal(card.ageBand, '30-34');
  assert.equal(card.city, '上海');
  assert.equal(Object.prototype.hasOwnProperty.call(card, 'birth_date'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(card, 'birthDate'), false);
  assert.equal(JSON.stringify(card).includes('1995'), false, '候选卡不能出现出生日期');
  assert.equal(card.gender, undefined, '性别只用于硬门，不进候选卡');

  const mutual = projection.projectAfterMutual(r.profile);
  assert.equal(mutual.occupation, '产品经理');
  assert.equal(mutual.genderPreference, undefined);
  assert.equal(JSON.stringify(mutual).includes('1995-03-12'), false);

  assert.equal(h.repos.debug.session(sessionId).state, S.S5_POOL_ELIGIBLE);
  assert.equal(h.repos.debug.versions(USER).length, 1);
});

test('confirm 幂等：同一个 idempotencyKey 重放旧版本，不产生第二个版本', async () => {
  const h = createHarness();
  const { sessionId, last } = await reachConfirm(h);

  const first = await h.engine.confirm({ userId: USER, sessionId, idempotencyKey: KEY, draftVersion: last.draftVersion });
  const again = await h.engine.confirm({ userId: USER, sessionId, idempotencyKey: KEY, draftVersion: last.draftVersion });

  assert.equal(first.eligible, true);
  assert.equal(again.replayed, true);
  assert.equal(again.profileVersionId, first.profileVersionId);
  assert.equal(again.versionNo, first.versionNo);
  assert.equal(again.state, first.state);
  assert.equal(h.repos.debug.versions(USER).length, 1);
});

test('confirm 未达门槛：停在 S4，给最多 3 条待补问题，可补聊但不能跳过显式确认', async () => {
  const h = createHarness({ engineConfig: { onboarding: { max_turns: { max: 2 } } } });
  const started = await h.engine.startSession({ userId: USER });
  const turns = await h.chat(started.session.id, ['我叫阿岚', '我是女生']);
  assert.equal(turns[turns.length - 1].state, S.S4_CONFIRM);

  const r = await h.engine.confirm({
    userId: USER,
    sessionId: started.session.id,
    idempotencyKey: KEY,
    consents: { terms: true, privacy: true }
  });

  assert.equal(r.confirmed, false);
  assert.equal(r.blocked, true);
  assert.equal(r.eligible, false);
  assert.equal(r.state, S.S4_CONFIRM);
  assert.equal(r.canConfirm, false);
  assert.equal(r.admissionReason, 'insufficient_fields');
  assert.equal(Array.isArray(r.openQuestions), true);
  assert.equal(r.openQuestions.length > 0 && r.openQuestions.length <= 3, true);
  assert.equal(r.openQuestions.every(item => typeof item === 'string'), true);
  assert.equal(r.pendingFields.length <= 3, true);
  assert.equal(r.answeredFields < 9, true);
  assert.equal(r.missingFields.includes('birth_date'), true, '未答字段是 unknown，不算通过');
  assert.match(r.message, /出生日期还没有填写/);
  assert.deepEqual(r.missingFields, ['birth_date', 'city', 'occupation']);
  assert.doesNotMatch(r.message, /期待对象|expect_text|身高|学历/);
  assert.equal(r.profile.fields.birth_date.value, undefined);
  assert.equal(h.repos.debug.versions(USER).length, 0, '阻断时不写版本');
  assert.equal(h.repos.debug.session(started.session.id).state, S.S4_CONFIRM);

  const supplement = await h.engine.handleMessage({
    userId: USER, sessionId: started.session.id,
    text: '我在广州', clientMessageId: h.nextId()
  });
  assert.equal(supplement.state, S.S4_CONFIRM);
  assert.equal(supplement.draft.fields.city.value, '广州');
  assert.equal(h.repos.debug.versions(USER).length, 0);
});

test('LLM 的 stateHint 不能推进状态：一轮对话后仍在 S0，confirm 仍然被拒', async () => {
  const h = createHarness({
    response: {
      reply: '收到。',
      extractedFields: {},
      nextQuestion: { fieldKey: 'gender', question: '你的性别？' },
      openQuestions: [],
      stateHint: 'S4_confirm',
      kbGaps: []
    }
  });
  const started = await h.engine.startSession({ userId: USER });

  const r = await h.engine.handleMessage({
    userId: USER,
    sessionId: started.session.id,
    text: '我叫阿岚',
    clientMessageId: h.nextId()
  });

  assert.equal(r.state, S.S0_OPENING);
  assert.equal(r.transition.to, S.S0_OPENING);
  assert.equal(r.nextQuestion.fieldKey, 'gender', 'LLM 只能换问题，不能换状态');
  assert.equal(r.nextQuestion.question, '你的性别？');
  assert.equal(h.repos.debug.session(started.session.id).state, S.S0_OPENING);

  await assert.rejects(
    () => h.engine.confirm({ userId: USER, sessionId: started.session.id, idempotencyKey: KEY }),
    err => err.code === 'STATE_INVALID'
  );
});

test('敏感字段不再附声明式提示，改由人设自报家门带出', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });

  const r1 = await h.engine.handleMessage({ userId: USER, sessionId: started.session.id, text: '我叫阿岚', clientMessageId: h.nextId() });
  assert.doesNotMatch(r1.reply, /只用于双向匹配|不会写进日志|补充说明/, '不应出现声明式话术');

  const r2 = await h.engine.handleMessage({ userId: USER, sessionId: started.session.id, text: '我是女生', clientMessageId: h.nextId() });
  assert.doesNotMatch(r2.reply, /只用于双向匹配|不会写进日志|补充说明/);

  const r3 = await h.engine.handleMessage({ userId: USER, sessionId: started.session.id, text: '我在杭州', clientMessageId: h.nextId() });
  assert.doesNotMatch(r3.reply, /补充说明/);

  const r4 = await h.engine.handleMessage({ userId: USER, sessionId: started.session.id, text: '我做产品经理', clientMessageId: h.nextId() });
  assert.equal(r4.nextQuestion.sensitive, true);
  assert.doesNotMatch(r4.reply, /只用于双向匹配|补充说明/);
  assert.equal(r4.state, S.S1_SELF);
});

test('拒答：标 skipped，不追问该字段，也不算 answered', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  await h.chat(started.session.id, ['我叫阿岚', '我是女生']);
  const before = await h.engine.getConfirmGate({ userId: USER, sessionId: started.session.id });

  const r = await h.send(started.session.id, '这个不想说');

  assert.equal(r.extracted.city.status, 'skipped');
  assert.equal(r.extracted.city.confidence, 0);
  assert.equal(r.nextQuestion.fieldKey === 'city', false, '跳过后不再追问同一个字段');
  assert.equal(r.canConfirm, false);

  const after = await h.engine.getConfirmGate({ userId: USER, sessionId: started.session.id });
  assert.equal(after.answered, before.answered);
  assert.equal(after.answered < 9, true);
  assert.equal(after.missingFields.includes('city'), true);
});
