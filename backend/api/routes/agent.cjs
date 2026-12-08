'use strict';

/**
 * 路由：我的分身（近期记忆 / 指令 / 知识库）
 * 第一期只做可用优先：记忆可查改删，指令可读写，知识库先收文本摘要与文件登记。
 */

const { ApiError } = require('../errors.cjs');
const { assertEnum, assertString, assertUuid } = require('../validate.cjs');

const MEMORY_SOURCES = ['user', 'dialogue', 'onboarding'];
const KNOWLEDGE_KINDS = ['text', 'image', 'document'];
const KNOWLEDGE_STATUSES = ['parsed', 'received', 'pending_parse'];

function requireAgent(ctx) {
  if (!ctx.repos || !ctx.repos.agent) {
    throw new ApiError('UPSTREAM_DB', '分身存储暂不可用', { field: 'agent' });
  }
  return ctx.repos.agent;
}

async function listMemories(ctx) {
  const result = await requireAgent(ctx).listMemories({ userId: ctx.userId, limit: 50 });
  return { items: result.items, nextCursor: result.nextCursor || null };
}

async function createMemory(ctx) {
  const body = ctx.body || {};
  const text = assertString(body.text, 'text', { min: 1, max: 500 });
  const source = body.source === undefined ? 'user' : assertEnum(body.source, MEMORY_SOURCES, 'source');
  const memory = await requireAgent(ctx).createMemory({ userId: ctx.userId, text, source });
  return { memory };
}

async function updateMemory(ctx) {
  const body = ctx.body || {};
  const id = assertUuid(ctx.params.id, 'id');
  const text = assertString(body.text, 'text', { min: 1, max: 500 });
  const memory = await requireAgent(ctx).updateMemory({ userId: ctx.userId, id, text });
  return { memory };
}

async function deleteMemory(ctx) {
  const id = assertUuid(ctx.params.id, 'id');
  const result = await requireAgent(ctx).deleteMemory({ userId: ctx.userId, id });
  return { removed: result.removed };
}

async function getInstruction(ctx) {
  const instruction = await requireAgent(ctx).getInstruction({ userId: ctx.userId });
  return { instruction: instruction || { userId: ctx.userId, text: '', updatedAt: null } };
}

async function putInstruction(ctx) {
  const body = ctx.body || {};
  const text = assertString(body.text === undefined ? '' : body.text, 'text', { min: 0, max: 2000 });
  const instruction = await requireAgent(ctx).setInstruction({ userId: ctx.userId, text });
  return { instruction };
}

async function listKnowledge(ctx) {
  const result = await requireAgent(ctx).listKnowledge({ userId: ctx.userId, limit: 50 });
  return { items: result.items, nextCursor: result.nextCursor || null };
}

async function createKnowledge(ctx) {
  const body = ctx.body || {};
  const name = assertString(body.name, 'name', { min: 1, max: 120 });
  const kind = assertEnum(body.kind, KNOWLEDGE_KINDS, 'kind');
  const status = body.status === undefined ? defaultStatus(kind) : assertEnum(body.status, KNOWLEDGE_STATUSES, 'status');
  const excerpt = body.excerpt === undefined || body.excerpt === null
    ? null
    : assertString(body.excerpt, 'excerpt', { min: 0, max: 1200 });
  let sizeBytes = null;
  if (body.sizeBytes !== undefined && body.sizeBytes !== null) {
    const value = Number(body.sizeBytes);
    if (!Number.isFinite(value) || value < 0 || value > 10 * 1024 * 1024) {
      throw new ApiError('VALIDATION_ERROR', 'sizeBytes 必须在 0..10MB 之间', { field: 'sizeBytes' });
    }
    sizeBytes = Math.round(value);
  }
  const item = await requireAgent(ctx).createKnowledge({
    userId: ctx.userId, name, kind, status, excerpt, sizeBytes
  });
  return { item };
}

async function deleteKnowledge(ctx) {
  const id = assertUuid(ctx.params.id, 'id');
  const result = await requireAgent(ctx).deleteKnowledge({ userId: ctx.userId, id });
  return { removed: result.removed };
}

function defaultStatus(kind) {
  if (kind === 'text') return 'parsed';
  if (kind === 'image') return 'received';
  return 'pending_parse';
}

// ---- 分身对话（资料收集归档 + 配对缺资料回问） ----

const ACTIVE_ONBOARDING_STATES = ['S0_opening', 'S1_self', 'S2_expect', 'S3_gaps', 'S4_confirm'];

function onboardingSummary(session) {
  return {
    id: session.id,
    kind: 'onboarding',
    matchId: null,
    title: '资料收集',
    status: session.completedAt ? 'closed' : 'open',
    state: session.state,
    updatedAt: session.completedAt || session.startedAt || session.createdAt || null,
    lastMessage: null
  };
}

async function listThreads(ctx) {
  const agent = requireAgent(ctx);
  const items = [];
  if (ctx.repos.onboarding && typeof ctx.repos.onboarding.listSessions === 'function') {
    try {
      const sessions = await ctx.repos.onboarding.listSessions({ userId: ctx.userId, limit: 10 });
      for (const session of sessions || []) {
        // 只点开、一句话都没回过（turn_count=0）的资料收集不进记录
        if (!(Number(session.turnCount) > 0)) continue;
        items.push(onboardingSummary(session));
      }
    } catch (error) {
      ctx.logger && ctx.logger.warn && ctx.logger.warn('agent.threads_onboarding_failed', { code: error && error.code });
    }
  }
  if (typeof agent.listThreads === 'function') {
    const threads = await agent.listThreads({ userId: ctx.userId, limit: 30 });
    for (const thread of threads.items || []) {
      // pendingReply：分身问过但本人还没回；详情卡片仍可用，记录列表不展示。
      items.push({ ...thread, kind: 'match', pendingReply: !thread.hasOwnerReply });
    }
  }
  items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return { items };
}

