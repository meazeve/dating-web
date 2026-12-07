'use strict';

/**
 * 测试支撑（Lane D）
 * - 在 ephemeral 端口上跑真实 HTTP；
 * - 用 dev memory repos + fake engines 注入，不依赖 Lane A/B/C 是否已落盘。
 */

const http = require('node:http');
const { createApp } = require('../app.cjs');
const { createAuthVerifier } = require('../../auth/index.cjs');
const { createMemoryRepositories } = require('./memory.cjs');

const silentLogger = {
  info() {},
  warn() {},
  error() {}
};

function apiError(code, message, details) {
  const error = new Error(message || code);
  error.code = code;
  error.details = details || null;
  return error;
}

/**
 * fake onboarding engine：模拟 Lane B 的最小状态机，只用于测试注入。
 */
function createFakeOnboardingEngine({ repos, clock }) {
  return {
    async startSession({ userId, forceNew, mode }) {
      return repos.onboarding.startOrResume({ userId, forceNew, mode });
    },
    async getSession({ userId, sessionId }) {
      return repos.onboarding.getSession({ userId, sessionId });
    },
    async postMessage({ userId, sessionId, clientMessageId, content, intent }) {
      const before = await repos.onboarding.getSession({ userId, sessionId });
      const state = before.session.state;
      if (!['S0_opening', 'S1_self', 'S2_expect', 'S3_gaps'].includes(state)) {
        throw apiError('STATE_INVALID', '当前会话状态不接受消息');
      }
      const already = (before.messages || []).find(message => message.clientMessageId === clientMessageId);
      if (already) {
        const lastAgent = [...before.messages].reverse().find(message => message.role === 'agent');
        return {
          message: lastAgent || null,
          session: before.session,
          extracted: {},
          draftVersion: before.session.turnCount,
          replayed: true
        };
      }

      await repos.onboarding.appendMessage({
        sessionId,
        userId,
        role: 'user',
        content,
        clientMessageId,
        intent
      });

      const extracted = {};
      if (/上海/.test(content)) {
        extracted.city = { status: 'answered', value: '上海', confidence: 0.95, type: 'fact', source: 'agent_extract' };
      }
      if (/产品经理/.test(content)) {
        extracted.occupation = {
          status: 'answered',
          value: '产品经理',
          confidence: 0.9,
          type: 'fact',
          source: 'agent_extract'
        };
      }

      const agent = await repos.onboarding.appendMessage({
        sessionId,
        userId,
        role: 'agent',
        content: '听起来不错。那你理想中的两个人周末通常怎么过？'
      });

      const draft = (await repos.onboarding.getDraft(userId)) || {
        sessionId,
        versionNo: 0,
        fields: {},
        openQuestions: []
      };
      const mergedFields = Object.assign({}, draft.fields, extracted);
      const savedDraft = await repos.onboarding.saveDraft({
        userId,
        sessionId,
        versionNo: (draft.versionNo || 0) + 1,
        fields: mergedFields,
        openQuestions: ['你希望几年内结婚？']
      });

      const turnCount = before.session.turnCount + 1;
      let nextState = 'S1_self';
      let canConfirm = false;
      if (turnCount >= 3) {
        nextState = 'S4_confirm';
        canConfirm = true;
      } else if (turnCount === 2) {
        nextState = 'S2_expect';
      }
      const session = await repos.onboarding.setSessionState({
        sessionId,
        state: nextState,
        canConfirm,
        admitted: false
      });

      return {
        message: agent,
        session,
        extracted,
        draftVersion: savedDraft.versionNo,
        nextQuestion: { fieldKey: 'bio_text', question: '你理想中的两个人周末通常怎么过？' },
        usage: { model: 'fake', latencyMs: 1 },
        replayed: false
      };
    },
    async confirm({ userId, sessionId, confirmIdempotencyKey, draftVersion, fields, openQuestions, termsVersion }) {
      return repos.onboarding.confirm({
        userId,
        sessionId,
        confirmIdempotencyKey,
        draftVersion,
        fields,
        openQuestions,
        termsVersion
      });
    }
  };
}

function createFakeMatchingEngine({ calls }) {
  return {
    async run(input) {
      if (calls) calls.push(input);
      return {
        runId: 'run-1',
        status: 'succeeded',
        counts: { candidates: 2, gatedOut: 0, dialoguesStarted: 1, dialoguesFailed: 0, matchesPublished: 1 },
        skipped: [],
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString()
      };
    }
  };
}

