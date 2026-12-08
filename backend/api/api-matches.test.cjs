'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  withApi,
  grantConsents,
  completeOnboarding,
  seedUsers,
  seedProfile,
  seedMatch
} = require('./test-support/harness.cjs');

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const USER_C = '33333333-3333-4333-8333-333333333333';
const FIXED_NOW = '2026-12-04T10:00:00.000Z';
const fixedClock = () => new Date(FIXED_NOW);

function proposal(startIso, minutes, placeName) {
  const start = new Date(startIso);
  return {
    startAt: start.toISOString(),
    endAt: new Date(start.getTime() + (minutes || 60) * 60_000).toISOString(),
    placeName: placeName || '静安寺星巴克',
    placeArea: '静安区'
  };
}

function threeProposals() {
  return [
    proposal('2026-12-05T14:00:00.000Z'),
    proposal('2026-12-06T11:00:00.000Z', 120, '徐汇滨江美术馆'),
    proposal('2026-12-07T19:00:00.000Z', 90, '静安公园散步')
  ];
}

async function mutualMatch(api, userA, userB) {
  await seedUsers(api.repos, [userA, userB]);
  await seedProfile(api.repos, userB);
  const match = await seedMatch(api.repos, { userA, userB, status: 'awaiting_decision' });
  const first = await api.request('POST', '/api/matches/' + match.id + '/decision', {
    user: userA,
    body: { decision: 'accept' }
  });
  assert.equal(first.status, 200);
  const second = await api.request('POST', '/api/matches/' + match.id + '/decision', {
    user: userB,
    body: { decision: 'accept' }
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.data.mutual, true);
  return { matchId: match.id, dateId: second.body.data.dateId };
}

test('进行中匹配（pending_dialogue）：current 不露对方但显示进度，list 露状态不露身份，detail 404', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);
    await seedProfile(api.repos, USER_B);
    const hidden = await seedMatch(api.repos, { userA: USER_A, userB: USER_B });

    const current = await api.request('GET', '/api/matches/current', { user: USER_A });
    assert.equal(current.status, 200);
    assert.equal(current.body.data.match, null);
    assert.equal(current.body.data.matching.status, 'running');
    assert.equal(current.body.data.matching.finishedAt, null);

    const list = await api.request('GET', '/api/matches', { user: USER_A });
    assert.equal(list.status, 200);
    assert.equal(list.body.data.items.length, 1);
    const item = list.body.data.items[0];
    assert.equal(item.id, hidden.id);
    assert.equal(item.status, 'pending_dialogue');
    assert.equal(item.inProgress, true);
    assert.equal(item.peer, null);
    assert.equal(item.dialogue, null);
    assert.equal(item.publishedAt, null);

    const detail = await api.request('GET', '/api/matches/' + hidden.id, { user: USER_A });
    assert.equal(detail.status, 404);

    // 暂停等本人补充资料：同一进行中匹配，进度改成 waiting_owner
    await api.repos.matching.updateMatchStatus({
      matchId: hidden.id,
      status: 'pending_dialogue',
      reason: 'dialogue_waiting_owner'
    });
    const waiting = await api.request('GET', '/api/matches/current', { user: USER_A });
    assert.equal(waiting.body.data.matching.status, 'waiting_owner');
    assert.match(waiting.body.data.matching.message, /对话记录/);
    const waitingList = await api.request('GET', '/api/matches', { user: USER_A });
    assert.equal(waitingList.body.data.items[0].closeReason, 'dialogue_waiting_owner');

    await api.repos.matching.updateMatchStatus({ matchId: hidden.id, status: 'awaiting_decision' });
    const published = await api.request('GET', '/api/matches/current', { user: USER_A });
    assert.equal(published.body.data.match.id, hidden.id);
    assert.equal(published.body.data.match.peer.displayName, '阿岚');
    assert.ok(published.body.data.match.peer.ageBand);
  });
});

