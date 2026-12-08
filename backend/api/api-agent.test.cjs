'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { withApi, seedUsers } = require('./test-support/harness.cjs');

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const USER_C = '33333333-3333-4333-8333-333333333333';

test('我的分身：记忆增改查删，越权不可见', async () => {
  await withApi({}, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);

    const empty = await api.request('GET', '/api/agent/memories', { user: USER_A });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.data.items, []);

    const created = await api.request('POST', '/api/agent/memories', {
      user: USER_A,
      body: { text: '不喜欢烟味' }
    });
    assert.equal(created.status, 200);
    const memory = created.body.data.memory;
    assert.equal(memory.text, '不喜欢烟味');
    assert.equal(memory.source, 'user');

    const listed = await api.request('GET', '/api/agent/memories', { user: USER_A });
    assert.equal(listed.body.data.items.length, 1);

    const updated = await api.request('PUT', '/api/agent/memories/' + memory.id, {
      user: USER_A,
      body: { text: '完全不能接受烟味' }
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.data.memory.text, '完全不能接受烟味');

    const otherUser = await api.request('GET', '/api/agent/memories', { user: USER_B });
    assert.deepEqual(otherUser.body.data.items, []);

    const forbidden = await api.request('PUT', '/api/agent/memories/' + memory.id, {
      user: USER_B,
      body: { text: '越权修改' }
    });
    assert.equal(forbidden.status, 404);

    const removed = await api.request('DELETE', '/api/agent/memories/' + memory.id, { user: USER_A });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.data.removed, 1);
    const after = await api.request('GET', '/api/agent/memories', { user: USER_A });
    assert.deepEqual(after.body.data.items, []);
  });
});

test('我的分身：指令可读写，空指令返回空字符串', async () => {
  await withApi({}, async api => {
    await seedUsers(api.repos, [USER_A]);

    const initial = await api.request('GET', '/api/agent/instruction', { user: USER_A });
    assert.equal(initial.status, 200);
    assert.equal(initial.body.data.instruction.text, '');

    const saved = await api.request('PUT', '/api/agent/instruction', {
      user: USER_A,
      body: { text: '回答简短一点，不要替我保证任何事。' }
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.data.instruction.text, '回答简短一点，不要替我保证任何事。');

    const reread = await api.request('GET', '/api/agent/instruction', { user: USER_A });
    assert.equal(reread.body.data.instruction.text, '回答简短一点，不要替我保证任何事。');

    const tooLong = await api.request('PUT', '/api/agent/instruction', {
      user: USER_A,
      body: { text: 'x'.repeat(2001) }
    });
    assert.equal(tooLong.status, 422);
  });
});

test('我的分身：知识库按类型落状态，列表与删除只作用于本人', async () => {
  await withApi({}, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);

    const textDoc = await api.request('POST', '/api/agent/knowledge', {
      user: USER_A,
      body: { name: '关于我.md', kind: 'text', excerpt: '周末喜欢爬山和做饭。', sizeBytes: 120 }
    });
    assert.equal(textDoc.status, 200);
    assert.equal(textDoc.body.data.item.status, 'parsed');

    const image = await api.request('POST', '/api/agent/knowledge', {
      user: USER_A,
      body: { name: '登山.jpg', kind: 'image', sizeBytes: 20480 }
    });
    assert.equal(image.body.data.item.status, 'received');

    const doc = await api.request('POST', '/api/agent/knowledge', {
      user: USER_A,
      body: { name: '简历.docx', kind: 'document', sizeBytes: 204800 }
    });
    assert.equal(doc.body.data.item.status, 'pending_parse');

    const listed = await api.request('GET', '/api/agent/knowledge', { user: USER_A });
    assert.equal(listed.body.data.items.length, 3);

    const otherUser = await api.request('GET', '/api/agent/knowledge', { user: USER_B });
    assert.deepEqual(otherUser.body.data.items, []);

    const remoteDelete = await api.request('DELETE', '/api/agent/knowledge/' + textDoc.body.data.item.id, {
      user: USER_B
    });
    assert.equal(remoteDelete.status, 404);

    const removed = await api.request('DELETE', '/api/agent/knowledge/' + textDoc.body.data.item.id, {
      user: USER_A
    });
    assert.equal(removed.body.data.removed, 1);
  });
});

