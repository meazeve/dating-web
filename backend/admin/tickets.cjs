'use strict';

// 客服工单状态机（纯函数）。与 supabase/p3_admin/001_admin.sql 的
// private.p3_ticket_guard() 保持一致：
//
//   open          -> in_progress | resolved | closed
//   in_progress   -> waiting_user | resolved | closed
//   waiting_user  -> in_progress | resolved | closed
//   resolved      -> in_progress（重开）| closed
//   closed        -> 终态
//
// 这里的校验是**第一道**；数据库触发器是第二道。两道都在，非法转换一定被拒。

const STATES = ['open', 'in_progress', 'waiting_user', 'resolved', 'closed'];

const ALLOWED = {
  open: ['in_progress', 'resolved', 'closed'],
  in_progress: ['waiting_user', 'resolved', 'closed'],
  waiting_user: ['in_progress', 'resolved', 'closed'],
  resolved: ['in_progress', 'closed'],
  closed: [],
};

const PRIORITIES = ['low', 'normal', 'high', 'urgent'];

function isState(value) {
  return typeof value === 'string' && STATES.includes(value);
}

function allowedNext(from) {
  return isState(from) ? ALLOWED[from].slice() : [];
}

function checkTransition(from, to) {
  if (!isState(from)) return { ok: false, code: 'unknown_state', message: '当前状态无法识别' };
  if (!isState(to)) return { ok: false, code: 'unknown_state', message: '目标状态无法识别' };
  if (!ALLOWED[from].includes(to)) {
    return { ok: false, code: 'illegal_transition', message: `不允许从 ${from} 转换到 ${to}` };
  }
  return { ok: true };
}

module.exports = { STATES, ALLOWED, PRIORITIES, isState, allowedNext, checkTransition };