test('非参与者 404，且响应不泄露性别/生日等敏感字段', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A, USER_B, USER_C]);
    await seedProfile(api.repos, USER_B);
    const match = await seedMatch(api.repos, { userA: USER_A, userB: USER_B, status: 'awaiting_decision' });

    const detail = await api.request('GET', '/api/matches/' + match.id, { user: USER_A });
    assert.equal(detail.status, 200);
    assert.equal(detail.text.includes('gender'), false);
    assert.equal(detail.text.includes('birth'), false);
    assert.equal(detail.text.includes('1996-05-12'), false);
    assert.equal(detail.body.data.peer.revealed, false);
    assert.equal(detail.body.data.peer.occupation, undefined);

    const outsider = await api.request('GET', '/api/matches/' + match.id, { user: USER_C });
    assert.equal(outsider.status, 404);

    const outsiderDecide = await api.request('POST', '/api/matches/' + match.id + '/decision', {
      user: USER_C,
      body: { decision: 'accept' }
    });
    assert.equal(outsiderDecide.status, 404);
  });
});

test('表态状态机：单方接受→双方接受跳转 mutual_yes 并建约会；重放/改口/未发布', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);
    await seedProfile(api.repos, USER_B);
    const match = await seedMatch(api.repos, { userA: USER_A, userB: USER_B, status: 'awaiting_decision' });

    const first = await api.request('POST', '/api/matches/' + match.id + '/decision', {
      user: USER_A,
      body: { decision: 'accept', reason: '感兴趣' }
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.myDecision, 'accept');
    assert.equal(first.body.data.peerDecision, 'pending');
    assert.equal(first.body.data.mutual, false);
    assert.equal(first.body.data.dateId, null);

    const peerView = await api.request('GET', '/api/matches/' + match.id, { user: USER_B });
    assert.equal(peerView.body.data.me.decision, 'pending');
    assert.equal(peerView.body.data.peerDecision, undefined);

    const replay = await api.request('POST', '/api/matches/' + match.id + '/decision', {
      user: USER_A,
      body: { decision: 'accept' }
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.data.replayed, true);

    const changed = await api.request('POST', '/api/matches/' + match.id + '/decision', {
      user: USER_A,
      body: { decision: 'decline' }
    });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.error.code, 'DECISION_CLOSED');

    const second = await api.request('POST', '/api/matches/' + match.id + '/decision', {
      user: USER_B,
      body: { decision: 'accept' }
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.data.status, 'mutual_yes');
    assert.equal(second.body.data.mutual, true);
    assert.equal(second.body.data.next, 'date_proposals');
    assert.ok(second.body.data.dateId);

    const after = await api.request('GET', '/api/matches/' + match.id, { user: USER_B });
    assert.equal(after.body.data.peer.revealed, true);
    assert.equal(after.text.includes('gender_preference'), false);

    const notifications = await api.request('GET', '/api/notifications', { user: USER_A });
    assert.equal(notifications.body.data.unreadCount >= 1, true);

    const audits = await api.repos.audit.list();
    assert.equal(audits.filter(entry => entry.action === 'match.decision').length, 2);
  });
});

test('拒绝：任一方 decline 即整场结束，双方收到通知', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);
    await seedProfile(api.repos, USER_B);
    const match = await seedMatch(api.repos, { userA: USER_A, userB: USER_B, status: 'awaiting_decision' });

    const res = await api.request('POST', '/api/matches/' + match.id + '/decision', {
      user: USER_A,
      body: { decision: 'decline', reason: '节奏不合' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'declined');
    assert.equal(res.body.data.next, 'closed');

    const again = await api.request('POST', '/api/matches/' + match.id + '/decision', {
      user: USER_B,
      body: { decision: 'accept' }
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'DECISION_CLOSED');

    const closed = await api.request('GET', '/api/matches?status=closed', { user: USER_B });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.data.items.length, 1);
    assert.equal(closed.body.data.items[0].peerDecision, 'decline');
  });
});

