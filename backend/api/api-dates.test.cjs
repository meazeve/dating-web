'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  withApi,
  completeOnboarding,
  createMutualMatch,
  defaultProposals,
  seedUsers
} = require('./test-support/harness.cjs');

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const USER_C = '33333333-3333-4333-8333-333333333333';
const OPS = '99999999-9999-4999-8999-999999999999';

async function propose(api, matchId, user, startIso) {
  const res = await api.request('POST', '/api/matches/' + matchId + '/dates/proposals', {
    user,
    body: { proposals: defaultProposals(startIso), note: '时间可微调' }
  });
  assert.equal(res.status, 200, res.text);
  return res.body.data.date;
}

async function select(api, dateId, user, proposalId) {
  const res = await api.request('POST', '/api/dates/' + dateId + '/select', {
    user,
    body: { proposalId }
  });
  assert.equal(res.status, 200, res.text);
  return res.body.data.date;
}

async function confirm(api, dateId, user, value) {
  return api.request('POST', '/api/dates/' + dateId + '/confirm', {
    user,
    body: { confirm: value }
  });
}

test('约会全流程：select→confirm→checkin→complete→feedback，状态机与越权', async () => {
  let now = new Date('2026-12-04T10:00:00.000Z');
  const clock = () => new Date(now);
  await withApi({ clock }, async api => {
    await seedUsers(api.repos, [OPS]);
    await api.repos.users.setRole({ userId: OPS, role: 'ops' });
    await completeOnboarding(api, USER_A);
    const { matchId } = await createMutualMatch(api, USER_A, USER_B);
    const date = await propose(api, matchId, USER_A, '2026-12-04T16:00:00.000Z');
    const dateId = date.id;
    const proposalId = date.proposals[0].id;

    let res = await api.request('POST', '/api/dates/' + dateId + '/select', {
      user: USER_A,
      body: { proposalId }
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.details.reason, 'proposer_cannot_select');

    res = await api.request('POST', '/api/dates/' + dateId + '/select', {
      user: USER_B,
      body: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
    });
    assert.equal(res.status, 404);

    const selected = await select(api, dateId, USER_B, proposalId);
    assert.equal(selected.status, 'selected');
    assert.equal(selected.selectedProposalId, proposalId);

    res = await api.request('POST', '/api/safety/checkins', {
      user: USER_A,
      body: { dateId, status: 'safe' }
    });
    assert.equal(res.status, 409);

    res = await confirm(api, dateId, USER_B, true);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.details.reason, 'only_proposer_can_confirm');

    res = await confirm(api, dateId, USER_A, true);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.date.status, 'confirmed');
    assert.ok(res.body.data.date.confirmedAt);

    res = await api.request('POST', '/api/safety/checkins', {
      user: USER_A,
      body: { dateId, status: 'safe', note: '已到店' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.checkin.status, 'safe');
    assert.ok(res.body.data.guidance);
    assert.equal(res.text.includes('报警'), false);

    res = await api.request('POST', '/api/safety/checkins', {
      user: USER_B,
      body: { dateId, status: 'need_help' }
    });
    assert.equal(res.status, 200);
    const opsNotifications = await api.repos.notifications.list({ userId: OPS, limit: 10 });
    assert.ok(opsNotifications.items.length >= 1);

    res = await api.request('POST', '/api/safety/checkins', {
      user: USER_B,
      body: { dateId, status: 'panic' }
    });
    assert.equal(res.status, 422);

    res = await api.request('POST', '/api/dates/' + dateId + '/complete', {
      user: USER_A,
      body: { occurred: true }
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'STATE_INVALID');

    now = new Date('2026-12-04T17:00:00.000Z');
    res = await api.request('POST', '/api/dates/' + dateId + '/complete', {
      user: USER_A,
      body: { occurred: true, note: '聊得不错' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.date.status, 'completed');
    assert.equal(res.body.data.feedbackDueAt, '2026-12-11T17:00:00.000Z');

    res = await api.request('POST', '/api/dates/' + dateId + '/complete', {
      user: USER_A,
      body: { occurred: true }
    });
    assert.equal(res.status, 409);

    res = await api.request('POST', '/api/feedback', {
      user: USER_A,
      body: { dateId, met: true, safety: 'safe', wouldMeetAgain: 'yes', rating: 5, note: '很愉快' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.feedback.met, true);
    assert.equal(res.body.data.feedback.rating, 5);

    res = await api.request('POST', '/api/feedback', {
      user: USER_A,
      body: { dateId, met: true, safety: 'safe', wouldMeetAgain: 'yes' }
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'CONFLICT');

    res = await api.request('POST', '/api/feedback', {
      user: USER_B,
      body: { dateId, met: false, safety: 'safe', wouldMeetAgain: 'yes' }
    });
    assert.equal(res.status, 422);

    res = await api.request('POST', '/api/feedback', {
      user: USER_B,
      body: { dateId, met: true, safety: 'safe', wouldMeetAgain: 'yes', rating: 6 }
    });
    assert.equal(res.status, 422);

    res = await api.request('POST', '/api/feedback', {
      user: USER_B,
      body: { dateId, met: true, safety: 'safe', wouldMeetAgain: 'yes', note: 'x'.repeat(2001) }
    });
    assert.equal(res.status, 422);

    res = await api.request('POST', '/api/feedback', {
      user: USER_B,
      body: { dateId, met: false, safety: 'safe' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.feedback.wouldMeetAgain, null);

    res = await api.request('POST', '/api/feedback', {
      user: USER_C,
      body: { dateId, met: true, safety: 'safe', wouldMeetAgain: 'yes' }
    });
    assert.equal(res.status, 404);

    const mine = await api.request('GET', '/api/feedback', { user: USER_A });
    assert.equal(mine.body.data.items.length, 1);

    const completed = await api.request('GET', '/api/dates?scope=completed', { user: USER_B });
    assert.equal(completed.body.data.items.length, 1);
    assert.equal(completed.body.data.items[0].status, 'completed');
    assert.equal(completed.body.data.items[0].peer.displayName, '阿岚');
    assert.equal(completed.text.includes('gender'), false);

    const outsider = await api.request('GET', '/api/dates/' + dateId, { user: USER_C });
    assert.equal(outsider.status, 404);

    res = await api.request('GET', '/api/dates?scope=bogus', { user: USER_A });
    assert.equal(res.status, 422);

    const audits = await api.repos.audit.list();
    for (const action of ['date.select', 'date.confirm', 'date.complete', 'feedback.create', 'safety.checkin']) {
      assert.ok(audits.some(entry => entry.action === action), 'missing audit ' + action);
    }
  });
});

test('unsafe 反馈触发运营通知与审计', async () => {
  let now = new Date('2026-12-04T10:00:00.000Z');
  const clock = () => new Date(now);
  await withApi({ clock }, async api => {
    await seedUsers(api.repos, [OPS]);
    await api.repos.users.setRole({ userId: OPS, role: 'ops' });
    await completeOnboarding(api, USER_A);
    const { matchId } = await createMutualMatch(api, USER_A, USER_B);
    const date = await propose(api, matchId, USER_A, '2026-12-04T16:00:00.000Z');
    await select(api, date.id, USER_B, date.proposals[0].id);
    await confirm(api, date.id, USER_A, true);
    now = new Date('2026-12-04T17:00:00.000Z');
    const done = await api.request('POST', '/api/dates/' + date.id + '/complete', {
      user: USER_A,
      body: { occurred: true }
    });
    assert.equal(done.status, 200);

    const res = await api.request('POST', '/api/feedback', {
      user: USER_A,
      body: { dateId: date.id, met: true, safety: 'unsafe', wouldMeetAgain: 'no', note: '对方言语冒犯' }
    });
    assert.equal(res.status, 200);

    const notifications = await api.repos.notifications.list({ userId: OPS, limit: 20 });
    assert.ok(notifications.items.some(item => item.type === 'moderation'));
    const audits = await api.repos.audit.list();
    assert.ok(audits.filter(entry => entry.action === 'feedback.create').length === 1);
  });
});

test('confirm=false 取消约会并回到 mutual_yes，可重新提案', async () => {
  const clock = () => new Date('2026-12-04T10:00:00.000Z');
  await withApi({ clock }, async api => {
    await completeOnboarding(api, USER_A);
    const { matchId } = await createMutualMatch(api, USER_A, USER_B);
    const date = await propose(api, matchId, USER_A, '2026-12-04T16:00:00.000Z');
    await select(api, date.id, USER_B, date.proposals[0].id);

    let res = await confirm(api, date.id, USER_A, false);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.date.status, 'cancelled');
    assert.equal(res.body.data.date.cancelReason, 'proposer_declined');

    const match = await api.repos.matching.getMatch(matchId);
    assert.equal(match.status, 'mutual_yes');

    res = await api.request('POST', '/api/matches/' + matchId + '/dates/proposals', {
      user: USER_A,
      body: { proposals: defaultProposals('2026-12-06T15:00:00.000Z') }
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.date.id, date.id);
    assert.equal(res.body.data.date.status, 'proposed');
    assert.equal(res.body.data.date.proposals.length, 3);
    assert.equal(res.body.data.date.proposals[0].status, 'proposed');

    res = await api.request('POST', '/api/matches/' + matchId + '/dates/proposals', {
      user: USER_A,
      body: { proposals: defaultProposals('2026-12-06T15:00:00.000Z') }
    });
    assert.equal(res.status, 409);
  });
});

test('checkin=cancel 取消约会、回到 mutual_yes 并通知对方', async () => {
  const clock = () => new Date('2026-12-04T10:00:00.000Z');
  await withApi({ clock }, async api => {
    await completeOnboarding(api, USER_A);
    const { matchId } = await createMutualMatch(api, USER_A, USER_B);
    const date = await propose(api, matchId, USER_A, '2026-12-04T16:00:00.000Z');
    await select(api, date.id, USER_B, date.proposals[0].id);
    await confirm(api, date.id, USER_A, true);

    const res = await api.request('POST', '/api/safety/checkins', {
      user: USER_B,
      body: { dateId: date.id, status: 'cancel', note: '身体不适' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.checkin.status, 'cancel');

    const reloaded = await api.repos.dates.getDate(date.id);
    assert.equal(reloaded.status, 'cancelled');
    assert.equal(reloaded.cancelReason, 'checkin_cancel');
    const match = await api.repos.matching.getMatch(matchId);
    assert.equal(match.status, 'mutual_yes');

    const inbox = await api.request('GET', '/api/notifications', { user: USER_A });
    assert.ok(inbox.body.data.items.some(item => item.title.includes('约会已取消')));

    const complete = await api.request('POST', '/api/dates/' + date.id + '/complete', {
      user: USER_A,
      body: { occurred: true }
    });
    assert.equal(complete.status, 409);
  });
});

test('取消约会接口：confirmed 后任何一方随时可取消，不受签到窗口影响，可重新提案', async () => {
  const clock = () => new Date('2026-12-04T10:00:00.000Z');
  await withApi({ clock }, async api => {
    await completeOnboarding(api, USER_A);
    const { matchId } = await createMutualMatch(api, USER_A, USER_B);
    const date = await propose(api, matchId, USER_A, '2026-12-20T10:00:00.000Z');
    await select(api, date.id, USER_B, date.proposals[0].id);
    const confirmed = await confirm(api, date.id, USER_A, true);
    assert.equal(confirmed.status, 200);

    const res = await api.request('POST', '/api/dates/' + date.id + '/cancel', { user: USER_B });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.date.status, 'cancelled');
    assert.equal(res.body.data.date.cancelReason, 'user_cancelled');

    const match = await api.repos.matching.getMatch(matchId);
    assert.equal(match.status, 'mutual_yes');
    const notes = await api.repos.notifications.list({ userId: USER_A, limit: 20 });
    assert.ok(notes.items.some(item => item.title === '约会已取消'));

    const again = await api.request('POST', '/api/dates/' + date.id + '/cancel', { user: USER_A });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'STATE_INVALID');

    const repropose = await api.request('POST', '/api/matches/' + matchId + '/dates/proposals', {
      user: USER_A,
      body: { proposals: defaultProposals('2026-12-22T15:00:00.000Z') }
    });
    assert.equal(repropose.status, 200, repropose.text);
    assert.equal(repropose.body.data.date.status, 'proposed');
  });
});

test('取消约会接口：selected 阶段非提案方也能取消，取消后不能再选方案', async () => {
  const clock = () => new Date('2026-12-04T10:00:00.000Z');
  await withApi({ clock }, async api => {
    await completeOnboarding(api, USER_A);
    const { matchId } = await createMutualMatch(api, USER_A, USER_B);
    const date = await propose(api, matchId, USER_A, '2026-12-20T10:00:00.000Z');
    await select(api, date.id, USER_B, date.proposals[0].id);

    const res = await api.request('POST', '/api/dates/' + date.id + '/cancel', { user: USER_B });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.date.status, 'cancelled');

    const selectAgain = await api.request('POST', '/api/dates/' + date.id + '/select', {
      user: USER_B,
      body: { proposalId: date.proposals[0].id }
    });
    assert.equal(selectAgain.status, 409);
  });
});
