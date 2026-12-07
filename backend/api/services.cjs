'use strict';

/**
 * 路由共用服务（Lane D）
 * 业务授权集中在这里：参与者判定、投影、通知、审计、分页。
 */

const {
  ENTRY_FIELDS,
  FIELD_KEYS,
  MATCH_TERMINAL_STATUSES,
  MATCH_STATUSES,
  deriveAgeBand
} = require('../core/constants.cjs');
const { ApiError } = require('./errors.cjs');
const { sanitizePeerProjection } = require('./projection.cjs');
const { parseLimit, parseCursor, queryValue } = require('./validate.cjs');

const PUBLISHED_STATUSES = Object.freeze([
  MATCH_STATUSES.AWAITING_DECISION,
  MATCH_STATUSES.MUTUAL_YES,
  MATCH_STATUSES.DECLINED,
  MATCH_STATUSES.EXPIRED,
  MATCH_STATUSES.CANCELLED,
  MATCH_STATUSES.COMPLETED
]);

function pick(obj, ...keys) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

function isParticipant(match, userId) {
  return Boolean(match) && (pick(match, 'userA', 'user_a') === userId || pick(match, 'userB', 'user_b') === userId);
}

function peerIdOf(match, userId) {
  return pick(match, 'userA', 'user_a') === userId
    ? pick(match, 'userB', 'user_b')
    : pick(match, 'userA', 'user_a');
}

function isPublished(match) {
  return PUBLISHED_STATUSES.includes(pick(match, 'status'));
}

function isTerminal(match) {
  return MATCH_TERMINAL_STATUSES.includes(pick(match, 'status'));
}

async function getMatchOr404(repos, matchId) {
  const match = await repos.matching.getMatch(matchId);
  if (!match) throw new ApiError('NOT_FOUND', '匹配不存在');
  return match;
}

/** 非参与者一律 404（不暴露"存在但无权"）。 */
function assertParticipant(match, userId) {
  if (!isParticipant(match, userId)) throw new ApiError('NOT_FOUND', '匹配不存在');
}

async function peerProjection(repos, viewerId, targetUserId, stage) {
  if (!targetUserId) return null;
  let projection = null;
  try {
    projection = await repos.profiles.getProjection({ viewerId, targetUserId, stage });
  } catch (error) {
    // 仓储在「尚未表态 / 尚未互相接受 / 无可见匹配」时抛 NOT_FOUND/CONFLICT/FORBIDDEN；
    // 对调用方统一等价于「暂无可见投影」，而不是 500（契约 §5.1 渐进揭示）。
    if (error && (error.code === 'NOT_FOUND' || error.code === 'CONFLICT' || error.code === 'FORBIDDEN')) {
      return null;
    }
    throw error;
  }
  if (!projection) return null;
  return sanitizePeerProjection(projection, { revealed: stage === 'after_mutual' });
}

// ---------------- 决策辅助（decisionSupport）投影 ----------------
/**
 * 引擎侧已经做过一次校验/打码；这里是 API 侧的第二道防线：
 *  - 只把「关于对方」的推测给到当前 viewer（subject !== viewerSide），includeAll（特权视角）才全给；
 *  - 权衡提示双方都可见，原样保留（只做类型兜底与条数上限）；
 *  - 不新增加分/百分比/内部权重，任何未知字段一律丢弃，notFact 强制 true。
 */

const DECISION_SUPPORT_VERSION = 1;
// 与引擎 DISCLAIMER 保持一致；raw 缺失时兜底，避免前端拿到空提示。
const DECISION_SUPPORT_DISCLAIMER = '以下是 AI 依据分身对话的推测，不是事实，仅供你本人判断，不影响是否见面。';
const DECISION_SUPPORT_MAX_INFERENCES = 3;
const DECISION_SUPPORT_MAX_TRADEOFFS = 3;
const DECISION_SUPPORT_MAX_EVIDENCE = 3;
const DECISION_SUPPORT_MAX_CRITERIA_IDS = 5;
const DECISION_SUPPORT_LABEL_CHARS = 20;
const DECISION_SUPPORT_TEXT_CHARS = 140;
const DECISION_SUPPORT_SUBJECTS = Object.freeze(['a', 'b']);
const DECISION_SUPPORT_SPEAKERS = Object.freeze(['a_agent', 'b_agent', 'moderator']);
const DECISION_SUPPORT_CONFIDENCE = Object.freeze(['low', 'medium', 'high']);
const DECISION_SUPPORT_SEVERITY = Object.freeze(['low', 'medium', 'high']);
const DECISION_SUPPORT_TYPES = Object.freeze(['conflict', 'information_gap', 'compensating_strength']);
/** 金额一律打码：用户可见文本里不出现具体数字。 */
const DECISION_SUPPORT_AMOUNT = /\d+(?:[.,]\d+)*\s*(?:元|块|万|千|k|K|w|W|RMB|rmb|人民币)/g;