test('未发布匹配不可表态（409 MATCH_NOT_ACTIVE）', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);
    await seedProfile(api.repos, USER_B);
    const match = await seedMatch(api.repos, { userA: USER_A, userB: USER_B });
    const res = await api.request('POST', '/api/matches/' + match.id + '/decision', {
      user: USER_A,
      body: { decision: 'accept' }
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'MATCH_NOT_ACTIVE');
  });
});

test('约会提案：数量/时长/提前量/地点校验，成功后二次提案 409', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await completeOnboarding(api, USER_A);
    const { matchId } = await mutualMatch(api, USER_A, USER_B);
    const path = '/api/matches/' + matchId + '/dates/proposals';

    let res = await api.request('POST', path, {
      user: USER_A,
      body: { proposals: threeProposals().slice(0, 2) }
    });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'DATE_INVALID');

    res = await api.request('POST', path, {
      user: USER_A,
      body: { proposals: [proposal('2026-12-05T14:00:00.000Z', 10)] }
    });
    assert.equal(res.status, 422);

    res = await api.request('POST', path, {
      user: USER_A,
      body: { proposals: [proposal('2026-12-04T11:00:00.000Z')] }
    });
    assert.equal(res.status, 422);

    res = await api.request('POST', path, {
      user: USER_A,
      body: { proposals: [{ startAt: '2026-12-05T14:00:00.000Z', endAt: '2026-12-05T15:00:00.000Z', placeArea: '静安区' }] }
    });
    assert.equal(res.status, 422);

    const ok = await api.request('POST', path, {
      user: USER_A,
      body: { proposals: threeProposals(), note: '都可以微调' }
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.date.status, 'proposed');
    assert.equal(ok.body.data.date.proposals.length, 3);
    assert.equal(ok.body.data.date.proposals[0].place.name, '静安寺星巴克');
    assert.equal(ok.body.data.date.proposerId, USER_A);

    res = await api.request('POST', path, {
      user: USER_A,
      body: { proposals: threeProposals() }
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'STATE_INVALID');

    await grantConsents(api, USER_B);
    res = await api.request('POST', path, {
      user: USER_B,
      body: { proposals: threeProposals() }
    });
    assert.equal(res.status, 409);
  });
});

test('提案需要 terms/privacy 有效授权（撤销后 403 CONSENT_REQUIRED）', async () => {
  await withApi({}, async api => {
    await completeOnboarding(api, USER_A);
    const { matchId } = await mutualMatch(api, USER_A, USER_B);
    await new Promise(resolve => setTimeout(resolve, 5));
    const revoke = await api.request('POST', '/api/consents', {
      user: USER_A,
      body: { type: 'terms', version: '2026-12-01', granted: false }
    });
    assert.equal(revoke.status, 200);

    const res = await api.request('POST', '/api/matches/' + matchId + '/dates/proposals', {
      user: USER_A,
      body: { proposals: threeProposals() }
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'CONSENT_REQUIRED');
    assert.ok(Array.isArray(res.body.error.details.missing));
  });
});

test('匹配运行：普通用户 403，ops 200 且透传 counts', async () => {
  await withApi({ clock: fixedClock }, async api => {
    let res = await api.request('POST', '/api/matching/run', { user: USER_A, body: {} });
    assert.equal(res.status, 403);

    res = await api.request('POST', '/api/matching/run', { user: USER_A, role: 'ops', body: { limit: 10 } });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'succeeded');
    assert.equal(res.body.data.counts.matchesPublished, 1);
    assert.equal(api.calls.matchingRun.length, 1);

    res = await api.request('POST', '/api/matching/run', {
      user: USER_A,
      role: 'admin',
      body: { scope: 'user' }
    });
    assert.equal(res.status, 422);

    res = await api.request('POST', '/api/matching/run', {
      user: USER_A,
      role: 'admin',
      body: { scope: 'user', userId: USER_B }
    });
    assert.equal(res.status, 200);
    assert.equal(api.calls.matchingRun[1].userId, USER_B);
  });
});

// ---------------- 活跃匹配池（本周 opt-in） ----------------

