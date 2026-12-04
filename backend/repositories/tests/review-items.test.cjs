'use strict';

/**
 * 复核队列内存仓储测试（P0 占位）
 * 覆盖：去重幂等、列表过滤/分页、pending-only 处置、非法输入。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRepositories } = require('../index.cjs');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ACTOR = '33333333-3333-4333-8333-333333333333';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function makeRepos() {
  let current = new Date('2026-12-04T00:00:00.000Z');
  const clock = { now: () => current };
  const repos = createRepositories({ driver: 'memory', env: {}, logger: silentLogger, clock });
  return { repos, advanceMs(ms) { current = new Date(current.getTime() + ms); } };
}

function baseItem(overrides = {}) {
  return {
    source: 'decision_support',
    sourceId: 'inf_1',
    subjectUserId: A,
    matchId: null,
    severity: 'high',
    summary: '收入相关推断：可能更看重稳定（推测）',
    payload: { label: '收入', subjectSide: 'a' },
    dedupeKey: 'decision_support:match-1:inf_1',
    ...overrides
  };
}

test('createItem：默认 pending、severity 默认 medium、dedupeKey 幂等', async () => {
  const { repos } = makeRepos();
  const first = await repos.reviews.createItem(baseItem({ severity: undefined, payload: { a: 1 } }));
  assert.equal(first.status, 'pending');
  assert.equal(first.severity, 'medium');
  assert.equal(first.decision, null);
  assert.equal(first.decidedAt, null);
  assert.deepEqual(first.payload, { a: 1 });

  const again = await repos.reviews.createItem(baseItem({ summary: '不同摘要也不会重复建' }));
  assert.equal(again.id, first.id, '相同 dedupeKey 必须返回同一条');
  assert.equal(again.summary, first.summary);
});

test('createItem：非法 source / subjectUserId / summary / dedupeKey 拒绝', async () => {
  const { repos } = makeRepos();
  await assert.rejects(repos.reviews.createItem(baseItem({ source: 'nope' })), /source/);
  await assert.rejects(repos.reviews.createItem(baseItem({ subjectUserId: 'not-uuid' })), /subjectUserId/);
  await assert.rejects(repos.reviews.createItem(baseItem({ summary: '' })), /summary/);
  await assert.rejects(repos.reviews.createItem(baseItem({ summary: 'x'.repeat(501) })), /summary/);
  await assert.rejects(repos.reviews.createItem(baseItem({ dedupeKey: '' })), /dedupeKey/);
});

test('listItems：默认 pending、source/subject 过滤、cursor 分页', async () => {
  const { repos, advanceMs } = makeRepos();
  const one = await repos.reviews.createItem(baseItem());
  advanceMs(1000);
  const two = await repos.reviews.createItem(baseItem({
    source: 'moderation', subjectUserId: B, dedupeKey: 'moderation:post-1'
  }));
  advanceMs(1000);
  await repos.reviews.createItem(baseItem({ sourceId: 'inf_2', dedupeKey: 'decision_support:match-1:inf_2' }));

  const all = await repos.reviews.listItems({ status: 'pending' });
  assert.equal(all.items.length, 3);
  assert.deepEqual(all.items.map(row => row.id), [one.id, two.id, all.items[2].id]);

  const mod = await repos.reviews.listItems({ status: 'pending', source: 'moderation' });
  assert.deepEqual(mod.items.map(row => row.id), [two.id]);

  const bySubject = await repos.reviews.listItems({ status: 'pending', subjectUserId: B });
  assert.deepEqual(bySubject.items.map(row => row.id), [two.id]);

  const page = await repos.reviews.listItems({ status: 'pending', limit: 2 });
  assert.equal(page.items.length, 2);
  assert.ok(page.nextCursor);
  const next = await repos.reviews.listItems({ status: 'pending', limit: 2, cursor: page.nextCursor });
  assert.equal(next.items.length, 1);
  assert.equal(next.nextCursor, null);
});

test('resolveItem：仅 pending 可处置，decision 映射到终态并记录 actor/reason', async () => {
  const { repos } = makeRepos();
  const item = await repos.reviews.createItem(baseItem());

  const reviewed = await repos.reviews.resolveItem({
    id: item.id, decision: 'review', reason: '已人工确认', actorId: ACTOR
  });
  assert.equal(reviewed.status, 'reviewed');
  assert.equal(reviewed.decision, 'review');
  assert.equal(reviewed.decisionReason, '已人工确认');
  assert.equal(reviewed.decidedBy, ACTOR);
  assert.ok(reviewed.decidedAt);

  await assert.rejects(
    repos.reviews.resolveItem({ id: item.id, decision: 'dismiss', actorId: ACTOR }),
    error => error.code === 'STATE_INVALID'
  );

  const pending = await repos.reviews.listItems({ status: 'pending' });
  assert.equal(pending.items.length, 0);
  const done = await repos.reviews.listItems({ status: 'reviewed' });
  assert.equal(done.items.length, 1);
  assert.equal((await repos.reviews.getItem(item.id)).status, 'reviewed');

  const second = await repos.reviews.createItem(baseItem({ dedupeKey: 'k-2' }));
  const escalated = await repos.reviews.resolveItem({ id: second.id, decision: 'escalate', actorId: ACTOR });
  assert.equal(escalated.status, 'escalated');
  assert.equal(escalated.decisionReason, null);
});

test('resolveItem：未知 id -> NOT_FOUND；非法 decision -> VALIDATION_ERROR', async () => {
  const { repos } = makeRepos();
  const item = await repos.reviews.createItem(baseItem());
  await assert.rejects(
    repos.reviews.resolveItem({ id: UNKNOWN, decision: 'review', actorId: ACTOR }),
    error => error.code === 'NOT_FOUND'
  );
  await assert.rejects(
    repos.reviews.resolveItem({ id: item.id, decision: 'approve', actorId: ACTOR }),
    error => error.code === 'VALIDATION_ERROR'
  );
});