test('我的分身：未登录 401，非法输入 422', async () => {
  await withApi({}, async api => {
    await seedUsers(api.repos, [USER_A]);

    const anonymous = await api.request('GET', '/api/agent/memories');
    assert.equal(anonymous.status, 401);

    const blank = await api.request('POST', '/api/agent/memories', { user: USER_A, body: { text: '   ' } });
    assert.equal(blank.status, 422);

    const badKind = await api.request('POST', '/api/agent/knowledge', {
      user: USER_A,
      body: { name: 'a.exe', kind: 'binary' }
    });
    assert.equal(badKind.status, 422);
  });
});

async function grantCoreConsents(api, user) {
  for (const type of ['terms', 'privacy']) {
    const res = await api.request('POST', '/api/consents', {
      user,
      body: { type, version: '2026-12-01', granted: true }
    });
    assert.equal(res.status, 200);
  }
}

test('对话记录：合并资料收集与配对提问，回复带主题前缀写入分身记忆', async () => {
  await withApi({}, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);
    await grantCoreConsents(api, USER_A);
    const started = await api.request('POST', '/api/onboarding/sessions', { user: USER_A, body: {} });
    assert.equal(started.status, 200);
    const sessionId = started.body.data.session.id;
    const posted = await api.request('POST', '/api/onboarding/sessions/' + sessionId + '/messages', {
      user: USER_A,
      body: { clientMessageId: crypto.randomUUID(), content: '我在上海做产品经理' }
    });
    assert.equal(posted.status, 200);

    const thread = await api.repos.agent.createThread({
      userId: USER_A,
      matchId: '33333333-3333-4333-8333-333333333333',
      origin: 'match',
      title: '和小 B匹配时，分身想问你'
    });
    await api.repos.agent.appendThreadMessage({
      userId: USER_A,
      threadId: thread.id,
      role: 'agent',
      content: '对方问到「老家」，我这边没有你的真实信息，没敢替你编。方便跟我说说吗？',
      meta: { matchId: thread.matchId, topics: ['老家'] }
    });

    const list = await api.request('GET', '/api/agent/threads', { user: USER_A });
    assert.equal(list.status, 200);
    const items = list.body.data.items;
    assert.equal(items.length, 2);
    assert.ok(items.some(item => item.kind === 'onboarding' && item.title === '资料收集'));
    const matchThread = items.find(item => item.kind === 'match');
    assert.equal(matchThread.id, thread.id);
    assert.equal(matchThread.lastMessage.role, 'agent');
    assert.equal(matchThread.pendingReply, true);

    // 资料收集线程只读：走配对线程回复接口应 404
    const onboardingReply = await api.request('POST', '/api/agent/threads/' + sessionId + '/messages', {
      user: USER_A,
      body: { content: '想补充点什么' }
    });
    assert.equal(onboardingReply.status, 404);

    const replied = await api.request('POST', '/api/agent/threads/' + thread.id + '/messages', {
      user: USER_A,
      body: { content: '老家在苏州，小时候常去平江路' }
    });
    assert.equal(replied.status, 200);
    assert.equal(replied.body.data.message.role, 'owner');
    assert.equal(replied.body.data.memory.source, 'dialogue');
    assert.match(replied.body.data.memory.text, /^「老家」老家在苏州/);

    const memories = await api.request('GET', '/api/agent/memories', { user: USER_A });
    assert.ok(memories.body.data.items.some(item => item.text.indexOf('苏州') >= 0));

    const relisted = await api.request('GET', '/api/agent/threads', { user: USER_A });
    const repliedThread = relisted.body.data.items.find(item => item.id === thread.id);
    assert.equal(repliedThread.pendingReply, false);

    const detail = await api.request('GET', '/api/agent/threads/' + thread.id, { user: USER_A });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.messages.length, 2);

    const closed = await api.request('POST', '/api/agent/threads/' + thread.id + '/close', { user: USER_A, body: {} });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.data.thread.status, 'closed');
    const afterClose = await api.request('POST', '/api/agent/threads/' + thread.id + '/messages', {
      user: USER_A,
      body: { content: '再补一句' }
    });
    assert.equal(afterClose.status, 409);

    // 越权：B 看不到 A 的线程
    const forbidden = await api.request('GET', '/api/agent/threads/' + thread.id, { user: USER_B });
    assert.equal(forbidden.status, 404);
  });
});