test('活跃匹配池：未完成 onboarding 的用户 opt-in 返回 409 ADMISSION_BLOCKED', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A]);

    const res = await api.request('POST', '/api/matches/opt-in', { user: USER_A, body: {} });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'ADMISSION_BLOCKED');

    const status = await api.request('GET', '/api/matches/opt-in', { user: USER_A });
    assert.equal(status.status, 200);
    assert.equal(status.body.data.optedIn, false);
    assert.equal(status.body.data.weekKey, '2026-11-30');
    assert.equal(status.body.data.eligibility.canMatch, false);
  });
});

test('活跃匹配池：准入用户 opt-in 幂等，GET 回读本周状态', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A]);
    await completeOnboarding(api, USER_A);

    const first = await api.request('POST', '/api/matches/opt-in', { user: USER_A, body: {} });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.weekKey, '2026-11-30');
    assert.equal(first.body.data.optedIn, true);
    assert.ok(first.body.data.optedInAt);

    const second = await api.request('POST', '/api/matches/opt-in', { user: USER_A, body: {} });
    assert.equal(second.status, 200);
    assert.equal(second.body.data.optedInAt, first.body.data.optedInAt, '同周重复 opt-in 必须幂等');

    const status = await api.request('GET', '/api/matches/opt-in', { user: USER_A });
    assert.equal(status.status, 200);
    assert.equal(status.body.data.optedIn, true);
    assert.equal(status.body.data.weekKey, '2026-11-30');
    assert.equal(status.body.data.eligibility.canMatch, true);
  });
});

// ---------------- 决策辅助（decisionSupport）API 暴露 ----------------

/** 造一个 DONE 对话会话（verdict 由调用方给），用于验证 decisionSupport 的可见性投影。 */
async function seedDoneDialogue(api, match, verdict) {
  const session = await api.repos.dialogue.createSession({ matchId: match.id, plan: null });
  await api.repos.dialogue.appendMessage({
    sessionId: session.id,
    round: 1,
    speaker: 'a_agent',
    content: '我最近经常加班，周末想在家休息。'
  });
  await api.repos.dialogue.appendMessage({
    sessionId: session.id,
    round: 2,
    speaker: 'b_agent',
    content: '我更看重家庭，希望两年内结婚。'
  });
  await api.repos.dialogue.finishSession({ matchId: match.id, status: 'done', rounds: 3, verdict });
  return session;
}

function decisionSupportVerdict() {
  return {
    score: 0.78,
    reasons: [{ kind: 'criterion', text: '作息相近' }],
    summary: '双方在生活节奏上高度一致。',
    agentConsent: { a: true, b: true, mutual: true },
    privateThinking: {
      a: [{ round: 1, text: '对方对家庭的期待需要再确认。' }],
      b: [{ round: 2, text: '对方工作强度较高，想再看看。' }]
    },
    criteria: [{ id: 'c_rhythm', result: 'pass' }],
    decisionSupport: {
      version: 1,
      disclaimer: '以下是 AI 依据分身对话的推测，不是事实，仅供你本人判断。',
      source: 'llm',
      generatedAt: FIXED_NOW,
      inferences: [
        {
          id: 'inf_1',
          subject: 'a',
          label: '职业投入度',
          hypothesis: '可能把工作放在较高优先级（推测）',
          evidence: [{ round: 1, speaker: 'a_agent', quote: '我最近经常加班' }],
          confidence: 'medium',
          sensitivity: 'normal',
          decisionUse: 'informational',
          notFact: true
        },
        {
          id: 'inf_2',
          subject: 'b',
          label: '家庭观念',
          hypothesis: '可能对生育节奏有较明确期待（推测）',
          evidence: [{ round: 2, speaker: 'b_agent', quote: '希望两年内结婚' }],
          confidence: 'high',
          sensitivity: 'high',
          decisionUse: 'human_review_only',
          notFact: true
        }
      ],
      tradeoffs: [
        {
          id: 'td_1',
          type: 'information_gap',
          severity: 'medium',
          summary: '还有多条关键信息没聊清楚，见面之前建议先把这些问明白。',
          criteriaIds: ['c_rhythm'],
          evidence: [],
          notFact: true
        }
      ]
    }
  };
}

