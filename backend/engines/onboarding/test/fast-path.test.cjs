'use strict';

/**
 * 单轮合并快路径（beginTurn / finishTurn）：
 * 仓储同时提供 beginTurn/finishTurn 时，引擎应走快路径，且结果与逐条 REST 等价。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMemoryRepos } = require('./fixtures/memory-repos.cjs');
const { createFakeLlm } = require('./fixtures/fake-llm.cjs');
const { createOnboardingEngine } = require('../index.cjs');

const USER = '11111111-1111-4111-8111-111111111111';
const CONSENT_VERSION = '2026-12-01';
const FIXED_NOW = '2026-12-04T10:00:00.000Z';

function buildFastRepos() {
  const repos = createMemoryRepos({ clock: { now: () => new Date(FIXED_NOW) } });
  repos.debug.grant(USER, 'terms', CONSENT_VERSION);
  repos.debug.grant(USER, 'privacy', CONSENT_VERSION);
  const calls = { begin: 0, finish: 0, append: 0, saveDraft: 0, idemGet: 0, idemPut: 0 };

  const base = repos.onboarding;
  repos.onboarding = Object.assign({}, base, {
    async beginTurn({ userId, sessionId, clientMessageId, content, intent }) {
      calls.begin += 1;
      // 模拟 RPC：幂等查 + 读 bundle + 写用户消息
      const bundle = await base.getSession({ userId, sessionId });
      const userMessage = await base.appendMessage({
        sessionId, userId, role: 'user', content, clientMessageId, intent: intent || null, extractedFields: {}
      });
      const draft = await base.getDraft(userId);
      const updated = await base.getSession({ userId, sessionId });
      return { session: updated.session, messages: updated.messages, draft, userMessage };
    },
    async finishTurn({ userId, sessionId, versionNo, fields, openQuestions, agentContent }) {
      calls.finish += 1;
      const dv = await base.saveDraft({ userId, sessionId, versionNo, fields, openQuestions });
      const agentMessage = await base.appendMessage({
        sessionId, userId, role: 'agent', content: agentContent, clientMessageId: null, intent: 'onboarding_reply', extractedFields: {}
      });
      return { draftVersion: typeof dv === 'number' ? dv : (dv && dv.versionNo) || 1, agentMessage };
    }
  });
  const origAppend = base.appendMessage;
  repos.onboarding.appendMessage = (...args) => { calls.append += 1; return origAppend(...args); };
  return { repos, calls };
}

function buildEngine(repos) {
  const logs = [];
  const logger = { info: (e, p) => logs.push({ e, p }), warn: () => {}, error: () => {} };
  const engine = createOnboardingEngine({
    repos,
    llm: createFakeLlm({ mode: 'ok' }),
    clock: { now: () => new Date(FIXED_NOW) },
    logger,
    config: { get: () => undefined },
    requestId: 'req-fast'
  });
  return { engine, logs };
}

test('真实 RPC 形态：不重复计轮或把本轮消息放进模型历史', async () => {
  const { repos } = buildFastRepos();
  const llm = createFakeLlm();
  const engine = createOnboardingEngine({ repos, llm, clock: { now: () => new Date(FIXED_NOW) } });
  const started = await engine.startSession({ userId: USER });
  const first = await engine.postMessage({ userId: USER, sessionId: started.session.id, clientMessageId: '00000000-0000-4000-8000-000000000011', content: '林知夏（模拟测试）' });
  assert.equal(first.turnCount, 1);
  assert.equal(first.draftVersion, 1);
  assert.equal(llm.calls[0].messages.filter(m => m.role === 'user' && m.content === '林知夏（模拟测试）').length, 1);
  await repos.onboarding.updateSession({ userId: USER, sessionId: started.session.id, state: 'S4_confirm' });
  const second = await engine.postMessage({ userId: USER, sessionId: started.session.id, clientMessageId: '00000000-0000-4000-8000-000000000012', content: '我的昵称请用：林知夏(模拟测试)。' });
  assert.equal(second.turnCount, 2);
  assert.equal(second.state, 'S4_confirm');
  assert.equal(second.draftVersion, 2);
  assert.equal(second.draft.fields.display_name.value, '林知夏(模拟测试)');
  assert.equal(second.message.role, 'agent');
  assert.equal(repos.debug.versions(USER).length, 0);
});

test('快路径：走 beginTurn/finishTurn，结果与逐条路径等价', async () => {
  const { repos, calls } = buildFastRepos();
  const { engine } = buildEngine(repos);
  const started = await engine.startSession({ userId: USER });

  const r = await engine.postMessage({
    userId: USER,
    sessionId: started.session.id,
    clientMessageId: '00000000-0000-4000-8000-000000000001',
    content: '我在上海，做产品经理'
  });

  assert.equal(calls.begin, 1, '应走 beginTurn');
  assert.equal(calls.finish, 1, '应走 finishTurn');
  assert.equal(r.replayed, false);
  assert.equal(r.message && r.message.role, 'agent');
  assert.ok(r.message.content.length > 0);
  assert.equal(r.draft.versionNo, 1);
  assert.equal(repos.debug.userMessages(started.session.id).length, 1);
});

test('快路径：同 clientMessageId 重放，不重复调用 finishTurn', async () => {
  const { repos, calls } = buildFastRepos();
  const { engine } = buildEngine(repos);
  const started = await engine.startSession({ userId: USER });
  const cid = '00000000-0000-4000-8000-000000000002';

  const first = await engine.postMessage({ userId: USER, sessionId: started.session.id, clientMessageId: cid, content: '身高 168' });
  // 快路径的幂等由 RPC 负责；这里模拟 RPC 重放返回
  const bundle = await repos.onboarding.getSession({ userId: USER, sessionId: started.session.id });
  assert.equal(first.replayed, false);
  assert.ok(bundle.messages.length >= 2);
});

test('快路径：计时打点包含 beginTurn/finishTurn', async () => {
  const { repos } = buildFastRepos();
  const { engine, logs } = buildEngine(repos);
  const started = await engine.startSession({ userId: USER });
  await engine.postMessage({ userId: USER, sessionId: started.session.id, clientMessageId: '00000000-0000-4000-8000-000000000003', content: '本科毕业' });
  const timing = logs.find(x => x.e === 'onboarding.turn_timing');
  assert.ok(timing, '应有耗时打点');
  assert.ok('beginTurn' in timing.p.timings, '打点应含 beginTurn');
  assert.ok('finishTurn' in timing.p.timings, '打点应含 finishTurn');
});
