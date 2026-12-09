'use strict';

/**
 * 安全引擎单测（Lane D）
 * 覆盖：18+ 年龄门、举报去重/优先级、拉黑取消匹配、签到 safe/need_help/cancel、
 * 封禁/删除/审核准入、同意（含扩展类型映射）、内容审核 mock/占位、紧急联系人、审计。
 * 只使用进程内 fake 仓储，不联网、不连云端。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMemoryRepositories } = require('../../../api/test-support/memory.cjs');
const { createSafetyEngine, isBanActive, DELETION_GRACE_DAYS } = require('../index.cjs');
const { assertAdult, isAdult, ageBandOf } = require('../age.cjs');
const { createModerationAdapter, createTencentModerationProvider, createAliyunModerationProvider } = require('../moderation.cjs');
const { SAFETY_GUIDANCE } = require('../disclosure.cjs');

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const FIXED_NOW = new Date('2026-12-04T10:00:00.000Z');

const silentLogger = { info() {}, warn() {}, error() {} };

function setup() {
  const clock = () => FIXED_NOW;
  const repos = createMemoryRepositories({ clock });
  const audits = [];
  const original = repos.audit.write.bind(repos.audit);
  repos.audit.write = async entry => {
    audits.push(entry);
    return original(entry);
  };
  const engine = createSafetyEngine({ repos, clock, logger: silentLogger, config: null });
  return { clock, repos, engine, audits };
}

function errorCode(fn, code) {
  return fn().then(
    () => assert.fail('应当抛错 ' + code),
    error => {
      assert.equal(error.code, code);
      return error;
    }
  );
}

async function seedPair(ctx) {
  await ctx.repos.users.ensureUser({ userId: USER_A, email: 'a@example.com' });
  await ctx.repos.users.ensureUser({ userId: USER_B, email: 'b@example.com' });
}

async function seedMatch(ctx, status) {
  await seedPair(ctx);
  const match = await ctx.repos.matching.createMatch({
    runId: null,
    userA: USER_A,
    userB: USER_B,
    score: 0.8,
    reasons: ['作息相近']
  });
  if (status && status !== match.status) {
    return await ctx.repos.matching.updateMatchStatus({ matchId: match.id, status });
  }
  return match;
}

async function seedConfirmedDate(ctx) {
  const match = await seedMatch(ctx, 'mutual_yes');
  const start = new Date(FIXED_NOW.getTime() + 3 * 3600_000);
  const date = await ctx.repos.dates.createProposals({
    matchId: match.id,
    proposerId: USER_A,
    proposals: [0, 24, 48].map(offset => ({
      startAt: new Date(start.getTime() + offset * 3600_000).toISOString(),
      endAt: new Date(start.getTime() + offset * 3600_000 + 3600_000).toISOString(),
      placeName: '静安寺星巴克',
      placeArea: '静安区'
    })),
    note: '周末下午都可以'
  });
  const selected = await ctx.repos.dates.selectProposal({
    dateId: date.id,
    userId: USER_B,
    proposalId: date.proposals[0].id
  });
  const confirmed = await ctx.repos.dates.confirmDate({ dateId: selected.id, userId: USER_A });
  return { match, date: confirmed };
}

test('18+ 年龄门：未满 18 / 未来日期拒绝，成年人与年龄段通过', async () => {
  assert.equal(isAdult('1996-05-12', FIXED_NOW), true);
  assert.equal(isAdult('2010-01-01', FIXED_NOW), false);
  assert.equal(ageBandOf('1996-05-12', FIXED_NOW), '30-34');
  const underage = await errorCode(async () => assertAdult('2010-01-01', FIXED_NOW), 'FORBIDDEN');
  assert.equal(underage.details.field, 'birth_date');
  await errorCode(async () => assertAdult('', FIXED_NOW), 'VALIDATION_ERROR');
  await errorCode(async () => assertAdult('not-a-date', FIXED_NOW), 'VALIDATION_ERROR');
  const ok = assertAdult('1996-05-12', FIXED_NOW);
  assert.equal(ok.age >= 18, true);
});

test('举报：去重、优先级、审计；自举报/非法 reason 被拒', async () => {
  const ctx = setup();
  await seedPair(ctx);
  const report = await ctx.engine.report({
    userId: USER_A,
    targetUserId: USER_B,
    matchId: null,
    dateId: null,
    reason: 'harassment',
    detail: '对方反复施压见面',
    evidence: ['msg-1']
  });
  assert.equal(report.status, 'open');
  assert.equal(report.reason, 'harassment');
  assert.equal(report.priority, 'highest');
  assert.equal(report.replayed, undefined);
  assert.equal(ctx.audits.some(entry => entry.action === 'report.create'), true);

  const duplicate = await ctx.engine.report({
    userId: USER_A,
    targetUserId: USER_B,
    reason: 'spam',
    detail: '再次举报'
  });
  assert.equal(duplicate.replayed, true);
  assert.equal(duplicate.id, report.id);

  await errorCode(async () => ctx.engine.report({
    userId: USER_A,
    targetUserId: USER_A,
    reason: 'spam'
  }), 'VALIDATION_ERROR');
  await errorCode(async () => ctx.engine.report({
    userId: USER_A,
    targetUserId: USER_B,
    reason: 'not-a-reason'
  }), 'VALIDATION_ERROR');
  await errorCode(async () => ctx.engine.report({
    userId: USER_A,
    targetUserId: '33333333-3333-4333-8333-333333333333',
    reason: 'spam'
  }), 'NOT_FOUND');
});

test('举报文本命中本地审核规则时写入 review 结果（mock，不自动封禁）', async () => {
  const ctx = setup();
  await seedPair(ctx);
  const report = await ctx.engine.report({
    userId: USER_A,
    targetUserId: USER_B,
    reason: 'fraud',
    detail: '对方让我转账汇款'
  });
  assert.equal(report.moderation.provider, 'mock');
  assert.equal(report.moderation.flagged, true);
  assert.equal(report.moderation.categories.includes('fraud'), true);
  // 只进人工队列，不产生封禁
  const ban = await ctx.repos.safety.getActiveBan(USER_B);
  assert.equal(ban, null);
});

test('拉黑：立即取消双方非终态匹配与约会、写审计、重复拉黑幂等', async () => {
  const ctx = setup();
  const { match } = await seedConfirmedDate(ctx);
  const block = await ctx.engine.block({ userId: USER_A, targetUserId: USER_B, reason: '不想再联系' });
  assert.equal(block.targetUserId, USER_B);
  assert.equal(block.cancelledMatches.includes(match.id), true);

  const after = await ctx.repos.matching.getMatch(match.id);
  assert.equal(after.status, 'cancelled');
  const date = await ctx.repos.dates.getByMatch(match.id);
  assert.equal(date.status, 'cancelled');
  assert.equal(await ctx.repos.safety.isBlocked({ userIdA: USER_A, userIdB: USER_B }), true);
  assert.equal(ctx.audits.some(entry => entry.action === 'block.create'), true);

  const again = await ctx.engine.block({ userId: USER_A, targetUserId: USER_B });
  assert.equal(again.replayed, true);
  assert.equal(again.id, block.id);
  await errorCode(async () => ctx.engine.block({ userId: USER_A, targetUserId: USER_A }), 'VALIDATION_ERROR');
});

test('安全签到 safe / need_help：写记录、给本地求助文案、不自动报警', async () => {
  const ctx = setup();
  const { date } = await seedConfirmedDate(ctx);
  const safe = await ctx.engine.checkin({ userId: USER_A, dateId: date.id, status: 'safe', note: null });
  assert.equal(safe.checkin.status, 'safe');
  assert.equal(typeof safe.guidance, 'string');
  assert.equal(safe.guidance, SAFETY_GUIDANCE.safe);
  assert.equal(ctx.audits.some(entry => entry.action === 'safety.checkin'), true);

  const help = await ctx.engine.checkin({ userId: USER_B, dateId: date.id, status: 'need_help' });
  assert.equal(help.checkin.status, 'need_help');
  assert.match(help.guidance, /报警/);
  assert.match(help.guidance, /不会自动联系警方/);
  // 仍然没有封禁/自动执法
  assert.equal(await ctx.repos.safety.getActiveBan(USER_B), null);
  await errorCode(async () => ctx.engine.checkin({ userId: USER_A, dateId: date.id, status: 'bogus' }), 'VALIDATION_ERROR');
});

test('签到 cancel：约会取消、匹配回到 mutual_yes、通知对方', async () => {
  const ctx = setup();
  const { match, date } = await seedConfirmedDate(ctx);
  const result = await ctx.engine.checkin({ userId: USER_A, dateId: date.id, status: 'cancel' });
  assert.equal(result.checkin.status, 'cancel');
  const updated = await ctx.repos.dates.getDate(date.id);
  assert.equal(updated.status, 'cancelled');
  const matchAfter = await ctx.repos.matching.getMatch(match.id);
  assert.equal(matchAfter.status, 'mutual_yes');
  const notes = await ctx.repos.notifications.list({ userId: USER_B });
  assert.equal(notes.items.some(item => item.title === '约会已取消'), true);
});

test('签到 cancel 不受时间窗限制：很久以后的约会也能取消，safe 仍受限', async () => {
  const ctx = setup();
  const match = await seedMatch(ctx, 'mutual_yes');
  const start = new Date(FIXED_NOW.getTime() + 72 * 3600_000);
  const date = await ctx.repos.dates.createProposals({
    matchId: match.id,
    proposerId: USER_A,
    proposals: [{
      startAt: start.toISOString(),
      endAt: new Date(start.getTime() + 3600_000).toISOString(),
      placeName: '静安寺星巴克',
      placeArea: '静安区'
    }]
  });
  const selected = await ctx.repos.dates.selectProposal({ dateId: date.id, userId: USER_B, proposalId: date.proposals[0].id });
  const confirmed = await ctx.repos.dates.confirmDate({ dateId: selected.id, userId: USER_A });

  await errorCode(async () => ctx.engine.checkin({ userId: USER_A, dateId: confirmed.id, status: 'safe' }), 'STATE_INVALID');
  const result = await ctx.engine.checkin({ userId: USER_A, dateId: confirmed.id, status: 'cancel' });
  assert.equal(result.checkin.status, 'cancel');
  const updated = await ctx.repos.dates.getDate(confirmed.id);
  assert.equal(updated.status, 'cancelled');
  const matchAfter = await ctx.repos.matching.getMatch(match.id);
  assert.equal(matchAfter.status, 'mutual_yes');
});

test('签到只允许 confirmed 且在窗口内', async () => {
  const ctx = setup();
  const match = await seedMatch(ctx, 'mutual_yes');
  const start = new Date(FIXED_NOW.getTime() + 3 * 3600_000);
  const date = await ctx.repos.dates.createProposals({
    matchId: match.id,
    proposerId: USER_A,
    proposals: [{
      startAt: start.toISOString(),
      endAt: new Date(start.getTime() + 3600_000).toISOString(),
      placeName: '静安寺星巴克',
      placeArea: '静安区'
    }]
  });
  await errorCode(async () => ctx.engine.checkin({ userId: USER_A, dateId: date.id, status: 'safe' }), 'STATE_INVALID');
  await errorCode(async () => ctx.engine.checkin({ userId: USER_A, dateId: '44444444-4444-4444-8444-444444444444', status: 'safe' }), 'NOT_FOUND');
});

test('准入检查：拉黑 / 封禁 / 删除中 / 审核未通过都拒绝配对', async () => {
  const ctx = setup();
  await seedPair(ctx);
  await ctx.engine.assertCanMatch({ userIdA: USER_A, userIdB: USER_B });

  await ctx.repos.safety.createBan({ userId: USER_B, scope: 'matching', reason: 'test', startsAt: FIXED_NOW, endsAt: null });
  await errorCode(async () => ctx.engine.assertCanMatch({ userIdA: USER_A, userIdB: USER_B }), 'FORBIDDEN');

  const ctx2 = setup();
  await seedPair(ctx2);
  await ctx2.repos.safety.createBlock({ blockerId: USER_A, blockedId: USER_B });
  await errorCode(async () => ctx2.engine.assertCanMatch({ userIdA: USER_A, userIdB: USER_B }), 'BLOCKED_PAIR');

  const ctx3 = setup();
  await seedPair(ctx3);
  await ctx3.repos.users.requestDeletion({ userId: USER_B, reason: 'x' });
  await errorCode(async () => ctx3.engine.assertCanMatch({ userIdA: USER_A, userIdB: USER_B }), 'FORBIDDEN');

  const ctx4 = setup();
  await seedPair(ctx4);
  await ctx4.repos.users.setReviewStatus({ userId: USER_B, reviewStatus: 'pending' });
  await errorCode(async () => ctx4.engine.assertCanMatch({ userIdA: USER_A, userIdB: USER_B }), 'FORBIDDEN');
});

test('封禁有效期：isBanActive 处理 endsAt 与 lifted 状态', async () => {
  assert.equal(isBanActive({ scope: 'all', status: 'active', endsAt: null }, FIXED_NOW), true);
  assert.equal(isBanActive({ scope: 'all', status: 'active', endsAt: '2026-12-03T00:00:00.000Z' }, FIXED_NOW), false);
  assert.equal(isBanActive({ scope: 'all', status: 'lifted', endsAt: null }, FIXED_NOW), false);
});

test('同意：扩展类型映射到规范类型、可撤回、撤销后断言失败', async () => {
  const ctx = setup();
  await seedPair(ctx);
  const granted = await ctx.engine.grantConsent({
    userId: USER_A,
    type: 'ai_agent',
    version: '2026-12-01',
    granted: true
  });
  assert.equal(granted.consent.type, 'ai_dialogue');
  assert.equal(granted.consent.requestedType, 'ai_agent');
  assert.equal(await ctx.engine.hasConsent({ userId: USER_A, type: 'ai_dialogue' }), true);
  assert.equal(await ctx.engine.hasConsent({ userId: USER_A, type: 'ai_agent' }), true);
  assert.equal(ctx.audits.some(entry => entry.action === 'consent.grant'), true);

  const sensitive = await ctx.engine.grantConsent({
    userId: USER_A,
    type: 'sensitive_profile',
    version: '2026-12-01',
    granted: true
  });
  assert.equal(sensitive.consent.type, 'privacy');

  await ctx.engine.grantConsent({ userId: USER_A, type: 'ai_dialogue', version: '2026-12-01', granted: false });
  assert.equal(await ctx.engine.hasConsent({ userId: USER_A, type: 'ai_dialogue' }), false);
  await errorCode(async () => ctx.engine.assertConsents({ userId: USER_A, types: ['ai_dialogue'] }), 'CONSENT_REQUIRED');
  await errorCode(async () => ctx.engine.grantConsent({
    userId: USER_A,
    type: 'unknown',
    version: '2026-12-01',
    granted: true
  }), 'VALIDATION_ERROR');
  await errorCode(async () => ctx.engine.grantConsent({
    userId: USER_A,
    type: 'terms',
    version: '',
    granted: true
  }), 'VALIDATION_ERROR');
});

test('账号删除：30 天冷静期、取消非终态匹配、重复请求 409、写审计', async () => {
  const ctx = setup();
  const match = await seedMatch(ctx, 'awaiting_decision');
  const result = await ctx.engine.requestDeletion({ userId: USER_A, reason: '不想用了' });
  assert.equal(result.status, 'deletion_pending');
  const gapDays = (new Date(result.purgeAfter).getTime() - new Date(result.requestedAt).getTime()) / 86400000;
  assert.equal(Math.round(gapDays), DELETION_GRACE_DAYS);
  assert.equal(result.cancelledMatches.includes(match.id), true);
  const after = await ctx.repos.matching.getMatch(match.id);
  assert.equal(after.status, 'cancelled');
  assert.equal(ctx.audits.some(entry => entry.action === 'account.deletion_request'), true);
  await errorCode(async () => ctx.engine.requestDeletion({ userId: USER_A }), 'CONFLICT');
});

test('内容审核：mock 规则命中；腾讯云/阿里云只留占位并降级为人工 review', async () => {
  const mock = createModerationAdapter();
  const fraud = await mock.checkText({ text: '帮我转账到这张卡', context: 'report' });
  assert.equal(fraud.flagged, true);
  assert.equal(fraud.action, 'review');
  const sexual = await mock.checkText({ text: '发我裸照' });
  assert.equal(sexual.action, 'block');
  const clean = await mock.checkText({ text: '周末一起看展吗' });
  assert.equal(clean.flagged, false);
  assert.equal(clean.action, 'allow');

  await errorCode(async () => createTencentModerationProvider().checkText({ text: 'x' }), 'NOT_IMPLEMENTED');
  await errorCode(async () => createAliyunModerationProvider().checkText({ text: 'x' }), 'NOT_IMPLEMENTED');
  const tencent = createModerationAdapter({ provider: 'tencent' });
  const degraded = await tencent.checkText({ text: 'x' });
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.action, 'review');
  assert.equal(tencent.provider, 'tencent');
});

test('紧急联系人：校验、掩码返回、写审计、未设置返回 null', async () => {
  const ctx = setup();
  await seedPair(ctx);
  const empty = await ctx.engine.getEmergencyContact({ userId: USER_A });
  assert.equal(empty.emergencyContact, null);
  const saved = await ctx.engine.setEmergencyContact({
    userId: USER_A,
    name: '妈妈',
    phone: '13800138000',
    relation: '母亲'
  });
  assert.equal(saved.emergencyContact.name, '妈妈');
  assert.equal(saved.emergencyContact.phoneMasked, '*******8000');
  assert.equal(saved.emergencyContact.relation, '母亲');
  const fetched = await ctx.engine.getEmergencyContact({ userId: USER_A });
  assert.equal(fetched.emergencyContact.phoneMasked, '*******8000');
  assert.equal(ctx.audits.some(entry => entry.action === 'safety.emergency_contact.update'), true);
  await errorCode(async () => ctx.engine.setEmergencyContact({
    userId: USER_A,
    name: '妈妈',
    phone: 'abc'
  }), 'VALIDATION_ERROR');
});

test('举报列表与优先级建议来自固定映射', async () => {
  const ctx = setup();
  await seedPair(ctx);
  const report = await ctx.engine.report({ userId: USER_A, targetUserId: USER_B, reason: 'minor', detail: '疑似未成年' });
  const evaluation = await ctx.engine.evaluateReport({ reportId: report.id });
  assert.equal(evaluation.priority, 'highest');
  assert.equal(evaluation.suggestedAction, 'suspend');
  const pending = await ctx.engine.listPending({ limit: 10 });
  assert.equal(pending.items.length, 1);
});