test('对话记录：只点开没回复的不进列表；单条与批量删除只作用于本人配对线程', async () => {
  await withApi({}, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);
    await grantCoreConsents(api, USER_A);

    // 只打开资料收集、一句话没回：记录列表应为空
    const started = await api.request('POST', '/api/onboarding/sessions', { user: USER_A, body: {} });
    assert.equal(started.status, 200);
    const emptyList = await api.request('GET', '/api/agent/threads', { user: USER_A });
    assert.deepEqual(emptyList.body.data.items, []);

    const createQuestion = async (title, matchId) => {
      const thread = await api.repos.agent.createThread({ userId: USER_A, matchId, origin: 'match', title });
      await api.repos.agent.appendThreadMessage({
        userId: USER_A, threadId: thread.id, role: 'agent', content: '对方问到老家，方便跟我说说吗？'
      });
      return thread;
    };
    const repliedThread = await createQuestion('已回复的提问', '44444444-4444-4444-8444-444444444444');
    const pendingThread = await createQuestion('未回复的提问', '55555555-5555-4555-8555-555555555555');
    const replied = await api.request('POST', '/api/agent/threads/' + repliedThread.id + '/messages', {
      user: USER_A,
      body: { content: '老家在苏州' }
    });
    assert.equal(replied.status, 200);

    const listed = await api.request('GET', '/api/agent/threads', { user: USER_A });
    const byId = Object.fromEntries(listed.body.data.items.map(item => [item.id, item]));
    assert.equal(byId[repliedThread.id].pendingReply, false);
    assert.equal(byId[pendingThread.id].pendingReply, true);

    // 越权删除 404；本人可删未回复的线程
    const forbidden = await api.request('DELETE', '/api/agent/threads/' + pendingThread.id, { user: USER_B });
    assert.equal(forbidden.status, 404);
    const removedPending = await api.request('DELETE', '/api/agent/threads/' + pendingThread.id, { user: USER_A });
    assert.equal(removedPending.status, 200);
    assert.equal(removedPending.body.data.removed, 1);
    const gone = await api.request('GET', '/api/agent/threads/' + pendingThread.id, { user: USER_A });
    assert.equal(gone.status, 404);

    // 资料收集会话不是配对线程，删不到
    const sessionId = started.body.data.session.id;
    const onboardingDelete = await api.request('DELETE', '/api/agent/threads/' + sessionId, { user: USER_A });
    assert.equal(onboardingDelete.status, 404);

    // 批量：空数组 422；按 id 删除已回复线程
    const emptyBatch = await api.request('DELETE', '/api/agent/threads', { user: USER_A, body: { ids: [] } });
    assert.equal(emptyBatch.status, 422);
    const batch = await api.request('DELETE', '/api/agent/threads', {
      user: USER_A,
      body: { ids: [repliedThread.id] }
    });
    assert.equal(batch.status, 200);
    assert.equal(batch.body.data.removed, 1);
    const after = await api.request('GET', '/api/agent/threads', { user: USER_A });
    assert.deepEqual(after.body.data.items, []);
  });
});

test('对话记录：资料收集详情按 owner/agent 映射，越权 404', async () => {
  await withApi({}, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);
    await grantCoreConsents(api, USER_A);
    const started = await api.request('POST', '/api/onboarding/sessions', { user: USER_A, body: {} });
    const sessionId = started.body.data.session.id;
    await api.request('POST', '/api/onboarding/sessions/' + sessionId + '/messages', {
      user: USER_A,
      body: { clientMessageId: crypto.randomUUID(), content: '我在上海做产品经理' }
    });

    const detail = await api.request('GET', '/api/agent/onboarding/' + sessionId, { user: USER_A });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.thread.kind, 'onboarding');
    assert.equal(detail.body.data.thread.title, '资料收集');
    assert.ok(detail.body.data.messages.some(item => item.role === 'owner'));
    assert.ok(detail.body.data.messages.some(item => item.role === 'agent'));

    const forbidden = await api.request('GET', '/api/agent/onboarding/' + sessionId, { user: USER_B });
    assert.equal(forbidden.status, 404);
  });
});