function createFakeAuth({ userIds, token = 'valid-token' }) {
  return {
    configured: true,
    devAuthEnabled: false,
    async verify({ headers }) {
      const raw = headers.authorization;
      if (!raw) return { ok: false, code: 'AUTH_REQUIRED', message: '需要登录' };
      if (raw !== 'Bearer ' + token) return { ok: false, code: 'AUTH_INVALID', message: '登录凭证无效或已过期' };
      const userId = (userIds && userIds[0]) || null;
      if (!userId) return { ok: false, code: 'AUTH_INVALID', message: '登录凭证无效或已过期' };
      return { ok: true, user: { userId, email: 'user@example.com', roleHint: null, via: 'bearer' } };
    }
  };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function startApi(opts) {
  const options = opts || {};
  const clock = options.clock || (() => new Date());
  const repos = options.repos || createMemoryRepositories({ clock });
  const calls = { matchingRun: [] };
  const engines = Object.assign(
    { onboarding: createFakeOnboardingEngine({ repos, clock }) },
    options.engines || {}
  );
  if (!options.withoutMatchingEngine && !engines.matching) {
    engines.matching = createFakeMatchingEngine({ calls: calls.matchingRun });
  }
  const auth = options.auth || createAuthVerifier({
    supabaseUrl: undefined,
    anonKey: undefined,
    allowDevAuth: options.allowDevAuth === undefined ? true : options.allowDevAuth,
    nodeEnv: options.nodeEnv || 'test',
    logger: silentLogger,
    clock
  });
  const env = Object.assign({
    NODE_ENV: options.nodeEnv || 'test',
    REPOSITORY_DRIVER: 'memory',
    ALLOW_DEV_AUTH: options.allowDevAuth === false ? '0' : '1'
  }, options.env || {});
  const app = createApp({
    repos,
    engines,
    auth,
    clock,
    logger: silentLogger,
    env,
    fetch: options.fetch,
    rateLimits: options.rateLimits,
    maxBodyBytes: options.maxBodyBytes
  });
  const server = http.createServer(app.handler);
  const port = await listen(server);
  const base = 'http://127.0.0.1:' + port;

  async function request(method, path, reqOpts) {
    const config = reqOpts || {};
    const headers = Object.assign({}, config.headers || {});
    if (config.user) headers['x-dev-user-id'] = config.user;
    if (config.role) headers['x-dev-role'] = config.role;
    if (config.token) headers.authorization = 'Bearer ' + config.token;
    let body;
    if (config.rawBody !== undefined) {
      body = config.rawBody;
      if (!headers['content-type'] && !headers['Content-Type']) headers['content-type'] = 'text/plain';
    } else if (config.body !== undefined) {
      body = JSON.stringify(config.body);
      headers['content-type'] = 'application/json';
    }
    const response = await fetch(base + path, { method, headers, body });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, body: json, text };
  }

  return {
    app,
    repos,
    base,
    port,
    calls,
    request,
    dev: (userId, role) => ({ user: userId, role }),
    async close() {
      await new Promise(resolve => server.close(resolve));
    }
  };
}

/** 建立双方 accept 的 mutual_yes 匹配（B 预置完整资料），返回 {matchId, dateId}。 */
async function createMutualMatch(api, userA, userB) {
  await seedUsers(api.repos, [userA, userB]);
  await seedProfile(api.repos, userB);
  const match = await seedMatch(api.repos, { userA, userB, status: 'awaiting_decision' });
  const first = await api.request('POST', '/api/matches/' + match.id + '/decision', {
    user: userA,
    body: { decision: 'accept' }
  });
  if (first.status !== 200) throw new Error('decision a failed: ' + first.status + ' ' + first.text);
  const second = await api.request('POST', '/api/matches/' + match.id + '/decision', {
    user: userB,
    body: { decision: 'accept' }
  });
  if (second.status !== 200 || second.body.data.mutual !== true) {
    throw new Error('decision b failed: ' + second.status + ' ' + second.text);
  }
  return { matchId: match.id, dateId: second.body.data.dateId };
}

/** 三个合法约会方案（start 为第一个方案开始时间，需 ≥ now+2h）。 */
function defaultProposals(startIso) {
  const first = new Date(startIso);
  return [0, 24, 48].map(offsetHours => {
    const start = new Date(first.getTime() + offsetHours * 3600_000);
    return {
      startAt: start.toISOString(),
      endAt: new Date(start.getTime() + 60 * 60_000).toISOString(),
      placeName: '静安寺星巴克',
      placeArea: '静安区'
    };
  });
}

/** 生成一个满足 confirm 的 12 字段集合。 */function completeFields(overrides) {
  return Object.assign({
    display_name: { status: 'answered', value: '阿岚' },
    gender: { status: 'answered', value: 'female', confidence: 1, type: 'fact', source: 'user_edit' },
    birth_date: { status: 'answered', value: '1996-05-12' },
    city: { status: 'answered', value: '上海' },
    height_cm: { status: 'answered', value: 168 },
    education_level: { status: 'answered', value: 'master' },
    occupation: { status: 'answered', value: '产品经理' },
    relationship_status: { status: 'answered', value: ['long_term'] },
    wants_kids: { status: 'answered', value: 'maybe' },
    bio_text: { status: 'answered', value: '喜欢看展和徒步。' },
    expect_text: { status: 'answered', value: '希望遇到愿意沟通的人。' },
    gender_preference: {
      status: 'answered',
      value: ['male'],
      confidence: 1,
      type: 'hard_gate',
      source: 'user_edit'
    }
  }, overrides || {});
}

