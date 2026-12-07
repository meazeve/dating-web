'use strict';

/**
 * S0→S5 状态机（Lane B）
 * ------------------------------------------------------------------
 * 权威：docs/MVP_CONTRACT.md §4.1、supabase/p2_onboarding/001_onboarding.sql 的
 * p2_session_state_guard（只前进、终态不可复活）。
 *
 * 允许的迁移（其余一律拒绝）：
 *   S0 → S1
 *   S1 → S2 | S4
 *   S2 → S3 | S4
 *   S3 → S4
 *   任意非终态 → S4（15 轮强制收敛，契约 §4.1 明确允许）
 *   任意非终态 → abandoned
 *
 * 收敛阈值见 policy.cjs（PENDING_CONTRACT）。
 */

const constants = require('../../core/constants.cjs');
const { POLICY } = require('./policy.cjs');

const S = constants.ONBOARDING_STATES;
const ORDER = [
  S.S0_OPENING,
  S.S1_SELF,
  S.S2_EXPECT,
  S.S3_GAPS,
  S.S4_CONFIRM,
  S.S5_CONFIRMED_NOT_ELIGIBLE,
  S.S5_POOL_ELIGIBLE,
  S.ABANDONED
];

function rank(state) {
  const idx = ORDER.indexOf(state);
  return idx === -1 ? -1 : idx;
}

function isTerminal(state) {
  return constants.ONBOARDING_TERMINAL_STATES.includes(state);
}

function isActive(state) {
  return constants.ONBOARDING_ACTIVE_STATES.includes(state);
}

/** S4 可补资料，但只有 confirm 能进入终态。 */
function canAcceptMessage(state) {
  return state === S.S0_OPENING || state === S.S1_SELF || state === S.S2_EXPECT || state === S.S3_GAPS || state === S.S4_CONFIRM;
}

function isAllowedTransition(from, to) {
  if (!ORDER.includes(from) || !ORDER.includes(to)) return false;
  if (isTerminal(from)) return false;
  if (to === from) return true;
  if (to === S.ABANDONED) return true; // T7
  if (to === S.S4_CONFIRM) return true; // T5：S1/S2/S3 → S4，且 15 轮强制
  if (from === S.S0_OPENING) return to === S.S1_SELF; // 禁止 S0→S2 跳级
  if (from === S.S1_SELF) return to === S.S2_EXPECT;
  if (from === S.S2_EXPECT) return to === S.S3_GAPS;
  return false;
}

function answered(fields, key) {
  return !!(fields && fields[key] && fields[key].status === constants.FIELD_STATUSES.ANSWERED);
}

function selfCoreAnswered(fields) {
  let n = 0;
  for (const key of POLICY.SELF_CORE_FIELDS) if (answered(fields, key)) n += 1;
  return n;
}

function expectCovered(fields) {
  return answered(fields, 'expect_text') || answered(fields, 'gender_preference');
}

/**
 * 收敛判断：够不够进入确认页（不是入池判断，入池门槛见 gate.cjs）。
 * 必须 display_name + gender + 主体 ≥3 + 至少覆盖一条期望信息 + answered 总量达标。
 */
function isConverged(fields) {
  const answeredTotal = constants.FIELD_KEYS.filter(key => answered(fields, key)).length;
  if (answeredTotal < POLICY.CONVERGE_MIN_ANSWERED) return false;
  if (!answered(fields, 'display_name')) return false;
  if (!answered(fields, 'gender')) return false;
  if (selfCoreAnswered(fields) < POLICY.SELF_CORE_MIN) return false;
  return expectCovered(fields);
}

/**
 * 计算下一状态。只前进；同一轮最多前进一级（15 轮强制除外）。
 * @param {{state:string, turnCount:number, maxTurns:number, fields:object, gapTurns?:number}} input
 * @returns {{state:string, changed:boolean, reason:string, forced:boolean}}
 */
function nextState(input) {
  const state = input.state;
  const turnCount = Number.isFinite(input.turnCount) ? input.turnCount : 0;
  const maxTurns = Number.isFinite(input.maxTurns) ? input.maxTurns : constants.LIMITS.ONBOARDING_MAX_TURNS;
  const fields = input.fields || {};
  const gapTurns = Number.isFinite(input.gapTurns) ? input.gapTurns : 0;

  if (isTerminal(state)) return { state, changed: false, reason: 'terminal', forced: false };
  if (state === S.S4_CONFIRM) return { state, changed: false, reason: 'await_confirm', forced: false };

  if (turnCount >= maxTurns) {
    return { state: S.S4_CONFIRM, changed: true, reason: 'max_turns', forced: true };
  }

  const converged = isConverged(fields);

  if (state === S.S0_OPENING) {
    if (answered(fields, 'display_name') && answered(fields, 'gender')) {
      return { state: S.S1_SELF, changed: true, reason: 'opening_done', forced: false };
    }
    if (turnCount >= POLICY.ESCAPE_TURNS[S.S0_OPENING]) {
      return { state: S.S1_SELF, changed: true, reason: 'escape_turns', forced: false };
    }
    return { state, changed: false, reason: 'need_opening', forced: false };
  }

  if (state === S.S1_SELF) {
    if (converged) return { state: S.S4_CONFIRM, changed: true, reason: 'converged', forced: false };
    if (selfCoreAnswered(fields) >= POLICY.SELF_CORE_MIN && turnCount >= 3) {
      return { state: S.S2_EXPECT, changed: true, reason: 'self_done', forced: false };
    }
    if (turnCount >= POLICY.ESCAPE_TURNS[S.S1_SELF]) {
      return { state: S.S2_EXPECT, changed: true, reason: 'escape_turns', forced: false };
    }
    return { state, changed: false, reason: 'need_self', forced: false };
  }

  if (state === S.S2_EXPECT) {
    if (converged) return { state: S.S4_CONFIRM, changed: true, reason: 'converged', forced: false };
    if (expectCovered(fields) && turnCount >= 4) {
      return { state: S.S3_GAPS, changed: true, reason: 'expect_done', forced: false };
    }
    if (turnCount >= POLICY.ESCAPE_TURNS[S.S2_EXPECT]) {
      return { state: S.S3_GAPS, changed: true, reason: 'escape_turns', forced: false };
    }
    return { state, changed: false, reason: 'need_expect', forced: false };
  }

  if (state === S.S3_GAPS) {
    if (converged) return { state: S.S4_CONFIRM, changed: true, reason: 'converged', forced: false };
    const answeredTotal = constants.FIELD_KEYS.filter(key => answered(fields, key)).length;
    if (gapTurns >= POLICY.GAP_TURNS_MAX && answeredTotal >= POLICY.GAP_TURNS_MIN_ANSWERED) {
      return { state: S.S4_CONFIRM, changed: true, reason: 'gaps_done', forced: false };
    }
    // 几乎没答到东西时不再「追问 2 轮就交卷」，继续问直到 15 轮硬上限强制收敛
    return { state, changed: false, reason: 'need_gaps', forced: false };
  }

  return { state, changed: false, reason: 'unknown_state', forced: false };
}

module.exports = Object.freeze({
  STATES: S,
  ORDER,
  rank,
  isTerminal,
  isActive,
  canAcceptMessage,
  isAllowedTransition,
  isConverged,
  selfCoreAnswered,
  expectCovered,
  nextState
});
