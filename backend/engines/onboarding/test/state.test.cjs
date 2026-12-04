'use strict';

/**
 * 状态机单测（契约 §4.1）
 * 只测 state.cjs：迁移表、可达性、收敛与 15 轮强制。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const constants = require('../../../core/constants.cjs');
const stateMachine = require('../state.cjs');
const { POLICY } = require('../policy.cjs');

const S = constants.ONBOARDING_STATES;

/** 构造「已答」字段集合（state.cjs 只看 status）。 */
function fieldsOf(keys) {
  const out = Object.create(null);
  for (const key of keys) {
    out[key] = {
      status: constants.FIELD_STATUSES.ANSWERED,
      value: constants.FIELD_BY_KEY[key].type === 'hard_gate' ? 'x' : 'y',
      confidence: 0.9,
      type: constants.FIELD_BY_KEY[key].type,
      source: constants.FIELD_SOURCES.AGENT_EXTRACT
    };
  }
  return out;
}

test('状态顺序与终态判定', () => {
  assert.equal(stateMachine.rank(S.S0_OPENING), 0);
  assert.equal(stateMachine.rank(S.S4_CONFIRM), 4);
  assert.equal(stateMachine.rank('nope'), -1);

  assert.equal(stateMachine.isTerminal(S.S0_OPENING), false);
  assert.equal(stateMachine.isTerminal(S.S4_CONFIRM), false);
  assert.equal(stateMachine.isTerminal(S.S5_POOL_ELIGIBLE), true);
  assert.equal(stateMachine.isTerminal(S.S5_CONFIRMED_NOT_ELIGIBLE), true);
  assert.equal(stateMachine.isTerminal(S.ABANDONED), true);

  assert.equal(stateMachine.isActive(S.S2_EXPECT), true);
  assert.equal(stateMachine.isActive(S.S5_POOL_ELIGIBLE), false);
});

test('可写入消息的状态只有 S0-S3', () => {
  assert.equal(stateMachine.canAcceptMessage(S.S0_OPENING), true);
  assert.equal(stateMachine.canAcceptMessage(S.S1_SELF), true);
  assert.equal(stateMachine.canAcceptMessage(S.S2_EXPECT), true);
  assert.equal(stateMachine.canAcceptMessage(S.S3_GAPS), true);
  assert.equal(stateMachine.canAcceptMessage(S.S4_CONFIRM), false);
  assert.equal(stateMachine.canAcceptMessage(S.S5_POOL_ELIGIBLE), false);
});

test('迁移表：只允许单级前进 + 任意非终态→S4/放弃，终态不可复活', () => {
  const ok = [
    [S.S0_OPENING, S.S1_SELF],
    [S.S1_SELF, S.S2_EXPECT],
    [S.S2_EXPECT, S.S3_GAPS],
    [S.S3_GAPS, S.S4_CONFIRM],
    [S.S1_SELF, S.S4_CONFIRM],
    [S.S0_OPENING, S.ABANDONED],
    [S.S2_EXPECT, S.S2_EXPECT]
  ];
  for (const [from, to] of ok) {
    assert.equal(stateMachine.isAllowedTransition(from, to), true, `${from} -> ${to} 应允许`);
  }

  const bad = [
    [S.S0_OPENING, S.S2_EXPECT],
    [S.S1_SELF, S.S0_OPENING],
    [S.S2_EXPECT, S.S1_SELF],
    [S.S3_GAPS, S.S2_EXPECT],
    [S.S4_CONFIRM, S.S5_POOL_ELIGIBLE],
    [S.S5_POOL_ELIGIBLE, S.S4_CONFIRM],
    ['S9_unknown', S.S1_SELF]
  ];
  for (const [from, to] of bad) {
    assert.equal(stateMachine.isAllowedTransition(from, to), false, `${from} -> ${to} 应拒绝`);
  }
});

test('S0：姓名 + 性别齐了才进 S1，否则等到兜底轮次', () => {
  const waiting = stateMachine.nextState({ state: S.S0_OPENING, turnCount: 1, maxTurns: 15, fields: fieldsOf(['display_name']) });
  assert.equal(waiting.state, S.S0_OPENING);
  assert.equal(waiting.reason, 'need_opening');

  const done = stateMachine.nextState({
    state: S.S0_OPENING,
    turnCount: 2,
    maxTurns: 15,
    fields: fieldsOf(['display_name', 'gender'])
  });
  assert.equal(done.state, S.S1_SELF);
  assert.equal(done.reason, 'opening_done');

  const escape = stateMachine.nextState({
    state: S.S0_OPENING,
    turnCount: POLICY.ESCAPE_TURNS[S.S0_OPENING],
    maxTurns: 15,
    fields: fieldsOf([])
  });
  assert.equal(escape.state, S.S1_SELF);
  assert.equal(escape.reason, 'escape_turns');
});

