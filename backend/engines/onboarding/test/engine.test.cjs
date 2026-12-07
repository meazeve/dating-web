'use strict';

/**
 * 引擎主流程单测（契约 §4.1 / §11.2）
 * 开始/恢复、单活跃会话、逐条消息、15 轮硬上限、断点续聊、幂等、终态拒绝。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const constants = require('../../../core/constants.cjs');
const { createHarness, GOOD_CONVERSATION, USER, OTHER_USER, CONSENT_VERSION } = require('./fixtures/harness.cjs');

const S = constants.ONBOARDING_STATES;

test('开始会话：S0 + 一条不含模板注释的破冰消息 + 空进度', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });

  assert.equal(started.reused, false);
  assert.equal(started.session.state, S.S0_OPENING);
  assert.equal(started.session.turnCount, 0);
  assert.equal(started.session.progress.answered, 0);
  assert.equal(started.session.progress.minAnswered, constants.LIMITS.ONBOARDING_MIN_ANSWERED);
  assert.equal(started.session.progress.total, 12);
  assert.equal(started.messages.length, 1);
  assert.equal(started.messages[0].role, 'agent');
  assert.equal(/<!--/.test(started.messages[0].content), false, '模板版本注释不得出现在用户可见话术里');
  assert.match(started.messages[0].content, /称呼/);
  assert.equal(started.promptVersion, 'onboarding-prompts-2.1.2');
});

test('单活跃会话：再次开始直接恢复同一个会话（断点续聊）', async () => {
  const h = createHarness();
  const first = await h.engine.startSession({ userId: USER });
  await h.send(first.session.id, '我叫阿岚');

  const second = await h.engine.startSession({ userId: USER });
  assert.equal(second.reused, true);
  assert.equal(second.session.id, first.session.id, '不能新建第二个活跃会话');
  assert.equal(second.session.turnCount, 1);
  assert.equal(second.messages.length, 3, '破冰 + 用户消息 + 助手回复都要能读回');

  // 换一个引擎实例（模拟断点重连）也要能恢复同一会话与草稿
  const resumed = await h.engine.getSession({ userId: USER, sessionId: first.session.id });
  assert.equal(resumed.session.state, S.S0_OPENING);
  assert.equal(resumed.fields.display_name.value, '阿岚');
});

test('forceNew 会把旧会话放弃掉，而不是并存两个活跃会话', async () => {
  const h = createHarness();
  const first = await h.engine.startSession({ userId: USER });
  const second = await h.engine.startSession({ userId: USER, forceNew: true });

  assert.notEqual(second.session.id, first.session.id);
  assert.equal(h.repos.debug.session(first.session.id).state, S.ABANDONED);
  assert.equal(h.repos.debug.session(second.session.id).state, S.S0_OPENING);
});

test('完整对话在 15 轮内收敛到 S4，且 answered 达标', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  const results = await h.chat(started.session.id, GOOD_CONVERSATION);
  const last = results[results.length - 1];

  assert.equal(GOOD_CONVERSATION.length <= 15, true);
  assert.equal(last.session.state, S.S4_CONFIRM, '应当进入确认页');
  assert.equal(last.session.canConfirm, true);
  assert.equal(last.session.canAcceptMessage, true, 'S4 可补资料，完成仍须显式 confirm');
  assert.equal(last.session.progress.answered >= 9, true);
  assert.equal(last.session.turnCount <= 15, true, '在 15 轮硬上限内自然收敛');
});

test('超出 15 轮时强制收敛：forced=true + 留下缺口而不是无限追问', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  const fillers = Array.from({ length: 15 }, (_, i) => `嗯${i % 3 === 0 ? '嗯' : ''}`);

  let last;
  for (const text of fillers) last = await h.send(started.session.id, text);

  assert.equal(last.session.turnCount, 15);
  assert.equal(last.session.state, S.S4_CONFIRM);
  assert.equal(last.forced, true);
  assert.equal(last.transition.reason, 'max_turns');

  const view = await h.engine.getSession({ userId: USER, sessionId: started.session.id });
  assert.equal(view.session.state, S.S4_CONFIRM);
  assert.equal(view.confirmGate.canConfirm, false, '凑轮次不能替用户编资料');
  assert.equal(view.confirmGate.admissionReason, 'all_unknown', '一句有效信息都没有时按 p2 SQL 报 all_unknown');
  assert.equal(view.admission.eligible, false);
  assert.equal(view.summary.includes('待补充'), true);
});

test('15 轮上限可配置（演示环境不改共享常量）', async () => {
  const h = createHarness({ engineConfig: { onboarding: { max_turns: { max: 3 } } } });
  const started = await h.engine.startSession({ userId: USER });
  const r = await h.chat(started.session.id, ['嗯', '嗯嗯', '嗯嗯嗯']);

  assert.equal(r[0].session.maxTurns, 3);
  assert.equal(r[2].session.state, S.S4_CONFIRM);
  assert.equal(r[2].forced, true);
});

test('重复 clientMessageId：重放上次结果，不重复写用户消息', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  const id = h.nextId();

  const first = await h.send(started.session.id, '我叫阿岚', { clientMessageId: id });
  const again = await h.send(started.session.id, '我叫阿岚', { clientMessageId: id });

  assert.equal(first.replayed, false);
  assert.equal(again.replayed, true);
  assert.deepEqual(again.extracted, first.extracted);
  assert.equal(again.session.turnCount, 1, '幂等重放不能推进轮次');
  assert.equal(h.repos.debug.userMessages(started.session.id).length, 1);
});

test('同一 clientMessageId 换内容：409 IDEMPOTENCY_CONFLICT（请求指纹不同）', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  const id = h.nextId();

  await h.send(started.session.id, '我叫阿岚', { clientMessageId: id });
  await assert.rejects(
    () => h.send(started.session.id, '我叫阿岚，住杭州', { clientMessageId: id }),
    err => err.code === 'IDEMPOTENCY_CONFLICT' && err.http === 409
  );

  /* 落库的幂等行必须是 64 位 hex 指纹 + int 状态（mvp_idempotency.status 是 int） */
  const row = h.repos.debug.state.idempotency.get(`onboarding_message:${id}:${USER}`);
  assert.ok(row, '幂等行必须真的写进仓储');
  assert.match(row.requestHash, /^[0-9a-f]{64}$/);
  assert.equal(row.status, 1);
  assert.equal(h.repos.debug.userMessages(started.session.id).length, 1, '冲突不能写入第二条用户消息');
});