function dspText(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text ? text.slice(0, max) : '';
}

function dspMaskAmounts(text) {
  return String(text).replace(DECISION_SUPPORT_AMOUNT, '**');
}

function dspIsoOrNull(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function normalizeDecisionSupportEvidence(raw) {
  const out = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (out.length >= DECISION_SUPPORT_MAX_EVIDENCE) break;
    if (!entry || typeof entry !== 'object') continue;
    if (!DECISION_SUPPORT_SPEAKERS.includes(entry.speaker)) continue;
    const round = Number(entry.round);
    if (!Number.isFinite(round) || round < 0) continue;
    const quote = dspText(entry.quote, DECISION_SUPPORT_TEXT_CHARS);
    if (!quote) continue;
    out.push({ round: Math.floor(round), speaker: entry.speaker, quote });
  }
  return out;
}

function normalizeDecisionSupportInference(item, index) {
  if (!item || typeof item !== 'object') return null;
  const subject = DECISION_SUPPORT_SUBJECTS.includes(item.subject) ? item.subject : null;
  if (!subject) return null;
  const label = dspText(item.label, DECISION_SUPPORT_LABEL_CHARS);
  const hypothesis = dspText(item.hypothesis, DECISION_SUPPORT_TEXT_CHARS);
  if (!label || !hypothesis) return null;
  // 证据不合法（缺 round/speaker/quote）的条目直接丢；一条都不剩就要丢掉整条推断。
  const evidence = normalizeDecisionSupportEvidence(item.evidence);
  if (!evidence.length) return null;
  const sensitivity = item.sensitivity === 'high' ? 'high' : 'normal';
  return {
    id: dspText(item.id, 32) || 'inf_' + (index + 1),
    subject,
    label,
    hypothesis: dspMaskAmounts(hypothesis),
    evidence,
    confidence: DECISION_SUPPORT_CONFIDENCE.includes(item.confidence) ? item.confidence : 'low',
    sensitivity,
    // 敏感项只能提示「人自己判断」，不接受调用方把它降级为 informational。
    decisionUse: sensitivity === 'high' || item.decisionUse === 'human_review_only'
      ? 'human_review_only'
      : 'informational',
    notFact: true
  };
}

function normalizeDecisionSupportTradeoff(item, index) {
  if (!item || typeof item !== 'object') return null;
  const type = DECISION_SUPPORT_TYPES.includes(item.type) ? item.type : null;
  if (!type) return null;
  const summary = dspText(item.summary, DECISION_SUPPORT_TEXT_CHARS);
  if (!summary) return null;
  return {
    id: dspText(item.id, 32) || 'td_' + (index + 1),
    type,
    severity: DECISION_SUPPORT_SEVERITY.includes(item.severity) ? item.severity : 'low',
    summary: dspMaskAmounts(summary),
    criteriaIds: (Array.isArray(item.criteriaIds) ? item.criteriaIds : [])
      .filter(id => typeof id === 'string' && id.trim())
      .slice(0, DECISION_SUPPORT_MAX_CRITERIA_IDS),
    evidence: normalizeDecisionSupportEvidence(item.evidence),
    notFact: true
  };
}

/**
 * 把 verdict.decisionSupport 投影成「当前 viewer 可见」的形状。
 * @param {*} raw verdict.decisionSupport（可能来自旧会话，缺失或形状不符）
 * @param {{viewerSide?:'a'|'b', includeAll?:boolean}} options
 * @returns {object|null} 缺失/非对象 -> null；无 viewerSide 且非 includeAll -> null（不泄露）
 */