test('S1：主体字段够 3 项且轮次到位才进 S2', () => {
  const early = stateMachine.nextState({
    state: S.S1_SELF,
    turnCount: 2,
    maxTurns: 15,
    fields: fieldsOf(['display_name', 'gender', 'city', 'occupation', 'height_cm'])
  });
  assert.equal(early.state, S.S1_SELF, 'turnCount < 3 时不应推进');

  const moved = stateMachine.nextState({
    state: S.S1_SELF,
    turnCount: 3,
    maxTurns: 15,
    fields: fieldsOf(['display_name', 'gender', 'city', 'occupation', 'height_cm'])
  });
  assert.equal(moved.state, S.S2_EXPECT);
  assert.equal(moved.reason, 'self_done');
});

test('收敛判定：9 项 + 姓名 + 性别 + 主体 3 项 + 期望信息', () => {
  const near = fieldsOf([
    'display_name', 'gender', 'city', 'occupation', 'height_cm',
    'education_level', 'wants_kids', 'relationship_status'
  ]);
  assert.equal(stateMachine.isConverged(near), false, '8 项未达收敛线');

  const full = fieldsOf([
    'display_name', 'gender', 'city', 'occupation', 'height_cm',
    'education_level', 'wants_kids', 'relationship_status', 'gender_preference'
  ]);
  assert.equal(stateMachine.isConverged(full), true);

  const noExpect = fieldsOf([
    'display_name', 'gender', 'city', 'occupation', 'height_cm',
    'education_level', 'wants_kids', 'relationship_status', 'birth_date'
  ]);
  assert.equal(stateMachine.isConverged(noExpect), false, '没有任何期望信息不应收敛');
});

test('S2：覆盖期望信息且轮次到位后进 S3', () => {
  const r = stateMachine.nextState({
    state: S.S2_EXPECT,
    turnCount: 4,
    maxTurns: 15,
    fields: fieldsOf(['display_name', 'gender', 'city', 'occupation', 'gender_preference'])
  });
  assert.equal(r.state, S.S3_GAPS);
  assert.equal(r.reason, 'expect_done');
});

test('S3：信息过少时不凭缺口轮数交卷', () => {
  const r = stateMachine.nextState({
    state: S.S3_GAPS,
    turnCount: 12,
    maxTurns: 15,
    gapTurns: POLICY.GAP_TURNS_MAX,
    fields: fieldsOf(['display_name', 'gender', 'city', 'occupation'])
  });
  assert.equal(r.state, S.S3_GAPS);
  assert.equal(r.reason, 'need_gaps');
});

test('S3：gap 轮数到位且已答 >= 6 时进 S4（不占满 15 轮）', () => {
  const r = stateMachine.nextState({
    state: S.S3_GAPS,
    turnCount: 12,
    maxTurns: 15,
    gapTurns: POLICY.GAP_TURNS_MAX,
    fields: fieldsOf(['display_name', 'gender', 'city', 'occupation', 'height_cm', 'education_level'])
  });
  assert.equal(r.state, S.S4_CONFIRM);
  assert.equal(r.reason, 'gaps_done');
  assert.equal(r.forced, false);
});

test('15 轮硬上限：任意非终态强制收敛到 S4', () => {
  for (const state of [S.S0_OPENING, S.S1_SELF, S.S2_EXPECT, S.S3_GAPS]) {
    const r = stateMachine.nextState({ state, turnCount: 15, maxTurns: 15, fields: fieldsOf([]) });
    assert.equal(r.state, S.S4_CONFIRM, `${state} 应在第 15 轮强制收敛`);
    assert.equal(r.forced, true);
    assert.equal(r.reason, 'max_turns');
  }
  assert.equal(POLICY.GAP_TURNS_MIN_ANSWERED <= constants.LIMITS.ONBOARDING_MIN_ANSWERED, true);
});

test('S4 等确认、终态不动', () => {
  const atConfirm = stateMachine.nextState({ state: S.S4_CONFIRM, turnCount: 3, maxTurns: 15, fields: fieldsOf([]) });
  assert.equal(atConfirm.state, S.S4_CONFIRM);
  assert.equal(atConfirm.reason, 'await_confirm');

  const terminal = stateMachine.nextState({ state: S.S5_POOL_ELIGIBLE, turnCount: 3, maxTurns: 15, fields: fieldsOf([]) });
  assert.equal(terminal.state, S.S5_POOL_ELIGIBLE);
  assert.equal(terminal.reason, 'terminal');
});
