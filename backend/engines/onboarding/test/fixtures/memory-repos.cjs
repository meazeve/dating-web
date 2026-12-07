'use strict';

/**
 * Lane B 测试替身：契约 §10.2 的仓储最小集（内存版）。
 * 只实现 onboarding engine 用到的部分：onboarding / consents / config / idempotency。
 * 行为刻意贴近 p2_onboarding/001_onboarding.sql：
 *   - 每用户最多一个活跃会话；
 *   - 消息 client_message_id 唯一；
 *   - confirm 幂等键唯一、draftVersion 冲突、终态不可确认、admitted/admission_reason 规则。
 *
 * 这是测试夹具，不是产品仓储实现（产品仓储归 Lane A）。
 */

const { randomUUID } = require('node:crypto');
const constants = require('../../../../core/constants.cjs');

const ACTIVE = Object.freeze([
  'S0_opening', 'S1_self', 'S2_expect', 'S3_gaps', 'S4_confirm'
]);
const TERMINAL = Object.freeze(['S5_confirmed_not_eligible', 'S5_pool_eligible', 'abandoned']);

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function fail(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra) Object.assign(error, extra);
  throw error;
}

function createMemoryRepos(options = {}) {
  const clock = options.clock && typeof options.clock.now === 'function'
    ? options.clock
    : { now: () => new Date('2026-12-04T10:00:00.000Z') };
  const now = () => clock.now();

  const db = {
    sessions: new Map(),
    messages: new Map(),
    drafts: new Map(),
    versions: new Map(),
    kbGaps: [],
    consents: new Map(),
    idempotency: new Map(),
    seq: 1
  };

  const config = new Map(Object.entries(options.config || {}));
  const counters = { appendMessage: 0, confirm: 0, saveDraft: 0, startOrResume: 0, updateSession: 0 };

  function getCfg(key, fallback) {
    return config.has(key) ? config.get(key) : fallback;
  }

  const repos = {
    onboarding: {
      async startOrResume({ userId, forceNew }) {
        counters.startOrResume += 1;
        if (!userId) fail('VALIDATION_ERROR', 'userId 必填');
        const active = [...db.sessions.values()].find(s => s.userId === userId && ACTIVE.includes(s.state));
        if (active && !forceNew) return { session: clone(active), reused: true };
        if (active && forceNew) {
          active.state = 'abandoned';
          active.abandonedAt = now().toISOString();
        }
        const session = {
          id: randomUUID(),
          userId,
          state: 'S0_opening',
          turnCount: 0,
          termsAcceptedAt: null,
          termsVersion: null,
          createdAt: now().toISOString()
        };
        db.sessions.set(session.id, session);
        db.messages.set(session.id, []);
        return { session: clone(session), reused: false };
      },

      async getSession({ userId, sessionId }) {
        const session = db.sessions.get(sessionId);
        if (!session) return null;
        // 故意不过滤 userId：让引擎自己的归属校验也被测到
        return {
          session: clone(session),
          messages: clone(db.messages.get(sessionId) || [])
        };
      },

      async listMessages({ sessionId, afterMessageId, limit }) {
        const all = (db.messages.get(sessionId) || []).slice();
        const after = Number(afterMessageId) || 0;
        const list = all.filter(m => Number(m.id) > after);
        return clone(limit ? list.slice(0, limit) : list);
      },

      async appendMessage({ sessionId, userId, role, content, clientMessageId, intent, extractedFields }) {
        counters.appendMessage += 1;
        const session = db.sessions.get(sessionId);
        if (!session) fail('NOT_FOUND', '会话不存在');
        if (session.userId !== userId) fail('FORBIDDEN', '无权访问该会话');
        if (!['agent', 'user'].includes(role)) fail('VALIDATION_ERROR', 'role 非法');
        if (typeof content !== 'string' || content.length < 1 || content.length > 4000) {
          fail('VALIDATION_ERROR', 'content 长度非法');
        }
        const list = db.messages.get(sessionId) || [];
        if (clientMessageId) {
          const dup = list.find(m => m.clientMessageId === clientMessageId);
          if (dup) fail('CONFLICT', '同一 clientMessageId 已存在', { clientMessageId });
        }
        const message = {
          id: String(db.seq++),
          sessionId,
          userId,
          role,
          content,
          clientMessageId: clientMessageId || null,
          intent: intent || null,
          extractedFields: extractedFields || {},
          createdAt: now().toISOString()
        };
        list.push(message);
        db.messages.set(sessionId, list);
        if (role === 'user') session.turnCount += 1;
        return clone(message);
      },

      async getDraft(userId) {
        const draft = db.drafts.get(userId);
        return draft ? clone(draft) : null;
      },

      async saveDraft({ userId, sessionId, versionNo, fields, openQuestions }) {
        counters.saveDraft += 1;
        const session = db.sessions.get(sessionId);
        if (!session) fail('NOT_FOUND', '会话不存在');
        if (session.userId !== userId) fail('FORBIDDEN', '无权访问该会话');
        const existing = db.drafts.get(userId);
        if (existing && versionNo !== undefined && versionNo !== existing.versionNo) {
          fail('CONFLICT', '草稿版本冲突', { expected: versionNo, actual: existing.versionNo });
        }
        const draft = {
          userId,
          sessionId,
          versionNo: existing ? existing.versionNo + 1 : 1,
          fields: clone(fields || {}),
          openQuestions: clone(openQuestions || []),
          updatedAt: now().toISOString()
        };
        db.drafts.set(userId, draft);
        return clone(draft);
      },

      async confirm(input) {
        counters.confirm += 1;
        const { userId, sessionId, confirmIdempotencyKey, draftVersion, fields, openQuestions, termsVersion } = input;
        const session = db.sessions.get(sessionId);
        if (!session) fail('NOT_FOUND', '会话不存在');
        if (session.userId !== userId) fail('FORBIDDEN', '无权访问该会话');

        const versions = db.versions.get(userId) || [];
        const existing = versions.find(v => v.sessionId === sessionId && v.confirmKey === confirmIdempotencyKey);
        if (existing) {
          return {
            profile_version_id: existing.id,
            version_no: existing.versionNo,
            admitted: existing.admitted,
            state: existing.admitted ? 'S5_pool_eligible' : 'S5_confirmed_not_eligible',
            admission_reason: existing.admissionReason,
            replayed: true
          };
        }
        if (TERMINAL.includes(session.state)) fail('STATE_INVALID', `会话已终态：${session.state}`);
        if (session.state !== 'S4_confirm') fail('STATE_INVALID', `尚未进入确认阶段：${session.state}`);

        const draft = db.drafts.get(userId);
        if (draft && draft.sessionId === sessionId && Number(draftVersion) !== draft.versionNo) {
          fail('CONFLICT', '草稿版本冲突', { expected: draft.versionNo, actual: draftVersion });
        }

        if (!session.termsAcceptedAt) {
          session.termsAcceptedAt = now().toISOString();
          session.termsVersion = session.termsVersion || termsVersion || null;
        }

        const entries = Object.entries(fields || {})
          .filter(([key]) => constants.FIELD_KEYS.includes(key));
        const knownKeys = new Set(entries.map(([key]) => key));

        for (const [key, value] of entries) {
          const hasValue = value && Object.prototype.hasOwnProperty.call(value, 'value');
          if ((value.status === 'answered') !== hasValue) {
            fail('VALIDATION_ERROR', '字段状态与取值不一致', { field: key });
          }
        }

        const answered = entries.filter(([, value]) => value.status === 'answered').length;
        const minAnswered = Number(getCfg('onboarding.admission_min_answered', { min: 9 }).min);
        const minConfidence = Number(getCfg('onboarding.admission_min_confidence', { min: 0.8 }).min);

        let reason = 'pass';
        if (!session.termsAcceptedAt) reason = 'term_not_accepted';
        else if (!Number.isFinite(minAnswered) || !Number.isFinite(minConfidence)) reason = 'admission_rule_unconfirmed';
        else if (answered === 0) reason = 'all_unknown';
        else if (answered < minAnswered) reason = 'insufficient_fields';
        else {
          const lowConfidence = entries.some(([key, value]) => {
            const type = value.type || (constants.FIELD_BY_KEY[key] && constants.FIELD_BY_KEY[key].type);
            return type === 'hard_gate'
              && value.status === 'answered'
              && Number(value.confidence !== undefined ? value.confidence : 0) < minConfidence;
          });
          if (lowConfidence) reason = 'low_confidence_gates';
        }

        const versionNo = versions.filter(v => v.userId === userId).length + 1;
        const version = {
          id: randomUUID(),
          userId,
          sessionId,
          versionNo,
          fields: clone(fields || {}),
          confirmKey: confirmIdempotencyKey,
          termsVersion: termsVersion || null,
          admitted: reason === 'pass',
          admissionReason: reason,
          createdAt: now().toISOString()
        };
        versions.push(version);
        db.versions.set(userId, versions);

        for (const [key, value] of entries) {
          if (value.status === 'unknown' || value.status === 'skipped') {
            db.kbGaps.push({
              userId,
              sessionId,
              fieldKey: key,
              question: `补充：${constants.FIELD_BY_KEY[key] ? constants.FIELD_BY_KEY[key].label : key}`,
              status: value.status === 'skipped' ? 'skipped' : 'open',
              source: value.status === 'skipped' ? 'skipped' : 'open_question'
            });
          }
        }
        for (const question of Array.isArray(openQuestions) ? openQuestions : []) {
          if (typeof question === 'string' && question.trim()) {
            db.kbGaps.push({ userId, sessionId, fieldKey: null, question: question.slice(0, 500), status: 'open', source: 'profile_version' });
          }
        }

        session.state = reason === 'pass' ? 'S5_pool_eligible' : 'S5_confirmed_not_eligible';
        session.completedAt = now().toISOString();
        session.knownFieldCount = knownKeys.size;

        return {
          profile_version_id: version.id,
          version_no: versionNo,
          admitted: version.admitted,
          state: session.state,
          admission_reason: reason,
          answered_fields: answered,
          replayed: false
        };
      },

      async getLatestConfirmedVersion(userId) {
        const versions = db.versions.get(userId) || [];
        return versions.length > 0 ? clone(versions[versions.length - 1]) : null;
      },

      /** 契约 §10.2 未列，但引擎需要「推进状态」的能力；缺失时引擎用进程内覆盖层兜底。 */
      async updateSession({ sessionId, userId, state, turnCount, termsAcceptedAt, termsVersion }) {
        counters.updateSession += 1;
        const session = db.sessions.get(sessionId);
        if (!session) fail('NOT_FOUND', '会话不存在');
        if (session.userId !== userId) fail('FORBIDDEN', '无权访问该会话');
        if (state) {
          if (TERMINAL.includes(session.state) && state !== session.state) {
            fail('STATE_INVALID', '会话已终态，不可改状态');
          }
          if (state !== 'abandoned' && state !== session.state) {
            const from = ['S0_opening', 'S1_self', 'S2_expect', 'S3_gaps', 'S4_confirm'].indexOf(session.state);
            const to = ['S0_opening', 'S1_self', 'S2_expect', 'S3_gaps', 'S4_confirm'].indexOf(state);
            if (to !== -1 && to < from) fail('STATE_INVALID', '会话状态不可回退');
          }
          session.state = state;
        }
        if (Number.isFinite(turnCount)) session.turnCount = turnCount;
        if (termsAcceptedAt) session.termsAcceptedAt = termsAcceptedAt;
        if (termsVersion) session.termsVersion = termsVersion;
        return clone(session);
      }
    },

    consents: {
      async has({ userId, type, version }) {
        const row = db.consents.get(`${userId}:${type}`);
        if (!row || !row.granted) return false;
        if (version && row.version && row.version !== version) return false;
        return true;
      }
    },

    config: {
      get(key) {
        return config.has(key) ? clone(config.get(key)) : undefined;
      }
    },

    idempotency: {
      async get({ scope, key, userId }) {
        const row = db.idempotency.get(`${scope}:${key}:${userId}`);
        return row ? clone(row) : null;
      },
      async put({ scope, key, userId, method, path, requestHash, response, status, expiresAt }) {
        const row = { scope, key, userId, method, path, requestHash, response, status, expiresAt };
        db.idempotency.set(`${scope}:${key}:${userId}`, row);
        return clone(row);
      }
    }
  };

  const debug = {
    state: db,
    counters,
    grant(userId, type, version = '2026-12-01') {
      db.consents.set(`${userId}:${type}`, { granted: true, version });
    },
    revoke(userId, type) {
      db.consents.set(`${userId}:${type}`, { granted: false, version: null });
    },
    session(sessionId) {
      return clone(db.sessions.get(sessionId));
    },
    messages(sessionId) {
      return clone(db.messages.get(sessionId) || []);
    },
    userMessages(sessionId) {
      return (db.messages.get(sessionId) || []).filter(m => m.role === 'user');
    },
    draft(userId) {
      const draft = db.drafts.get(userId);
      return draft ? clone(draft) : null;
    },
    versions(userId) {
      return clone(db.versions.get(userId) || []);
    },
    kbGaps() {
      return clone(db.kbGaps);
    },
    config
  };

  return { ...repos, debug };
}

module.exports = Object.freeze({ createMemoryRepos });