test('决策辅助：A 只看到关于 B 的推断，B 只看到关于 A 的推断，权重提示都保留', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A, USER_B, USER_C]);
    await seedProfile(api.repos, USER_B);
    const match = await seedMatch(api.repos, { userA: USER_A, userB: USER_B, status: 'awaiting_decision' });
    await seedDoneDialogue(api, match, decisionSupportVerdict());

    const asA = await api.request('GET', '/api/matches/' + match.id, { user: USER_A });
    assert.equal(asA.status, 200);
    const dsA = asA.body.data.dialogue.decisionSupport;
    assert.ok(dsA, 'A 视角必须拿到 decisionSupport');
    assert.equal(dsA.viewerSide, 'a');
    assert.equal(dsA.version, 1);
    assert.equal(dsA.source, 'llm');
    assert.equal(dsA.generatedAt, FIXED_NOW);
    assert.ok(dsA.disclaimer && dsA.disclaimer.length > 0, 'disclaimer 非空');
    assert.equal(dsA.inferences.length, 1);
    assert.deepEqual(dsA.inferences.map(item => item.subject), ['b']);
    assert.equal(dsA.inferences[0].label, '家庭观念');
    assert.equal(dsA.inferences[0].decisionUse, 'human_review_only');
    assert.equal(dsA.inferences[0].notFact, true);
    assert.equal(dsA.tradeoffs.length, 1);
    assert.equal(dsA.tradeoffs[0].type, 'information_gap');
    // 不加分、不暴露内部权重
    assert.equal('score' in dsA, false);
    assert.equal(asA.text.includes('"weight"'), false);
    assert.equal(asA.text.includes('%'), false);

    const asB = await api.request('GET', '/api/matches/' + match.id, { user: USER_B });
    assert.equal(asB.status, 200);
    const dsB = asB.body.data.dialogue.decisionSupport;
    assert.ok(dsB, 'B 视角必须拿到 decisionSupport');
    assert.equal(dsB.viewerSide, 'b');
    assert.deepEqual(dsB.inferences.map(item => item.subject), ['a']);
    assert.equal(dsB.inferences[0].label, '职业投入度');
    assert.equal(dsB.inferences[0].subject, 'a');
    assert.equal(dsB.tradeoffs.length, 1);
    assert.ok(dsB.disclaimer);

    // 既有字段（match/me/peer）与改动前一致
    assert.equal(asA.body.data.match.status, 'awaiting_decision');
    assert.equal(asA.body.data.match.score, 0.78);
    assert.deepEqual(asA.body.data.match.reasons, ['作息相近', '都想在两年内结婚']);
    assert.equal(asA.body.data.me.userId, USER_A);
    assert.equal(asA.body.data.me.decision, 'pending');
    assert.equal(asA.body.data.peer.displayName, '阿岚');
    assert.equal(asA.body.data.dialogue.summary, '双方在生活节奏上高度一致。');
    assert.equal(asA.body.data.dialogue.rounds, 3);
    assert.equal(asA.body.data.dialogue.status, 'done');
    assert.equal(asA.body.data.dialogue.criteria.length, 1);
    assert.equal(asA.body.data.dialogue.messages.length, 2);
  });
});