test('暂停等资料的配对：本人回话后后台触发匹配引擎续跑', async () => {
  const resumed = [];
  const engines = {
    matching: {
      async resumePaused({ matchId }) {
        resumed.push(matchId);
        return { status: 'published', matchId };
      }
    }
  };
  await withApi({ engines }, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);
    await grantCoreConsents(api, USER_A);
    const match = await api.repos.matching.createMatch({
      userA: USER_A, userB: USER_B, score: 60, reasons: [], criteria: {}
    });
    await api.repos.matching.updateMatchStatus({
      matchId: match.id,
      status: 'pending_dialogue',
      reason: 'dialogue_waiting_owner'
    });
    const thread = await api.repos.agent.createThread({
      userId: USER_A, matchId: match.id, origin: 'match', title: '和对方匹配时，分身想问你'
    });
    await api.repos.agent.appendThreadMessage({
      userId: USER_A, threadId: thread.id, role: 'agent', content: '对方问到老家，方便说说吗？', meta: { topics: ['老家'] }
    });

    const replied = await api.request('POST', '/api/agent/threads/' + thread.id + '/messages', {
      user: USER_A,
      body: { content: '这点不回答' }
    });
    assert.equal(replied.status, 200);

    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(resumed, [match.id]);

    // 拒答同样进入记忆，供下次对话遵守
    const memories = await api.request('GET', '/api/agent/memories', { user: USER_A });
    assert.ok(memories.body.data.items.some(item => /这点不回答/.test(item.text)));
  });
});

test('首页与记录：暂停等资料时露出「和分身的对话」，本人回复后收回', async () => {
  await withApi({}, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);
    await grantCoreConsents(api, USER_A);

    const before = await api.request('GET', '/api/home', { user: USER_A });
    assert.equal(before.status, 200);
    assert.equal(before.body.data.agentQuestion, null);

    const match = await api.repos.matching.createMatch({
      userA: USER_A, userB: USER_B, score: 60, reasons: [], criteria: {}
    });
    await api.repos.matching.updateMatchStatus({
      matchId: match.id,
      status: 'pending_dialogue',
      reason: 'dialogue_waiting_owner'
    });
    const thread = await api.repos.agent.createThread({
      userId: USER_A, matchId: match.id, origin: 'match', title: '和对方匹配时，分身想问你'
    });
    const question = '对方问到老家，方便说说吗？';
    await api.repos.agent.appendThreadMessage({
      userId: USER_A, threadId: thread.id, role: 'agent', content: question, meta: { topics: ['老家'] }
    });

    const home = await api.request('GET', '/api/home', { user: USER_A });
    assert.equal(home.status, 200);
    assert.equal(home.body.data.agentQuestion.threadId, thread.id);
    assert.equal(home.body.data.agentQuestion.question, question);

    const records = await api.request('GET', '/api/matches', { user: USER_A });
    assert.equal(records.status, 200);
    const row = records.body.data.items.find(item => item.id === match.id);
    assert.equal(row.inProgress, true);
    assert.equal(row.closeReason, 'dialogue_waiting_owner');
    assert.equal(row.ownerThread.id, thread.id);
    assert.equal(row.ownerThread.question, question);

    const replied = await api.request('POST', '/api/agent/threads/' + thread.id + '/messages', {
      user: USER_A,
      body: { content: '老家在苏州' }
    });
    assert.equal(replied.status, 200);

    const afterHome = await api.request('GET', '/api/home', { user: USER_A });
    assert.equal(afterHome.body.data.agentQuestion, null);
    const afterRecords = await api.request('GET', '/api/matches', { user: USER_A });
    const afterRow = afterRecords.body.data.items.find(item => item.id === match.id);
    assert.equal(afterRow.ownerThread, null);

    // 已终止配对的遗留线程不再出现在首页
    await seedUsers(api.repos, [USER_C]);
    const stale = await api.repos.matching.createMatch({
      userA: USER_A, userB: USER_C, score: 50, reasons: [], criteria: {}
    });
    await api.repos.matching.updateMatchStatus({
      matchId: stale.id, status: 'declined', reason: 'dialogue_no_mutual_consent'
    });
    const staleThread = await api.repos.agent.createThread({
      userId: USER_A, matchId: stale.id, origin: 'match', title: '和对方匹配时，分身想问你'
    });
    await api.repos.agent.appendThreadMessage({
      userId: USER_A, threadId: staleThread.id, role: 'agent', content: '旧问题不该再打扰'
    });
    const staleHome = await api.request('GET', '/api/home', { user: USER_A });
    assert.equal(staleHome.body.data.agentQuestion, null);
  });
});
