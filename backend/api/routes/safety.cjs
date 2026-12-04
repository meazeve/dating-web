'use strict';

/**
 * 路由：安全（举报 / 拉黑 / 签到）
 * 契约：MVP_CONTRACT.md §9.9
 */

const { CHECKIN_STATUSES, REPORT_REASONS } = require('../../core/constants.cjs');
const { ApiError } = require('../errors.cjs');
const {
  assertEnum,
  assertString,
  assertUuid,
  assertReportReason
} = require('../validate.cjs');

async function createReport(ctx) {
  const body = ctx.body || {};
  const targetUserId = assertUuid(body.targetUserId, 'targetUserId');
  const matchId = body.matchId === undefined || body.matchId === null ? null : assertUuid(body.matchId, 'matchId');
  const dateId = body.dateId === undefined || body.dateId === null ? null : assertUuid(body.dateId, 'dateId');
  const reason = assertReportReason(body.reason);
  const detail = body.detail === undefined || body.detail === null
    ? ''
    : assertString(body.detail, 'detail', { min: 0, max: 2000 });
  let evidence = [];
  if (body.evidence !== undefined) {
    if (!Array.isArray(body.evidence) || body.evidence.length > 50) {
      throw new ApiError('VALIDATION_ERROR', 'evidence 必须是数组，最多 50 条', { field: 'evidence' });
    }
    evidence = body.evidence.map((item, index) => assertString(item, 'evidence[' + index + ']', {
      min: 1,
      max: 200
    }));
  }
  const report = await ctx.safety.report({
    userId: ctx.userId,
    targetUserId,
    matchId,
    dateId,
    reason,
    detail,
    evidence
  });
  return { report };
}

async function createBlock(ctx) {
  const body = ctx.body || {};
  const targetUserId = assertUuid(body.targetUserId, 'targetUserId');
  const matchId = body.matchId === undefined || body.matchId === null ? null : assertUuid(body.matchId, 'matchId');
  const reason = body.reason === undefined || body.reason === null
    ? null
    : assertString(body.reason, 'reason', { min: 0, max: 500 });
  const block = await ctx.safety.block({ userId: ctx.userId, targetUserId, matchId, reason });
  return { block };
}

async function createCheckin(ctx) {
  const body = ctx.body || {};
  const dateId = assertUuid(body.dateId, 'dateId');
  const status = assertEnum(body.status, CHECKIN_STATUSES, 'status');
  const note = body.note === undefined || body.note === null
    ? null
    : assertString(body.note, 'note', { min: 0, max: 500 });
  const result = await ctx.safety.checkin({ userId: ctx.userId, dateId, status, note });
  return { checkin: result.checkin, guidance: result.guidance };
}

async function setEmergencyContact(ctx) {
  const body = ctx.body || {};
  const name = assertString(body.name, 'name', { min: 1, max: 40 });
  const phone = assertString(body.phone, 'phone', { min: 5, max: 30 });
  const relation = body.relation === undefined || body.relation === null
    ? null
    : assertString(body.relation, 'relation', { min: 0, max: 20 });
  return ctx.safety.setEmergencyContact({ userId: ctx.userId, name, phone, relation });
}

async function getEmergencyContact(ctx) {
  return ctx.safety.getEmergencyContact({ userId: ctx.userId });
}

module.exports = {
  createReport,
  createBlock,
  createCheckin,
  setEmergencyContact,
  getEmergencyContact,
  REPORT_REASONS
};