test('确认页允许补资料，终态拒绝新消息', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  await h.chat(started.session.id, GOOD_CONVERSATION);

  const supplemented = await h.send(started.session.id, '我的昵称请用：阿岚');
  assert.equal(supplemented.state, S.S4_CONFIRM);
  assert.equal(h.repos.debug.versions(USER).length, 0);

  const confirmed = await h.engine.confirm({
    userId: USER,
    sessionId: started.session.id,
    confirmIdempotencyKey: '00000000-0000-4000-8000-000000000901',
    consents: { terms: true, privacy: true }
  });
  assert.equal(confirmed.admitted, true);

  await assert.rejects(
    () => h.send(started.session.id, '还能聊吗'),
    err => err.code === 'STATE_INVALID'
  );
});

test('越权与参数校验', async () => {
  const h = createHarness({ grants: [] });
  const started = await h.engine.startSession({ userId: USER });

  await assert.rejects(
    () => h.engine.postMessage({ userId: OTHER_USER, sessionId: started.session.id, clientMessageId: h.nextId(), content: '你好' }),
    err => err.code === 'FORBIDDEN'
  );

  await assert.rejects(
    () => h.engine.postMessage({ userId: USER, sessionId: started.session.id, clientMessageId: 'not-a-uuid', content: '你好' }),
    err => err.code === 'VALIDATION_ERROR' && err.details.field === 'clientMessageId'
  );

  await assert.rejects(
    () => h.engine.postMessage({ userId: USER, sessionId: started.session.id, clientMessageId: h.nextId(), content: '   ' }),
    err => err.code === 'VALIDATION_ERROR'
  );

  await assert.rejects(
    () => h.engine.postMessage({ userId: USER, sessionId: started.session.id, clientMessageId: h.nextId(), content: 'x'.repeat(constants.LIMITS.MESSAGE_MAX_CHARS + 1) }),
    err => err.code === 'VALIDATION_ERROR'
  );
});

test('敏感字段单独记账：gender/birth_date/gender_preference 带 sensitivity，不混进普通字段视图', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  const r = await h.send(started.session.id, '我是女生');

  assert.equal(r.extracted.gender.sensitivity, 'high');
  assert.equal(r.sensitiveFields.some(item => item.field === 'gender'), true);
  const row = r.sensitiveFields.find(item => item.field === 'gender');
  assert.equal(row.sensitivity, 'high');
  assert.equal(row.value === undefined, true, '列表视图不回传敏感原值');

  const view = await h.engine.getSession({ userId: USER, sessionId: started.session.id });
  assert.equal(view.sensitiveFields.every(item => item.value === undefined), true);
  assert.equal(view.fields.gender.value, 'female', '本人视图可以看原值');
});

test('进度视图来自草稿而不是内存计数（重启引擎不丢）', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });
  await h.chat(started.session.id, ['我叫阿岚', '我是女生', '我在上海']);

  const { createOnboardingEngine } = require('../index.cjs');
  const restarted = createOnboardingEngine({
    repos: h.repos,
    llm: h.llm,
    clock: h.clock,
    logger: { info() {}, warn() {}, error() {} }
  });

  const resumed = await restarted.startSession({ userId: USER });
  assert.equal(resumed.reused, true);
  assert.equal(resumed.session.progress.answered, 3);
  assert.equal(resumed.session.state, S.S1_SELF, '姓名+性别在上一轮已齐，T2 立即推进；重启后仍要读到 S1');
});

test('同意版本号透传：授权按 terms 版本判定', async () => {
  const h = createHarness({ grants: ['privacy'] });
  h.repos.debug.grant(USER, 'terms', CONSENT_VERSION);
  const started = await h.engine.startSession({ userId: USER });
  assert.equal(started.session.id.length > 0, true);

  h.repos.debug.revoke(USER, 'terms');
  const view = await h.engine.getSession({ userId: USER, sessionId: started.session.id });
  assert.equal(view.confirmGate.consents.terms, false);
  // 与 p2 SQL 的优先级一致：未同意条款先于字段原因报出，字段原因同时保留在 reasons 里
  assert.equal(view.confirmGate.admissionReason, 'term_not_accepted');
  assert.equal(view.confirmGate.reasons.some(item => item.code === 'all_unknown'), true);
});
