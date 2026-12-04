'use strict';

/**
 * 路由：资料收集会话
 * 契约：MVP_CONTRACT.md §9.5
 * 业务状态机在 Lane B 的 onboarding engine；本层只做认证/授权/校验/包络。
 */

const { ApiError } = require('../errors.cjs');
const {
  assertBoolean,
  assertEnum,
  assertInteger,
  assertPlainObject,
  assertString,
  assertUuid,
  validateFieldsPayload
} = require('../validate.cjs');
const { notImplemented, audit } = require('../services.cjs');
const { ONBOARDING_MODES } = require('../../core/constants.cjs');

function engine(ctx) {
  const onboarding = ctx.engines && ctx.engines.onboarding;
  if (!onboarding) throw notImplemented('资料收集引擎');
  return onboarding;
}

async function withSessionDefaults(ctx, data) {
  if (!data || !data.session) return data;
  const maxTurns = await ctx.config.getNumber('onboarding.max_turns', 'max', 15);
  if (data.session.maxTurns === undefined) data.session.maxTurns = maxTurns;
  return data;
}

async function startSession(ctx) {
  const body = ctx.body || {};
  const forceNew = body.forceNew === undefined ? false : assertBoolean(body.forceNew, 'forceNew');
  const mode = body.mode === undefined
    ? ONBOARDING_MODES.STANDARD
    : assertEnum(body.mode, [ONBOARDING_MODES.STANDARD, ONBOARDING_MODES.DEEP], 'mode');
  const result = await engine(ctx).startSession({ userId: ctx.userId, forceNew, mode });
  const data = await withSessionDefaults(ctx, result);
  return { session: data.session, messages: data.messages || [], reused: Boolean(data.reused) };
}

async function getSession(ctx) {
  const result = await engine(ctx).getSession({ userId: ctx.userId, sessionId: ctx.params.id });
  if (!result || !result.session) throw new ApiError('NOT_FOUND', '会话不存在');
  if (result.session.userId && result.session.userId !== ctx.userId) {
    throw new ApiError('NOT_FOUND', '会话不存在');
  }
  return withSessionDefaults(ctx, result);
}

async function postMessage(ctx) {
  const body = ctx.body || {};
  const clientMessageId = assertUuid(body.clientMessageId, 'clientMessageId');
  const content = assertString(body.content, 'content', { min: 1, max: 2000 });
  const intent = body.intent === undefined || body.intent === null
    ? undefined
    : assertString(body.intent, 'intent', { min: 1, max: 40 });
  const result = await engine(ctx).postMessage({
    userId: ctx.userId,
    sessionId: ctx.params.id,
    clientMessageId,
    content,
    intent
  });
  return withSessionDefaults(ctx, result);
}

async function confirmSession(ctx) {
  const body = ctx.body || {};
  const confirmIdempotencyKey = assertUuid(body.confirmIdempotencyKey, 'confirmIdempotencyKey');
  const draftVersion = body.draftVersion === undefined
    ? undefined
    : assertInteger(body.draftVersion, 'draftVersion', 1);
  const { fields, ignored } = validateFieldsPayload(body.fields, ctx.clock(), {
    ignoreUnknown: true,
    allowEmpty: false
  });
  let openQuestions;
  if (body.openQuestions !== undefined) {
    if (!Array.isArray(body.openQuestions)) {
      throw new ApiError('VALIDATION_ERROR', 'openQuestions 必须是数组', { field: 'openQuestions' });
    }
    if (body.openQuestions.length > 20) {
      throw new ApiError('VALIDATION_ERROR', 'openQuestions 最多 20 条', { field: 'openQuestions' });
    }
    openQuestions = body.openQuestions.map((item, index) => assertString(item, 'openQuestions[' + index + ']', {
      min: 1,
      max: 200
    }));
  }
  const termsVersion = body.termsVersion === undefined || body.termsVersion === null
    ? undefined
    : assertString(body.termsVersion, 'termsVersion', { min: 1, max: 40 });

  const result = await engine(ctx).confirm({
    userId: ctx.userId,
    sessionId: ctx.params.id,
    confirmIdempotencyKey,
    draftVersion,
    fields,
    openQuestions,
    termsVersion
  });
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'onboarding.confirm',
    targetType: 'onboarding_session',
    targetId: ctx.params.id,
    meta: { admitted: Boolean(result && result.admitted), versionNo: result && result.versionNo }
  });
  return Object.assign({ ignoredFields: ignored }, result);
}

async function sessionParamsGuard(ctx) {
  assertUuid(ctx.params.id, 'id');
  assertPlainObject(ctx.body || {}, 'body');
}

module.exports = {
  startSession,
  getSession,
  postMessage,
  confirmSession,
  sessionParamsGuard
};