function projectDecisionSupport(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const includeAll = Boolean(options) && options.includeAll === true;
  const viewerSide = options && DECISION_SUPPORT_SUBJECTS.includes(options.viewerSide)
    ? options.viewerSide
    : null;
  if (!viewerSide && !includeAll) return null;

  const inferences = [];
  for (const item of Array.isArray(raw.inferences) ? raw.inferences : []) {
    if (inferences.length >= DECISION_SUPPORT_MAX_INFERENCES) break;
    const normalized = normalizeDecisionSupportInference(item, inferences.length);
    if (!normalized) continue;
    // 只展示「关于对方」的推断：subject === viewerSide 的一律不出现在此人视角里。
    if (!includeAll && normalized.subject === viewerSide) continue;
    inferences.push(normalized);
  }

  const tradeoffs = [];
  for (const item of Array.isArray(raw.tradeoffs) ? raw.tradeoffs : []) {
    if (tradeoffs.length >= DECISION_SUPPORT_MAX_TRADEOFFS) break;
    const normalized = normalizeDecisionSupportTradeoff(item, tradeoffs.length);
    if (normalized) tradeoffs.push(normalized);
  }

  return {
    version: Number.isInteger(raw.version) && raw.version > 0 ? raw.version : DECISION_SUPPORT_VERSION,
    disclaimer: dspText(raw.disclaimer, 200) || DECISION_SUPPORT_DISCLAIMER,
    source: raw.source === 'llm' ? 'llm' : 'heuristic',
    generatedAt: dspIsoOrNull(raw.generatedAt),
    viewerSide,
    inferences,
    tradeoffs
  };
}

async function dialogueSummary(repos, matchId, options = {}) {
  if (!repos.dialogue || typeof repos.dialogue.getSession !== 'function') return null;
  const session = await repos.dialogue.getSession(matchId);
  if (!session) return null;
  const verdict = session.verdict || null;
  const side = options.viewerSide === 'a' || options.viewerSide === 'b' ? options.viewerSide : null;
  const consent = verdict && verdict.agentConsent && typeof verdict.agentConsent === 'object'
    ? verdict.agentConsent
    : null;
  const mutual = Boolean(consent && consent.mutual === true);
  // 私有思考只投影本人一侧；对方思考与双方同意理由不出现。
  const thinking = side && verdict && verdict.privateThinking && Array.isArray(verdict.privateThinking[side])
    ? verdict.privateThinking[side]
      .map(item => ({
        round: item && Number.isFinite(Number(item.round)) ? Number(item.round) : null,
        text: item && typeof item.text === 'string' ? item.text : ''
      }))
      .filter(item => item.text)
    : [];
  return {
    status: pick(session, 'status') || 'pending',
    rounds: pick(session, 'roundCount', 'round_count') || 0,
    summary: mutual && verdict && typeof verdict.summary === 'string' ? verdict.summary : null,
    // 只有双方分身都同意时，红娘才总结；对外只给「是否双向同意 + 我这一侧是否同意」。
    agentConsent: consent ? { mutual, mine: side ? consent[side] === true : null } : null,
    thinking,
    // 结论三选一（invest=投 / pass=不投 / conditional=满足条件才考虑）；旧会话没有该字段时是 null。
    recommendation: verdict && typeof verdict.recommendation === 'string' ? verdict.recommendation : null,
    conditions: verdict && Array.isArray(verdict.conditions)
      ? verdict.conditions.filter(item => typeof item === 'string' && item.trim()).slice(0, 3)
      : [],
    // 理由卡 / 判据结论（只暴露结论，不暴露对话原始打分与内部权重）。
    reasons: verdict && Array.isArray(verdict.reasons)
      ? verdict.reasons.map(item => ({
        kind: item && item.kind ? String(item.kind) : 'criterion',
        text: item && typeof item.text === 'string' ? item.text : ''
      })).filter(item => item.text)
      : [],
    criteria: verdict && Array.isArray(verdict.criteria)
      ? verdict.criteria.map(item => ({
        id: item && item.id ? String(item.id) : null,
        result: item && item.result ? String(item.result) : 'unknown'
      }))
      : [],
    // 旧会话没有该字段时是 null（不是 500，也不伪造内容）。
    decisionSupport: projectDecisionSupport(
      verdict && typeof verdict === 'object' ? verdict.decisionSupport : null,
      { viewerSide: options.viewerSide, includeAll: options.includeAll === true }
    )
  };
}