async function seedUsers(repos, userIds) {
  for (const userId of userIds) await repos.users.ensureUser({ userId, email: userId.slice(0, 6) + '@example.com' });
}

/** 授予 terms/privacy（走真实 HTTP），返回最后一次响应。 */
async function grantConsents(api, userId, types) {
  let last = null;
  for (const type of types || ['terms', 'privacy']) {
    last = await api.request('POST', '/api/consents', {
      user: userId,
      body: { type, version: '2026-12-01', granted: true }
    });
    if (last.status !== 200) throw new Error('grant consent failed: ' + last.status + ' ' + last.text);
  }
  return last;
}

/**
 * 走完 onboarding（consents → start → 3 轮消息 → confirm），断言 admitted。
 * 返回 { sessionId, confirm }。
 */
async function completeOnboarding(api, userId, overrides) {
  const crypto = require('node:crypto');
  await grantConsents(api, userId, ['terms', 'privacy']);
  const started = await api.request('POST', '/api/onboarding/sessions', { user: userId, body: {} });
  if (started.status !== 200) throw new Error('start session failed: ' + started.status + ' ' + started.text);
  const sessionId = started.body.data.session.id;
  let last = null;
  for (let index = 0; index < 3; index += 1) {
    last = await api.request('POST', '/api/onboarding/sessions/' + sessionId + '/messages', {
      user: userId,
      body: { clientMessageId: crypto.randomUUID(), content: '我在上海做产品经理' }
    });
    if (last.status !== 200) throw new Error('message failed: ' + last.status + ' ' + last.text);
  }
  const confirm = await api.request('POST', '/api/onboarding/sessions/' + sessionId + '/confirm', {
    user: userId,
    body: {
      confirmIdempotencyKey: crypto.randomUUID(),
      draftVersion: last.body.data.draftVersion,
      fields: completeFields(overrides)
    }
  });
  if (confirm.status !== 200) throw new Error('confirm failed: ' + confirm.status + ' ' + confirm.text);
  if (confirm.body.data.admitted !== true) {
    throw new Error('onboarding not admitted: ' + JSON.stringify(confirm.body.data));
  }
  return { sessionId, confirm: confirm.body.data };
}


async function seedProfile(repos, userId, fields, opts) {
  const options = opts || {};
  const current = await repos.profiles.getOwn(userId);
  const saved = await repos.profiles.saveProfile({
    userId,
    expectedVersion: current.version,
    fields: fields || completeFields(),
    tags: options.tags || ['看展']
  });
  return saved;
}

async function seedMatch(repos, { userA, userB, status, score, reasons, dialogue }) {
  const match = await repos.matching.createMatch({
    runId: null,
    userA,
    userB,
    score: score === undefined ? 0.78 : score,
    reasons: reasons || ['作息相近', '都想在两年内结婚'],
    criteria: null
  });
  if (dialogue) {
    const session = await repos.dialogue.createSession({ matchId: match.id, plan: null });
    await repos.dialogue.appendMessage({
      sessionId: session.id,
      round: 1,
      speaker: 'a_agent',
      content: '你们好，先聊聊周末安排。'
    });
    await repos.dialogue.finishSession({
      matchId: match.id,
      status: 'done',
      rounds: 3,
      verdict: {
        score: 0.78,
        reasons: reasons || ['作息相近'],
        summary: '双方在生活节奏上高度一致。',
        agentConsent: { a: true, b: true, mutual: true },
        privateThinking: {
          a: [{ round: 1, text: '对方作息规律，愿意继续聊。' }],
          b: [{ round: 1, text: '对方表达清楚，先观察一轮。' }]
        }
      }
    });
  }
  if (status && status !== 'pending_dialogue') {
    return repos.matching.updateMatchStatus({ matchId: match.id, status });
  }
  return match;
}

async function withApi(opts, fn) {
  const api = await startApi(opts);
  try {
    return await fn(api);
  } finally {
    await api.close();
  }
}

module.exports = {
  silentLogger,
  createFakeOnboardingEngine,
  createFakeMatchingEngine,
  createFakeAuth,
  startApi,
  withApi,
  completeFields,
  seedUsers,
  grantConsents,
  completeOnboarding,
  createMutualMatch,
  defaultProposals,
  seedProfile,
  seedMatch
};