test('对话可见性：过滤红娘消息，只下发本人思考与是否双向同意', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A, USER_B, USER_C]);
    await seedProfile(api.repos, USER_B);
    const match = await seedMatch(api.repos, { userA: USER_A, userB: USER_B, status: 'awaiting_decision' });
    const session = await seedDoneDialogue(api, match, decisionSupportVerdict());
    await api.repos.dialogue.appendMessage({
      sessionId: session.id,
      round: 2,
      speaker: 'moderator',
      content: '内部提示：换一个还没聊到的具体点。'
    });

    const asA = await api.request('GET', '/api/matches/' + match.id, { user: USER_A });
    assert.equal(asA.status, 200);
    const dialogueA = asA.body.data.dialogue;
    assert.ok(dialogueA.messages.every(item => item.speaker !== 'moderator'));
    assert.equal(asA.text.includes('内部提示'), false);
    assert.deepEqual(dialogueA.thinking, [{ round: 1, text: '对方对家庭的期待需要再确认。' }]);
    assert.deepEqual(dialogueA.agentConsent, { mutual: true, mine: true });
    assert.equal(asA.text.includes('对方工作强度较高'), false, '对方思考不可见');
    assert.equal(asA.text.includes('mutual_yes'), false);

    const asB = await api.request('GET', '/api/matches/' + match.id, { user: USER_B });
    assert.deepEqual(asB.body.data.dialogue.thinking, [{ round: 2, text: '对方工作强度较高，想再看看。' }]);
    assert.equal(asB.text.includes('对方对家庭的期待'), false);
  });
});

test('非双向同意：summary 不下发，agentConsent.mutual=false，本人思考仍可见', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A, USER_B, USER_C]);
    await seedProfile(api.repos, USER_B);
    const match = await seedMatch(api.repos, { userA: USER_A, userB: USER_B, status: 'pending_dialogue' });
    await seedDoneDialogue(api, match, {
      score: 0.4,
      reasons: [{ kind: 'criterion', text: '作息相近' }],
      summary: null,
      agentConsent: { a: true, b: false, mutual: false },
      privateThinking: {
        a: [{ round: 1, text: '想再确认一下对方对婚育的看法。' }],
        b: [{ round: 1, text: '关键问题还没谈清，先保留。' }]
      }
    });
    await api.repos.matching.updateMatchStatus({ matchId: match.id, status: 'awaiting_decision' });

    const asA = await api.request('GET', '/api/matches/' + match.id, { user: USER_A });
    assert.equal(asA.status, 200);
    assert.equal(asA.body.data.dialogue.summary, null);
    assert.deepEqual(asA.body.data.dialogue.agentConsent, { mutual: false, mine: true });
    assert.deepEqual(asA.body.data.dialogue.thinking, [{ round: 1, text: '想再确认一下对方对婚育的看法。' }]);
  });
});

test('决策辅助：admin 非参与者 includeAll 能看到双方推断，并留下审计', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A, USER_B, USER_C]);
    await seedProfile(api.repos, USER_B);
    const match = await seedMatch(api.repos, { userA: USER_A, userB: USER_B, status: 'awaiting_decision' });
    await seedDoneDialogue(api, match, decisionSupportVerdict());

    const asAdmin = await api.request('GET', '/api/matches/' + match.id, { user: USER_C, role: 'admin' });
    assert.equal(asAdmin.status, 200);
    const ds = asAdmin.body.data.dialogue.decisionSupport;
    assert.ok(ds);
    assert.equal(ds.viewerSide, null);
    assert.deepEqual(ds.inferences.map(item => item.subject).sort(), ['a', 'b']);
    assert.equal(ds.tradeoffs.length, 1);

    const audits = await api.repos.audit.list();
    assert.equal(audits.filter(entry => entry.action === 'admin.match.read').length, 1);

    // 普通非参与者仍然 404，且响应里没有 decisionSupport 字样
    const outsider = await api.request('GET', '/api/matches/' + match.id, { user: USER_C });
    assert.equal(outsider.status, 404);
    assert.equal(outsider.text.includes('decisionSupport'), false);
  });
});