async function getThread(ctx) {
  const threadId = assertUuid(ctx.params.id, 'id');
  const result = await requireAgent(ctx).getThread({ userId: ctx.userId, threadId });
  return result;
}

async function getOnboardingThread(ctx) {
  const sessionId = assertUuid(ctx.params.id, 'id');
  if (!ctx.repos.onboarding || typeof ctx.repos.onboarding.getSession !== 'function') {
    throw new ApiError('UPSTREAM_DB', '资料收集记录暂不可用', { field: 'onboarding' });
  }
  const bundle = await ctx.repos.onboarding.getSession({ userId: ctx.userId, sessionId });
  const session = bundle.session || {};
  return {
    thread: {
      id: session.id,
      kind: 'onboarding',
      matchId: null,
      title: '资料收集',
      status: ACTIVE_ONBOARDING_STATES.includes(session.state) ? 'open' : 'closed',
      state: session.state || null,
      updatedAt: session.completedAt || session.startedAt || session.createdAt || null
    },
    messages: (bundle.messages || []).map((message) => ({
      id: String(message.id),
      threadId: session.id,
      role: message.role === 'user' ? 'owner' : 'agent',
      content: message.content,
      meta: null,
      createdAt: message.createdAt || null
    }))
  };
}

async function replyThread(ctx) {
  const agent = requireAgent(ctx);
  const threadId = assertUuid(ctx.params.id, 'id');
  const body = ctx.body || {};
  const content = assertString(body.content, 'content', { min: 1, max: 500 });
  const message = await agent.appendThreadMessage({
    userId: ctx.userId, threadId, role: 'owner', content
  });

  // 回应自动进入分身记忆：下一次配对即可参考；记忆失败不影响回复本身。
  let memory = null;
  let thread = null;
  try {
    const detail = await agent.getThread({ userId: ctx.userId, threadId });
    thread = detail.thread || null;
    const lastAgent = [...(detail.messages || [])].reverse()
      .find((item) => item.role === 'agent' && item.meta && Array.isArray(item.meta.topics) && item.meta.topics.length);
    const topic = lastAgent ? String(lastAgent.meta.topics[0]).slice(0, 40) : '';
    const text = (topic ? `「${topic}」${content}` : content).slice(0, 500);
    memory = await agent.createMemory({ userId: ctx.userId, text, source: 'dialogue' });
  } catch (error) {
    ctx.logger && ctx.logger.warn && ctx.logger.warn('agent.thread_memory_failed', { code: error && error.code });
  }

  // 因缺资料暂停的配对：本人回话（含「这点不回答」）即续跑黑箱对话，后台执行不挡回复。
  scheduleResume(ctx, thread);
  return { message, memory };
}

const resumeInFlight = new Set();

function scheduleResume(ctx, thread) {
  const matching = ctx.engines && ctx.engines.matching;
  if (!matching || typeof matching.resumePaused !== 'function') return;
  const matchId = thread && thread.matchId;
  if (!matchId) return;
  if (thread.origin && thread.origin !== 'match') return;
  if (resumeInFlight.has(matchId)) return;
  resumeInFlight.add(matchId);
  setImmediate(() => {
    Promise.resolve()
      .then(() => matching.resumePaused({ matchId }))
      .catch((error) => {
        ctx.logger && ctx.logger.warn && ctx.logger.warn('agent.resume_paused_failed', {
          matchId, code: error && error.code
        });
      })
      .finally(() => resumeInFlight.delete(matchId));
  });
}

async function closeThread(ctx) {
  const threadId = assertUuid(ctx.params.id, 'id');
  const thread = await requireAgent(ctx).closeThread({ userId: ctx.userId, threadId });
  return { thread };
}

async function deleteThread(ctx) {
  const threadId = assertUuid(ctx.params.id, 'id');
  const result = await requireAgent(ctx).deleteThreads({ userId: ctx.userId, ids: [threadId] });
  if (!result.removed) throw new ApiError('NOT_FOUND', '对话记录不存在');
  return { removed: result.removed };
}

async function deleteThreads(ctx) {
  const body = ctx.body || {};
  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    throw new ApiError('VALIDATION_ERROR', 'ids 不能为空', { field: 'ids' });
  }
  if (body.ids.length > 50) {
    throw new ApiError('VALIDATION_ERROR', '一次最多删除 50 条', { field: 'ids' });
  }
  const ids = [...new Set(body.ids.map((id, index) => assertUuid(id, `ids[${index}]`)))];
  const result = await requireAgent(ctx).deleteThreads({ userId: ctx.userId, ids });
  return { removed: result.removed };
}

module.exports = {
  listMemories,
  createMemory,
  updateMemory,
  deleteMemory,
  getInstruction,
  putInstruction,
  listKnowledge,
  createKnowledge,
  deleteKnowledge,
  listThreads,
  getThread,
  getOnboardingThread,
  replyThread,
  closeThread,
  deleteThread,
  deleteThreads
};