async function dateSummary(repos, matchId) {
  const date = await repos.dates.getByMatch(matchId);
  if (!date) return null;
  return { id: pick(date, 'id'), status: pick(date, 'status') };
}

async function buildMatchSummary({ repos, match, viewerId }) {
  const peerId = peerIdOf(match, viewerId);
  const terminal = isTerminal(match);
  const decisions = await repos.matching.getDecisions(match.id);
  const mine = decisions.find(decision => pick(decision, 'userId', 'user_id') === viewerId);
  const peerDecision = decisions.find(decision => pick(decision, 'userId', 'user_id') === peerId);
  const myDecision = mine ? pick(mine, 'decision') : 'pending';
  const peerVisible = terminal || myDecision !== 'pending';
  const revealed = pick(match, 'status') !== MATCH_STATUSES.AWAITING_DECISION;
  const peer = await peerProjection(repos, viewerId, peerId, revealed ? 'after_mutual' : 'match_card');
  // 非参与者（admin/ops 列表）没有「对方」概念，viewerSide 留空 -> decisionSupport 为 null。
  const viewerSide = isParticipant(match, viewerId)
    ? (pick(match, 'userA', 'user_a') === viewerId ? 'a' : 'b')
    : null;
  const dialogue = await dialogueSummary(repos, match.id, { viewerSide, includeAll: false });
  const date = await dateSummary(repos, match.id);
  return {
    id: match.id,
    status: pick(match, 'status'),
    createdAt: pick(match, 'createdAt', 'created_at') || null,
    publishedAt: pick(match, 'publishedAt', 'published_at') || null,
    decisionDueAt: pick(match, 'decisionDueAt', 'decision_due_at') || null,
    peer,
    myDecision,
    peerDecision: peerVisible ? (peerDecision ? pick(peerDecision, 'decision') : 'pending') : null,
    score: pick(match, 'score') === undefined ? null : pick(match, 'score'),
    reasons: Array.isArray(match.reasons) ? match.reasons : [],
    dialogue,
    date
  };
}

async function buildDateView({ repos, date, viewerId, withPeer }) {
  const view = {
    id: pick(date, 'id'),
    matchId: pick(date, 'matchId', 'match_id'),
    status: pick(date, 'status'),
    proposerId: pick(date, 'proposerId', 'proposer_id') || null,
    proposals: Array.isArray(date.proposals)
      ? date.proposals.map(proposal => ({
        id: pick(proposal, 'id'),
        startAt: pick(proposal, 'startAt', 'start_at'),
        endAt: pick(proposal, 'endAt', 'end_at'),
        timezone: pick(proposal, 'timezone') || 'Asia/Shanghai',
        place: proposal.place || {
          name: pick(proposal, 'placeName', 'place_name'),
          area: pick(proposal, 'placeArea', 'place_area'),
          note: pick(proposal, 'placeNote', 'place_note') || null
        },
        status: pick(proposal, 'status')
      }))
      : [],
    selectedProposalId: pick(date, 'selectedProposalId', 'selected_proposal_id') || null,
    note: pick(date, 'note') || null,
    completionNote: pick(date, 'completionNote', 'completion_note') || null,
    createdAt: pick(date, 'createdAt', 'created_at') || null,
    confirmedAt: pick(date, 'confirmedAt', 'confirmed_at') || null,
    completedAt: pick(date, 'completedAt', 'completed_at') || null,
    cancelledAt: pick(date, 'cancelledAt', 'cancelled_at') || null,
    cancelReason: pick(date, 'cancelReason', 'cancel_reason') || null
  };
  if (withPeer) {
    const match = await getMatchOr404(repos, view.matchId);
    view.peer = await peerProjection(repos, viewerId, peerIdOf(match, viewerId), 'match_card');
  }
  return view;
}