test('决策辅助：旧会话没有 decisionSupport 时返回 null 且 200；坏数据被丢弃', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A, USER_B, USER_C]);
    await seedProfile(api.repos, USER_B);
    const legacy = await seedMatch(api.repos, { userA: USER_A, userB: USER_B, status: 'awaiting_decision' });
    await seedDoneDialogue(api, legacy, {
      score: 0.78,
      reasons: [{ kind: 'criterion', text: '作息相近' }],
      summary: '双方在生活节奏上高度一致。'
    });

    const res = await api.request('GET', '/api/matches/' + legacy.id, { user: USER_A });
    assert.equal(res.status, 200, '旧会话不能 500');
    assert.equal(res.body.data.dialogue.decisionSupport, null);

    // 缺 label / 证据不合法 / 未知类型 一律丢弃，剩下的照常返回
    const dirty = await seedMatch(api.repos, { userA: USER_B, userB: USER_C, status: 'awaiting_decision' });
    await seedDoneDialogue(api, dirty, {
      summary: '双方在生活节奏上高度一致。',
      decisionSupport: {
        version: 1,
        source: 'unknown-source',
        generatedAt: 'not-a-date',
        inferences: [
          { subject: 'b', hypothesis: '缺 label（推测）', evidence: [{ round: 1, speaker: 'b_agent', quote: '希望两年内结婚' }] },
          { subject: 'b', label: '证据伪造', hypothesis: '引用了不存在的消息（推测）', evidence: [{ round: 9, speaker: 'b_agent', quote: '' }] },
          { subject: 'z', label: '非法 subject', hypothesis: '应被丢弃（推测）', evidence: [{ round: 2, speaker: 'b_agent', quote: '希望两年内结婚' }] }
        ],
        tradeoffs: [
          { type: 'unknown_type', summary: '未知类型' },
          { type: 'conflict', severity: 'high', summary: '' },
          {
            type: 'conflict',
            severity: 'high',
            summary: '两边说法不一致，怎么取舍只能你自己判断。',
            criteriaIds: ['c_rhythm', 42],
            evidence: [{ round: 1, speaker: 'a_agent', quote: '我最近经常加班' }]
          }
        ]
      }
    });

    const dirtyRes = await api.request('GET', '/api/matches/' + dirty.id, { user: USER_C });
    assert.equal(dirtyRes.status, 200);
    const ds = dirtyRes.body.data.dialogue.decisionSupport;
    assert.ok(ds);
    assert.equal(ds.inferences.length, 0, '缺 label / 证据不合法 / 非法 subject 全部丢弃');
    assert.equal(ds.tradeoffs.length, 1);
    assert.deepEqual(ds.tradeoffs[0].criteriaIds, ['c_rhythm']);
    assert.equal(ds.source, 'heuristic', '非法 source 归一到 heuristic');
    assert.equal(ds.generatedAt, null, '非法时间戳不伪造');
    assert.ok(ds.disclaimer);
  });
});

test('报名偏好：新用户默认关闭，可单独设置，也可在 opt-in 时顺带开启', async () => {
  await withApi({ clock: fixedClock }, async api => {
    await seedUsers(api.repos, [USER_A]);
    await completeOnboarding(api, USER_A);

    let res = await api.request('GET', '/api/matches/opt-in', { user: USER_A });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.autoWeekly, false, '新用户默认关闭');

    res = await api.request('PUT', '/api/matches/opt-in/settings', {
      user: USER_A,
      body: { autoWeekly: true }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.autoWeekly, true);

    res = await api.request('GET', '/api/matches/opt-in', { user: USER_A });
    assert.equal(res.body.data.autoWeekly, true);

    res = await api.request('PUT', '/api/matches/opt-in/settings', {
      user: USER_A,
      body: { autoWeekly: false }
    });
    assert.equal(res.body.data.autoWeekly, false);

    // 点「配对」时顺带开启自动报名（前端该复选框默认勾选）
    res = await api.request('POST', '/api/matches/opt-in', {
      user: USER_A,
      body: { autoWeekly: true }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.optedIn, true);
    assert.equal(res.body.data.autoWeekly, true);

    const status = await api.request('GET', '/api/matches/opt-in', { user: USER_A });
    assert.equal(status.body.data.optedIn, true);
    assert.equal(status.body.data.autoWeekly, true);

    // 非法类型 → 422
    res = await api.request('PUT', '/api/matches/opt-in/settings', {
      user: USER_A,
      body: { autoWeekly: 'yes' }
    });
    assert.equal(res.status, 422);
  });
});