/** 开始时间（选中方案优先），用于 complete/checkin 的时间判定。 */
function resolveDateStart(date) {
  const proposals = Array.isArray(date.proposals) ? date.proposals : [];
  const selectedId = pick(date, 'selectedProposalId', 'selected_proposal_id');
  const selected = proposals.find(proposal => pick(proposal, 'id') === selectedId);
  const startAt = pick(selected || date, 'startAt', 'start_at');
  if (!startAt) return null;
  const parsed = new Date(startAt);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function notify(repos, logger, payload) {
  if (!repos.notifications || typeof repos.notifications.create !== 'function') return null;
  try {
    return await repos.notifications.create(payload);
  } catch (error) {
    logger.warn('通知写入失败', { type: payload && payload.type });
    return null;
  }
}

async function audit(repos, logger, payload) {
  if (!repos.audit || typeof repos.audit.write !== 'function') return null;
  try {
    return await repos.audit.write(payload);
  } catch (error) {
    logger.warn('审计写入失败', { action: payload && payload.action });
    return null;
  }
}

/** 给 ops/admin 发通知（PENDING_CONTRACT: RepositorySet 无 listOps）。 */
async function notifyModerators(repos, logger, payload) {
  if (!repos.users || typeof repos.users.listOps !== 'function') return 0;
  let ops = [];
  try {
    ops = await repos.users.listOps();
  } catch {
    return 0;
  }
  let count = 0;
  for (const user of ops || []) {
    const userId = pick(user, 'userId', 'user_id', 'id');
    if (!userId) continue;
    await notify(repos, logger, Object.assign({}, payload, { userId }));
    count += 1;
  }
  return count;
}

/**
 * 12 字段 key -> 仓储列名（camelCase）。
 * PENDING_CONTRACT: RepositorySet 未规定 Profile 内部形状，Lane A memory 返回扁平列；
 * 这里统一投影成契约 §9.1 的 Profile（fields/derived/admission）形状，两种仓储都能用。
 */
const PROFILE_FIELD_COLUMNS = Object.freeze({
  display_name: 'displayName',
  gender: 'gender',
  birth_date: 'birthDate',
  city: 'city',
  height_cm: 'heightCm',
  education_level: 'educationLevel',
  occupation: 'occupation',
  relationship_status: 'relationshipStatus',
  wants_kids: 'wantsKids',
  bio_text: 'bioText',
  expect_text: 'expectText',
  gender_preference: 'genderPreference'
});

/** 轻量入池字段与 onboarding 确认门共用同一份常量（backend/core/constants.cjs 的 ENTRY_FIELDS）。 */
const ENTRY_FIELD_KEYS = ENTRY_FIELDS;

/** supabase/p2_onboarding/001_onboarding.sql 的 admission_reason 词表（'pass' 由 eligible 决定，不在此列）。 */
const ADMISSION_REASONS = Object.freeze([
  'term_not_accepted',
  'field_set_unconfirmed',
  'admission_rule_unconfirmed',
  'all_unknown',
  'insufficient_fields',
  'low_confidence_gates'
]);

/** 真答案才算 answered：空串/空数组/缺值一律不算。 */
function isFieldAnswered(entry) {
  if (!entry || entry.status !== 'answered') return false;
  const value = entry.value;
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** 已是 fields 形状则原样补齐；扁平仓储行则按列名转换。 */
function normalizeOwnProfile(raw, userId, now) {
  const time = now instanceof Date ? now : new Date();
  if (!raw) {
    const fields = Object.create(null);
    for (const key of FIELD_KEYS) fields[key] = { status: 'unknown' };
    return {
      userId,
      version: 1,
      onboardingCompleted: false,
      fields,
      derived: { ageBand: null },
      tags: [],
      photos: [],
      admission: { eligible: false, reason: 'all_unknown', reviewStatus: 'not_required' },
      updatedAt: null
    };
  }
  const isStateShape = raw.fields && typeof raw.fields === 'object';
  let fields;
  if (isStateShape) {
    fields = raw.fields;
  } else {
    fields = Object.create(null);
    for (const key of FIELD_KEYS) {
      const column = PROFILE_FIELD_COLUMNS[key];
      const value = raw[column];
      const empty = value === undefined || value === null || value === ''
        || (Array.isArray(value) && value.length === 0);
      fields[key] = empty ? { status: 'unknown' } : { status: 'answered', value };
    }
  }
  const completed = Boolean(raw.onboardingCompleted);
  const ageBand = (raw.derived && raw.derived.ageBand)
    || raw.ageBand
    || deriveAgeBand(raw.birthDate || (fields.birth_date && fields.birth_date.value), time);
  // 轻量入池：onboardingCompleted 或 5 项基础字段齐 → eligible（不需要确认按钮、不要求走完 AI 对话）。
  // hard_gate 置信度检查仍然只在确认交易里生效，这里不做置信度判定。
  const rawAdmission = raw.admission && typeof raw.admission === 'object' ? raw.admission : null;
  const entryComplete = ENTRY_FIELD_KEYS.every(key => isFieldAnswered(fields[key]));
  const eligible = completed
    || entryComplete
    || Boolean(rawAdmission && rawAdmission.eligible);
  const anyAnswered = FIELD_KEYS.some(key => isFieldAnswered(fields[key]));
  let admissionReason = 'pass';
  if (!eligible) {
    const knownReason = rawAdmission && ADMISSION_REASONS.includes(rawAdmission.reason)
      ? rawAdmission.reason
      : null;
    admissionReason = knownReason || (anyAnswered ? 'insufficient_fields' : 'all_unknown');
  }
  return {
    userId: raw.userId || userId,
    version: raw.version || raw.profileVersion || 1,
    onboardingCompleted: completed,
    fields,
    derived: { ageBand: ageBand || null },
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    photos: Array.isArray(raw.photos) ? raw.photos : [],
    admission: {
      eligible,
      reason: admissionReason,
      reviewStatus: (rawAdmission && rawAdmission.reviewStatus) || 'not_required'
    },
    updatedAt: pick(raw, 'updatedAt', 'updated_at') || null
  };
}

/**
 * PUT /api/profile 的 fields（{status,value}）转成仓储写入值（answered -> value，其余 -> null）。
 * 契约 §10.2 只写「fields」，Lane A 实现按原始值接收。
 */
function toRepoFieldValues(entries) {
  const out = Object.create(null);
  for (const [key, entry] of Object.entries(entries || {})) {
    out[key] = entry && entry.status === 'answered' ? entry.value : null;
  }
  return out;
}

const DATE_SCOPE_STATUSES = Object.freeze({
  completed: ['completed', 'no_show'],
  cancelled: ['cancelled', 'expired']
});

/**
 * GET /api/dates 的 scope 与仓储 scope 适配：
 * 契约 scope=upcoming|completed|cancelled；Lane A 仓储用 upcoming|past。
 */
async function listDatesCompat(repos, { userId, scope, limit, cursor }) {
  const repoScope = DATE_SCOPE_STATUSES[scope] ? 'past' : scope;
  const result = await repos.dates.listDates({ userId, scope: repoScope, limit, cursor });
  if (!DATE_SCOPE_STATUSES[scope]) return result;
  const allowed = DATE_SCOPE_STATUSES[scope];
  return {
    items: (result.items || []).filter(date => allowed.includes(pick(date, 'status'))),
    nextCursor: result.nextCursor || null
  };
}

function pagination(query) {
  return {
    limit: parseLimit(queryValue(query, 'limit'), 20),
    cursor: parseCursor(queryValue(query, 'cursor'))
  };
}

function notImplemented(what) {
  return new ApiError('NOT_IMPLEMENTED', what + '尚未实现');
}

async function requireConsents(ctx, types) {
  if (ctx.safety && typeof ctx.safety.assertConsents === 'function') {
    await ctx.safety.assertConsents({ userId: ctx.userId, types });
    return;
  }
  for (const type of types) {
    const rows = await ctx.repos.consents.list(ctx.userId);
    const granted = (rows || []).some(row => row.type === type && row.granted !== false && !row.revokedAt);
    if (!granted) throw new ApiError('CONSENT_REQUIRED', '缺少必要授权', { missing: [type] });
  }
}

module.exports = {
  PUBLISHED_STATUSES,
  pick,
  isParticipant,
  peerIdOf,
  isPublished,
  isTerminal,
  getMatchOr404,
  assertParticipant,
  peerProjection,
  projectDecisionSupport,
  dialogueSummary,
  dateSummary,
  buildMatchSummary,
  buildDateView,
  resolveDateStart,
  notify,
  audit,
  notifyModerators,
  pagination,
  notImplemented,
  requireConsents,
  normalizeOwnProfile,
  toRepoFieldValues,
  listDatesCompat,
  ENTRY_FIELD_KEYS
};
