#!/usr/bin/env node
'use strict';

/**
 * 双用户端到端闭环（集成线，契约 §8-§11）
 *
 *   node backend/scripts/e2e.cjs                    # memory 驱动 + mock LLM（默认）
 *   E2E_DRIVER=supabase node backend/scripts/e2e.cjs # 本地真实栈（local-p1）
 *
 * 设计约束：
 *  - 零依赖：只用 node:http / fetch / crypto；
 *  - 真实 HTTP：runtime.app.handler 挂到 127.0.0.1 的临时端口（listen(0)），不占用 8787；
 *  - 内存模式：REPOSITORY_DRIVER=memory + LLM_PROVIDER=mock + ALLOW_DEV_AUTH=1，
 *    每次运行新建两个随机 UUID 用户，可无限次复跑；
 *  - 本地栈模式：URL 缺省取自 local-p1/supabase/config.jsonc 的 api.port；service key 优先用
 *    SUPABASE_SERVICE_ROLE_KEY，否则由本地 auth 容器的 JWT secret 现场签发；host 必须是
 *    127.0.0.1/localhost；**绝不打印、绝不落盘任何 key**；跑完删除本轮创建的 auth 用户（级联清理）；
 *  - 断言 200/状态迁移/幂等重放一致性；输出 PASS/FAIL 计数与证据；FAIL>0 退出码 1。
 *
 * 说明（已知偏差，见 docs/INTEGRATION.md）：
 *  - 资料确认走 `seedConfirmedProfile`（直接落仓储），不依赖 12 字段聊天通关；
 *    HTTP 层仍验证 onboarding start + mock LLM 回复 + 幂等重放。
 *  - 本周匹配池需要用户主动 opt-in（产品决策 2026-12-04），这里显式调用
 *    `POST /api/matches/opt-in`，不替用户默认入池。
 */

const http = require('node:http');
const { randomUUID, createHmac } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRuntime } = require('../bootstrap/runtime.cjs');
const { seedConfirmedProfile } = require('../bootstrap/seed.cjs');

const DRIVER = String(process.env.E2E_DRIVER || 'memory').toLowerCase();
const HOST = '127.0.0.1';
const VERBOSE = process.env.E2E_VERBOSE === '1';

// ---------------- 结果记录 ----------------

const checks = [];
let passCount = 0;
let failCount = 0;

function check(name, ok, evidence) {
  if (ok) {
    passCount += 1;
    checks.push({ ok: true, name });
    console.log('PASS ' + name);
  } else {
    failCount += 1;
    checks.push({ ok: false, name, evidence });
    console.log('FAIL ' + name + (evidence === undefined ? '' : ' :: ' + brief(evidence)));
  }
  return Boolean(ok);
}

function brief(value) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = String(value);
  return text.length > 300 ? text.slice(0, 300) + '…' : text;
}

function block(title, reason, evidence) {
  console.log('BLOCKED ' + title + ' :: ' + brief(reason));
  if (evidence !== undefined) console.log('  evidence: ' + brief(evidence));
}

function section(title) {
  console.log('\n--- ' + title + ' ---');
}

// ---------------- HTTP 客户端 ----------------

let baseUrl = '';

async function api(method, path, options) {
  const opts = options || {};
  const headers = Object.assign({}, opts.headers);
  if (opts.user) headers['x-dev-user-id'] = opts.user;
  if (opts.role) headers['x-dev-role'] = opts.role;
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  let body;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const response = await fetch(baseUrl + path, { method, headers, body });
  let parsed = null;
  const text = await response.text();
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  if (VERBOSE) {
    console.log('[e2e] ' + method + ' ' + path + ' -> ' + response.status + ' ' + brief(parsed));
  }
  return { status: response.status, body: parsed };
}

function expectOk(name, res, extra) {
  const ok = res.status === 200 && res.body && res.body.ok === true && res.body.error === null;
  return check(name, ok && (extra ? extra(res) : true), { status: res.status, body: res.body });
}

function expectError(name, res, status, code) {
  const err = res.body && res.body.error;
  const ok = res.status === status && res.body && res.body.ok === false && err && err.code === code;
  return check(name, ok, { status: res.status, code: err && err.code });
}

const FORBIDDEN_KEYS = ['birthDate', 'birth_date', 'gender', 'genderPreference', 'gender_preference', 'email'];

function leakedKeys(value, path, found) {
  const hits = found || [];
  if (!value || typeof value !== 'object') return hits;
  if (Array.isArray(value)) {
    value.forEach((item, index) => leakedKeys(item, path + '[' + index + ']', hits));
    return hits;
  }
  for (const key of Object.keys(value)) {
    const next = path ? path + '.' + key : key;
    if (FORBIDDEN_KEYS.includes(key)) hits.push(next);
    leakedKeys(value[key], next, hits);
  }
  return hits;
}

// ---------------- 数据准备 ----------------

const USERS = {
  a: {
    id: randomUUID(),
    email: 'e2e-a-' + Date.now() + '@example.com',
    role: 'user',
    fields: {
      display_name: '阿岚',
      gender: 'female',
      birth_date: '1996-05-12',
      city: '上海',
      height_cm: 168,
      education_level: 'master',
      occupation: '产品经理',
      relationship_status: ['long_term'],
      wants_kids: 'maybe',
      bio_text: '喜欢看展和徒步，周末常去苏州河边散步。',
      expect_text: '希望遇到愿意沟通、生活节奏接近的人。',
      gender_preference: ['male']
    },
    tags: ['看展', '徒步']
  },
  b: {
    id: randomUUID(),
    email: 'e2e-b-' + Date.now() + '@example.com',
    role: 'user',
    fields: {
      display_name: '小林',
      gender: 'male',
      birth_date: '1995-08-20',
      city: '上海',
      height_cm: 178,
      education_level: 'bachelor',
      occupation: '建筑设计师',
      relationship_status: ['long_term'],
      wants_kids: 'yes',
      bio_text: '做建筑设计，喜欢城市漫步和摄影。',
      expect_text: '想认识对生活有热情、愿意一起规划未来的人。',
      gender_preference: ['female']
    },
    tags: ['摄影', '城市漫步']
  }
};

const ADMIN = {
  id: randomUUID(),
  role: 'admin'
};

// 真实栈下「非参与者」必须也是已存在的鉴权用户（否则 ensureUser 会先撞外键，拿不到 404 语义）。
const OUTSIDER = {
  id: randomUUID()
};

// ---------------- 本地栈配置（local-p1） ----------------

const LOCAL_CONFIG = path.join(__dirname, '..', '..', 'local-p1', 'supabase', 'config.jsonc');
const LOCAL_AUTH_CONTAINER = 'supabase_auth_local-p1';

/** 极简 JSONC 解析：去掉 // 注释与尾逗号（本地 config.jsonc 只用到这两种扩展语法）。 */
function parseJsonc(text) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

function readLocalConfig() {
  try {
    return parseJsonc(fs.readFileSync(LOCAL_CONFIG, 'utf8'));
  } catch (error) {
    return { error: error && error.message };
  }
}

/** service_role key：只从本地 auth 容器现场签发（不打印、不落盘），与 p4 smoke 脚本同源。 */
function localServiceKey(jwtSecret) {
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: 'HS256', typ: 'JWT' });
  const payload = b64({ iss: 'supabase-demo', aud: 'authenticated', role: 'service_role', iat: now, exp: now + 3600 });
  const signature = createHmac('sha256', jwtSecret)
    .update(header + '.' + payload).digest('base64url');
  return header + '.' + payload + '.' + signature;
}

function localJwtSecret() {
  try {
    return execFileSync('docker', ['exec', LOCAL_AUTH_CONTAINER, 'printenv', 'GOTRUE_JWT_SECRET'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return '';
  }
}

function buildEnv() {
  const env = {
    NODE_ENV: 'development',
    ALLOW_DEV_AUTH: '1',
    LLM_PROVIDER: 'mock',
    REPOSITORY_DRIVER: DRIVER
  };
  if (DRIVER === 'supabase') {
    // URL：env 优先，否则读 local-p1/supabase/config.jsonc 的 api.port（默认 54321）。
    env.SUPABASE_URL = process.env.SUPABASE_URL || '';
    if (!env.SUPABASE_URL) {
      const cfg = readLocalConfig();
      const port = cfg && cfg.api && cfg.api.port ? cfg.api.port : 54321;
      env.SUPABASE_URL = 'http://127.0.0.1:' + port;
    }
    // key：env 优先；否则从本地 auth 容器 JWT secret 现场签发（config.jsonc 不含 key）。
    env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    if (!env.SUPABASE_SERVICE_ROLE_KEY) {
      const secret = localJwtSecret();
      if (secret) env.SUPABASE_SERVICE_ROLE_KEY = localServiceKey(secret);
    }
    if (process.env.SUPABASE_ANON_KEY) env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
    const host = (() => {
      try {
        return new URL(env.SUPABASE_URL).hostname;
      } catch {
        return '';
      }
    })();
    if (!['127.0.0.1', 'localhost'].includes(host)) {
      throw new Error('E2E_DRIVER=supabase 只允许 127.0.0.1/localhost（不碰云端）');
    }
    if (!env.SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error('E2E_DRIVER=supabase 缺少 service key（本地容器未就绪，且未提供 SUPABASE_SERVICE_ROLE_KEY）');
    }
  }
  return env;
}

function makeLogger() {
  const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; } };
  if (!VERBOSE) return silent;
  const logger = {
    info: (...args) => console.log('[runtime]', ...args),
    warn: (...args) => console.log('[runtime:warn]', ...args),
    error: (...args) => console.log('[runtime:error]', ...args),
    debug: () => {}
  };
  logger.child = () => logger;
  return logger;
}

// ---------------- 本地 Supabase：鉴权用户准备 / 清理 ----------------
// mvp_* 全部对 auth.users 有外键，dev 头里的随机 UUID 在真实栈里必须先有 auth 用户。
// 只创建本轮自己的 3 个用户，结束时按 id 删除（级联清掉本轮所有业务数据）。

const SUPABASE_E2E = {
  url: '',
  key: '',
  created: [],
  createdRuns: []
};

async function supabaseRequest(endpoint, options) {
  const opts = options || {};
  const res = await fetch(SUPABASE_E2E.url + endpoint, {
    method: opts.method || 'GET',
    headers: Object.assign({
      apikey: SUPABASE_E2E.key,
      authorization: 'Bearer ' + SUPABASE_E2E.key,
      'content-type': 'application/json'
    }, opts.headers),
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

async function createAuthUser(email) {
  const res = await supabaseRequest('/auth/v1/admin/users', {
    method: 'POST',
    body: { email, password: randomUUID(), email_confirm: true }
  });
  if (res.status !== 200 && res.status !== 201) {
    throw new Error('创建本地 auth 用户失败：status=' + res.status + ' msg=' + (res.body && (res.body.msg || res.body.message || res.body.error_description || res.body.code)));
  }
  const id = res.body && res.body.id;
  if (!id) throw new Error('创建本地 auth 用户失败：响应缺少 id');
  SUPABASE_E2E.created.push(id);
  return id;
}

async function bootstrapSupabase(env) {
  SUPABASE_E2E.url = env.SUPABASE_URL.replace(/\/+$/, '');
  SUPABASE_E2E.key = env.SUPABASE_SERVICE_ROLE_KEY;

  // 0. 迁移就绪探测（p4 建表是否已应用到本机）
  const probe = await supabaseRequest('/rest/v1/p1_profiles?select=user_id&limit=1');
  if (probe.status >= 400) {
    block('本地栈 schema 探测', 'GET /rest/v1/p1_profiles -> ' + probe.status, probe.body);
    throw new Error('本地栈未就绪：REST 读取 p1_profiles 失败（status=' + probe.status + '）');
  }

  // 1. 四个 auth 用户（A / B / admin / 非参与者）；id 由 GoTrue 现场分配，避免伪造 UUID 撞外键
  USERS.a.id = await createAuthUser(USERS.a.email);
  USERS.b.id = await createAuthUser(USERS.b.email);
  ADMIN.id = await createAuthUser('e2e-admin-' + Date.now() + '@example.com');
  OUTSIDER.id = await createAuthUser('e2e-outsider-' + Date.now() + '@example.com');
}

async function cleanupSupabase() {
  const ids = SUPABASE_E2E.created.slice();
  const problems = [];
  // 先删本轮匹配运行记录（requested_by 是 set null，不会级联）
  if (SUPABASE_E2E.createdRuns.length) {
    const filter = SUPABASE_E2E.createdRuns.map(id => 'id.eq.' + id).join(',');
    const del = await supabaseRequest('/rest/v1/mvp_matching_run?or=(' + filter + ')', { method: 'DELETE' });
    if (del.status >= 400) problems.push('mvp_matching_run ' + del.status);
  }
  for (const id of ids) {
    const del = await supabaseRequest('/auth/v1/admin/users/' + id, { method: 'DELETE' });
    if (del.status >= 400) problems.push('auth user ' + id.slice(0, 8) + '… ' + del.status);
  }
  if (problems.length) console.log('e2e: 清理未完全成功：' + problems.join('; '));
  else console.log('e2e: 已清理本轮创建的 ' + ids.length + ' 个本地 auth 用户（级联业务数据）');
}

// ---------------- 主流程 ----------------

async function main() {
  const env = buildEnv();

  // 可变时钟：约会提案要求「开始时间 ≥ now+2h」，结案要求「now ≥ 开始时间」，
  // 用可推进的注入时钟走完整生命周期（memory / supabase 都走同一个 runtime.clock）。
  let current = new Date();
  const clock = () => current;
  const advance = ms => {
    current = new Date(current.getTime() + ms);
  };

  if (DRIVER === 'supabase') await bootstrapSupabase(env);

  const runtime = createRuntime({ driver: DRIVER, env, logger: makeLogger(), clock });
  await runtime.refreshConfig();

  const server = http.createServer(runtime.app.handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, resolve);
  });
  const port = server.address().port;
  baseUrl = 'http://' + HOST + ':' + port;
  console.log('e2e: driver=' + DRIVER + ' port=' + port + ' llm=mock devAuth=on');
  if (DRIVER === 'supabase') {
    console.log('e2e: supabase host=' + new URL(env.SUPABASE_URL).host + '（service role 只在进程内使用，不打印）');
  }

  try {
    await journey({ runtime, clock, advance });
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (DRIVER === 'supabase') await cleanupSupabase();
  }
}

async function journey({ runtime, clock, advance }) {
  // ---------- 1. 启动自检 ----------
  section('启动与鉴权');
  const health = await api('GET', '/healthz');
  expectOk('healthz 200 且 ok=true', health, res => res.body.data && (res.body.data.status === 'ok' || res.body.data.status === 'degraded'));
  check('healthz 报告 llm=mock', Boolean(health.body && health.body.data && health.body.data.dependencies && health.body.data.dependencies.llm === 'mock'), health.body && health.body.data && health.body.data.dependencies);

  const noAuth = await api('GET', '/api/me');
  expectError('未带 dev 身份访问 /api/me 返回 401', noAuth, 401, 'AUTH_REQUIRED');

  const meA0 = await api('GET', '/api/me', { user: USERS.a.id });
  expectOk('dev 身份登录态 /api/me 200', meA0, res => res.body.data && res.body.data.id === USERS.a.id);
  check('新用户初始 onboarding 未完成', Boolean(meA0.body && meA0.body.data && meA0.body.data.onboarding && meA0.body.data.onboarding.completed === false), meA0.body && meA0.body.data && meA0.body.data.onboarding);

  const meB0 = await api('GET', '/api/me', { user: USERS.b.id });
  expectOk('第二个 dev 用户登录态 200', meB0, res => res.body.data && res.body.data.id === USERS.b.id);

  // ---------- 2. onboarding 走真实 HTTP + mock LLM ----------
  section('onboarding（mock LLM）');
  const started = await api('POST', '/api/onboarding/sessions', { user: USERS.a.id, body: {} });
  expectOk('创建 onboarding 会话 200', started, res => res.body.data && res.body.data.session && res.body.data.session.id);
  const sessionId = started.body && started.body.data && started.body.data.session && started.body.data.session.id;

  const clientMessageId = randomUUID();
  let firstReply = null;
  if (sessionId) {
    const message = await api('POST', '/api/onboarding/sessions/' + sessionId + '/messages', {
      user: USERS.a.id,
      idempotencyKey: randomUUID(),
      body: { clientMessageId, content: '我是阿岚，在上海做产品经理，喜欢看展和徒步。' }
    });
    expectOk('mock LLM 回复 onboarding 消息 200', message, res => {
      const data = res.body.data || {};
      return typeof data.reply === 'string' && data.reply.length > 0;
    });
    firstReply = message.body && message.body.data && message.body.data.reply;

    const replay = await api('POST', '/api/onboarding/sessions/' + sessionId + '/messages', {
      user: USERS.a.id,
      idempotencyKey: randomUUID(),
      body: { clientMessageId, content: '我是阿岚，在上海做产品经理，喜欢看展和徒步。' }
    });
    check('onboarding 消息幂等重放（replayed=true 且回复一致）', Boolean(
      replay.status === 200
      && replay.body && replay.body.data && replay.body.data.replayed === true
      && replay.body.data.reply === firstReply
    ), { status: replay.status, replay: replay.body && replay.body.data && replay.body.data.replayed });
  } else {
    check('mock LLM 回复 onboarding 消息 200', false, '缺少 sessionId');
  }

  // ---------- 3. 两份资料确认（仓储层 seed，等价 confirm 落库） ----------
  section('资料确认（seedConfirmedProfile）');
  const seeded = {};
  for (const user of [USERS.a, USERS.b]) {
    try {
      seeded[user.id] = await seedConfirmedProfile({
        repos: runtime.repos,
        userId: user.id,
        email: user.email,
        fields: user.fields,
        tags: user.tags,
        logger: runtime.logger
      });
    } catch (error) {
      seeded[user.id] = { error: error && (error.message || error.code) };
    }
  }
  for (const user of [USERS.a, USERS.b]) {
    const info = seeded[user.id] || {};
    check('资料确认后入池 ' + user.fields.display_name, info.admitted === true && info.state === 'S5_pool_eligible', info);
  }

  const meA = await api('GET', '/api/me', { user: USERS.a.id });
  check('/api/me 显示 onboarding 完成且可匹配', Boolean(
    meA.body && meA.body.data
    && meA.body.data.onboarding.completed === true
    && meA.body.data.onboarding.eligible === true
  ), meA.body && meA.body.data && meA.body.data.onboarding);

  const homeA = await api('GET', '/api/home', { user: USERS.a.id });
  expectOk('A 读取首页 200', homeA, res => res.body.data && res.body.data.eligibility && res.body.data.eligibility.canMatch === true);
  const homeB = await api('GET', '/api/home', { user: USERS.b.id });
  expectOk('B 读取首页 200', homeB, res => res.body.data && res.body.data.eligibility && res.body.data.eligibility.canMatch === true);

  // ---------- 4. 本周匹配池 opt-in ----------
  section('本周匹配池 opt-in');
  const optBefore = await api('GET', '/api/matches/opt-in', { user: USERS.a.id });
  check('opt-in 初始状态未加入', Boolean(
    optBefore.status === 200 && optBefore.body && optBefore.body.data && optBefore.body.data.optedIn === false
  ), optBefore.body && optBefore.body.data);

  const optKeys = { a: randomUUID(), b: randomUUID() };
  const optA = await api('POST', '/api/matches/opt-in', { user: USERS.a.id, idempotencyKey: optKeys.a, body: {} });
  expectOk('A opt-in 200', optA, res => res.body.data && res.body.data.optedIn === true);
  const optB = await api('POST', '/api/matches/opt-in', { user: USERS.b.id, idempotencyKey: optKeys.b, body: {} });
  expectOk('B opt-in 200', optB, res => res.body.data && res.body.data.optedIn === true);

  const optReplay = await api('POST', '/api/matches/opt-in', { user: USERS.a.id, idempotencyKey: optKeys.a, body: {} });
  check('opt-in 幂等重放一致', Boolean(
    optReplay.status === 200 && optReplay.body && optReplay.body.data
    && optReplay.body.data.optedIn === true && optReplay.body.data.weekKey === (optA.body.data && optA.body.data.weekKey)
  ), { status: optReplay.status, data: optReplay.body && optReplay.body.data });

  // ---------- 5. admin 触发匹配（mock 双分身对话） ----------
  section('匹配运行（admin + 双分身对话）');
  const run = await api('POST', '/api/matching/run', {
    user: ADMIN.id,
    role: 'admin',
    body: { scope: 'all', limit: 10 }
  });
  expectOk('admin 触发匹配 200', run, res => res.body.data && res.body.data.runId);
  if (DRIVER === 'supabase' && run.body && run.body.data && run.body.data.runId) {
    SUPABASE_E2E.createdRuns.push(run.body.data.runId);
  }
  const counts = (run.body && run.body.data && run.body.data.counts) || {};
  check('匹配运行发布 1 个候选（dialoguesStarted≥1）', Number(counts.dialoguesStarted) >= 1, counts);

  const runForbidden = await api('POST', '/api/matching/run', { user: USERS.a.id, body: { scope: 'all' } });
  expectError('普通用户触发匹配被拒 403', runForbidden, 403, 'FORBIDDEN');

  // ---------- 6. 双方看到当前匹配 + 理由卡 + 隐私投影 ----------
  section('匹配结果可见性');
  const currentA = await api('GET', '/api/matches/current', { user: USERS.a.id });
  const matchA = currentA.body && currentA.body.data && currentA.body.data.match;
  expectOk('A 看到当前匹配 200', currentA, () => Boolean(matchA));
  const currentB = await api('GET', '/api/matches/current', { user: USERS.b.id });
  const matchB = currentB.body && currentB.body.data && currentB.body.data.match;
  expectOk('B 看到当前匹配 200', currentB, () => Boolean(matchB));

  const sameMatch = Boolean(matchA && matchB && matchA.id === matchB.id);
  check('双方看到同一个 match', sameMatch, { a: matchA && matchA.id, b: matchB && matchB.id });
  const matchId = sameMatch ? matchA.id : null;

  if (matchA) {
    check('匹配状态为 awaiting_decision', matchA.status === 'awaiting_decision', matchA.status);
    check('match_card 阶段对方未完全揭示（revealed=false）', Boolean(matchA.peer && matchA.peer.revealed === false), matchA.peer);
    check('match_card 含低敏投影 displayName/ageBand/city', Boolean(
      matchA.peer && typeof matchA.peer.displayName === 'string' && matchA.peer.displayName
      && typeof matchA.peer.ageBand === 'string' && matchA.peer.ageBand
      && typeof matchA.peer.city === 'string' && matchA.peer.city
    ), matchA.peer);
    check('match_card 不暴露高敏字段（gender/birthDate/genderPreference）', leakedKeys(matchA, 'match').length === 0, leakedKeys(matchA, 'match'));
    check('匹配理由（match.reasons）非空', Array.isArray(matchA.reasons) && matchA.reasons.length >= 1, matchA.reasons && matchA.reasons.length);
  } else {
    for (const name of [
      '匹配状态为 awaiting_decision',
      'match_card 阶段对方未完全揭示（revealed=false）',
      'match_card 含低敏投影 displayName/ageBand/city',
      'match_card 不暴露高敏字段（gender/birthDate/genderPreference）',
      '匹配理由（match.reasons）非空'
    ]) check(name, false, '无匹配');
  }

  let detailA = null;
  if (matchId) {
    detailA = await api('GET', '/api/matches/' + matchId, { user: USERS.a.id });
    const detailData = detailA.body && detailA.body.data;
    expectOk('A 读取匹配详情 200', detailA, () => Boolean(detailData && detailData.match));
    const dialogue = detailData && detailData.dialogue;
    check('双分身对话已完成（status=done, 3-5 轮）', Boolean(
      dialogue && dialogue.status === 'done' && dialogue.rounds >= 3 && dialogue.rounds <= 5
    ), dialogue && { status: dialogue.status, rounds: dialogue.rounds });
    check('对话转录双方可见（messages 非空）', Boolean(dialogue && Array.isArray(dialogue.messages) && dialogue.messages.length >= 4), dialogue && { messages: dialogue.messages && dialogue.messages.length });
    check('理由卡 reasons 非空且每条有文本', Boolean(
      dialogue && Array.isArray(dialogue.reasons) && dialogue.reasons.length >= 1
      && dialogue.reasons.every(item => typeof item.text === 'string' && item.text.length > 0)
    ), dialogue && dialogue.reasons);
    check('判据结论 criteria 非空', Boolean(dialogue && Array.isArray(dialogue.criteria) && dialogue.criteria.length >= 1), dialogue && dialogue.criteria && dialogue.criteria.length);
    check('匹配详情不含对方高敏字段', leakedKeys(detailData && detailData.peer, 'peer').length === 0, leakedKeys(detailData && detailData.peer, 'peer'));

    const outsider = await api('GET', '/api/matches/' + matchId, { user: OUTSIDER.id });
    expectError('非参与者读取匹配详情 404', outsider, 404, 'NOT_FOUND');
  } else {
    for (const name of [
      'A 读取匹配详情 200',
      '双分身对话已完成（status=done, 3-5 轮）',
      '对话转录双方可见（messages 非空）',
      '理由卡 reasons 非空且每条有文本',
      '判据结论 criteria 非空',
      '匹配详情不含对方高敏字段',
      '非参与者读取匹配详情 404'
    ]) check(name, false, '无匹配');
  }

  // ---------- 7. 双方表态 ----------
  section('双方表态');
  let decisionKeys = null;
  if (matchId) {
    decisionKeys = { a: randomUUID(), b: randomUUID() };
    const acceptA = await api('POST', '/api/matches/' + matchId + '/decision', {
      user: USERS.a.id,
      idempotencyKey: decisionKeys.a,
      body: { decision: 'accept' }
    });
    expectOk('A accept 200', acceptA, res => res.body.data && res.body.data.myDecision === 'accept');
    check('A 表态后对方 decision 仍不可见（peerDecision=null/pending）', Boolean(
      acceptA.body && acceptA.body.data && (acceptA.body.data.peerDecision === null || acceptA.body.data.peerDecision === 'pending')
    ), acceptA.body && acceptA.body.data);
    check('A 单方 accept 时 match 仍未 mutual_yes', Boolean(
      acceptA.body && acceptA.body.data && acceptA.body.data.mutual === false
    ), acceptA.body && acceptA.body.data);

    const acceptB = await api('POST', '/api/matches/' + matchId + '/decision', {
      user: USERS.b.id,
      idempotencyKey: decisionKeys.b,
      body: { decision: 'accept' }
    });
    expectOk('B accept 200', acceptB, res => res.body.data && res.body.data.mutual === true);
    check('双向 accept 后状态 mutual_yes', Boolean(
      acceptB.body && acceptB.body.data && acceptB.body.data.status === 'mutual_yes'
    ), acceptB.body && acceptB.body.data.status);
    check('mutual_yes 返回 dateId 或待提案', Boolean(acceptB.body && acceptB.body.data && acceptB.body.data.next === 'date_proposals'), acceptB.body && acceptB.body.data);

    const acceptReplay = await api('POST', '/api/matches/' + matchId + '/decision', {
      user: USERS.a.id,
      idempotencyKey: decisionKeys.a,
      body: { decision: 'accept' }
    });
    check('同 Idempotency-Key 重放返回首次响应快照（replayed=true）', Boolean(
      acceptReplay.status === 200 && acceptReplay.body && acceptReplay.body.data
      && acceptReplay.body.data.replayed === true
      && acceptReplay.body.data.status === acceptA.body.data.status
      && acceptReplay.body.data.mutual === acceptA.body.data.mutual
    ), { status: acceptReplay.status, data: acceptReplay.body && acceptReplay.body.data });

    const acceptAgain = await api('POST', '/api/matches/' + matchId + '/decision', {
      user: USERS.a.id,
      idempotencyKey: randomUUID(),
      body: { decision: 'accept' }
    });
    check('业务幂等：新 key 重复表态反映当前状态（replayed=true, mutual=true）', Boolean(
      acceptAgain.status === 200 && acceptAgain.body && acceptAgain.body.data
      && acceptAgain.body.data.replayed === true
      && acceptAgain.body.data.mutual === true
      && acceptAgain.body.data.status === 'mutual_yes'
    ), { status: acceptAgain.status, data: acceptAgain.body && acceptAgain.body.data });

    const detailAfter = await api('GET', '/api/matches/' + matchId, { user: USERS.a.id });
    const peer = detailAfter.body && detailAfter.body.data && detailAfter.body.data.peer;
    check('mutual_yes 后对方投影 revealed=true', Boolean(peer && peer.revealed === true), peer && peer.revealed);
    check('mutual_yes 后可见更多资料（heightCm/occupation）', Boolean(
      peer && peer.heightCm !== undefined && typeof peer.occupation === 'string'
    ), peer && { heightCm: peer.heightCm, occupation: peer.occupation });
    check('mutual_yes 后仍不暴露高敏字段', leakedKeys(peer, 'peer').length === 0, leakedKeys(peer, 'peer'));

    // 决策辅助（decisionSupport）：只暴露「关于对方」的推测，双方都拿到免责声明与权衡提示。
    const dsViewA = await api('GET', '/api/matches/' + matchId, { user: USERS.a.id });
    const dsViewB = await api('GET', '/api/matches/' + matchId, { user: USERS.b.id });
    const dsOf = res => res && res.body && res.body.data && res.body.data.dialogue
      ? res.body.data.dialogue.decisionSupport
      : undefined;
    const dsA = dsOf(dsViewA);
    const dsB = dsOf(dsViewB);
    // userA/userB 顺序由仓储决定（按 userId 排序），所以只断言「视角互补 + 推断指向对方」。
    const otherSide = side => (side === 'a' ? 'b' : 'a');
    check('决策辅助存在且视角互补（A/B 视角相反）', Boolean(
      dsA && typeof dsA === 'object' && ['a', 'b'].includes(dsA.viewerSide)
      && dsB && typeof dsB === 'object' && ['a', 'b'].includes(dsB.viewerSide)
      && dsA.viewerSide !== dsB.viewerSide
    ), { a: dsA && dsA.viewerSide, b: dsB && dsB.viewerSide });
    check('决策辅助免责声明非空（A/B）', Boolean(
      dsA && typeof dsA.disclaimer === 'string' && dsA.disclaimer.length > 0
      && dsB && typeof dsB.disclaimer === 'string' && dsB.disclaimer.length > 0
    ), { a: dsA && dsA.disclaimer, b: dsB && dsB.disclaimer });
    check('决策辅助推断只关于对方（无 self-subject）', Boolean(
      dsA && Array.isArray(dsA.inferences)
      && dsA.inferences.every(item => item.subject === otherSide(dsA.viewerSide))
      && dsB && Array.isArray(dsB.inferences)
      && dsB.inferences.every(item => item.subject === otherSide(dsB.viewerSide))
    ), {
      a: { side: dsA && dsA.viewerSide, subjects: dsA && dsA.inferences && dsA.inferences.map(item => item.subject) },
      b: { side: dsB && dsB.viewerSide, subjects: dsB && dsB.inferences && dsB.inferences.map(item => item.subject) }
    });
    check('决策辅助权衡提示双方可见（shape 合法）', Boolean(
      dsA && Array.isArray(dsA.tradeoffs) && dsA.tradeoffs.every(item => Boolean(item && item.type && item.summary))
      && dsB && Array.isArray(dsB.tradeoffs) && dsB.tradeoffs.every(item => Boolean(item && item.type && item.summary))
    ), { a: dsA && dsA.tradeoffs && dsA.tradeoffs.length, b: dsB && dsB.tradeoffs && dsB.tradeoffs.length });
    check('决策辅助不含分数/百分比/权重字段', Boolean(
      dsA && !('score' in dsA) && !('weight' in dsA) && !('percentage' in dsA)
      && dsA.inferences.every(item => !('score' in item) && !('weight' in item) && item.notFact === true)
    ), dsA && Object.keys(dsA));
  } else {
    for (const name of [
      'A accept 200',
      'A 表态后对方 decision 仍不可见（peerDecision=null/pending）',
      'A 单方 accept 时 match 仍未 mutual_yes',
      'B accept 200',
      '双向 accept 后状态 mutual_yes',
      'mutual_yes 返回 dateId 或待提案',
      '同 Idempotency-Key 重放返回首次响应快照（replayed=true）',
      '业务幂等：新 key 重复表态反映当前状态（replayed=true, mutual=true）',
      'mutual_yes 后对方投影 revealed=true',
      'mutual_yes 后可见更多资料（heightCm/occupation）',
      'mutual_yes 后仍不暴露高敏字段',
      '决策辅助存在且视角互补（A/B 视角相反）',
      '决策辅助免责声明非空（A/B）',
      '决策辅助推断只关于对方（无 self-subject）',
      '决策辅助权衡提示双方可见（shape 合法）',
      '决策辅助不含分数/百分比/权重字段'
    ]) check(name, false, '无匹配');
  }

  // ---------- 8. 女方提 3 个方案 → 男方选择 → 确认 ----------
  section('约会提案与确认');
  let dateId = null;
  let selectedProposalId = null;
  let proposalStartAt = null;
  if (matchId) {
    const soon = clock();
    const slots = [3, 26, 50].map((hours, index) => {
      const start = new Date(soon.getTime() + hours * 3600_000);
      const end = new Date(start.getTime() + 90 * 60_000);
      return {
        startAt: start.toISOString(),
        endAt: end.toISOString(),
        timezone: 'Asia/Shanghai',
        placeName: ['外滩观景步道', '武康路咖啡店', '苏州河畔书店'][index],
        placeArea: '上海',
        placeNote: index === 0 ? '傍晚人少好走' : null
      };
    });
    proposalStartAt = slots[0].startAt;

    const proposeKey = randomUUID();
    const propose = await api('POST', '/api/matches/' + matchId + '/dates/proposals', {
      user: USERS.a.id,
      idempotencyKey: proposeKey,
      body: { proposals: slots, note: '按你方便的时间挑一个' }
    });
    const date = propose.body && propose.body.data && propose.body.data.date;
    expectOk('A 提交 3 个时间地点方案 200', propose, () => Boolean(date && date.id));
    check('提案后状态 proposed 且方案数=3', Boolean(date && date.status === 'proposed' && Array.isArray(date.proposals) && date.proposals.length === 3), date && { status: date.status, proposals: date.proposals && date.proposals.length });
    dateId = date && date.id;

    const proposeReplay = await api('POST', '/api/matches/' + matchId + '/dates/proposals', {
      user: USERS.a.id,
      idempotencyKey: proposeKey,
      body: { proposals: slots, note: '按你方便的时间挑一个' }
    });
    check('提案幂等重放一致（dateId 相同）', Boolean(
      proposeReplay.status === 200 && proposeReplay.body && proposeReplay.body.data
      && proposeReplay.body.data.replayed === true
      && proposeReplay.body.data.date && proposeReplay.body.data.date.id === dateId
    ), { status: proposeReplay.status, data: proposeReplay.body && proposeReplay.body.data });

    const selfSelect = dateId
      ? await api('POST', '/api/dates/' + dateId + '/select', { user: USERS.a.id, body: { proposalId: (date.proposals[0].id) } })
      : { status: 0 };
    expectError('提案方不能选择自己的方案 403', selfSelect, 403, 'FORBIDDEN');

    if (dateId) {
      const choose = await api('POST', '/api/dates/' + dateId + '/select', {
        user: USERS.b.id,
        body: { proposalId: date.proposals[0].id }
      });
      const selected = choose.body && choose.body.data && choose.body.data.date;
      expectOk('B 选择方案 200', choose, () => Boolean(selected && selected.status === 'selected'));
      selectedProposalId = selected && selected.proposals && selected.proposals[0] && selected.proposals[0].id;

      const wrongConfirm = await api('POST', '/api/dates/' + dateId + '/confirm', { user: USERS.b.id, body: { confirm: true } });
      expectError('非提案方确认被拒 403', wrongConfirm, 403, 'FORBIDDEN');

      const confirm = await api('POST', '/api/dates/' + dateId + '/confirm', { user: USERS.a.id, body: { confirm: true } });
      const confirmed = confirm.body && confirm.body.data && confirm.body.data.date;
      expectOk('A 确认约会 200', confirm, () => Boolean(confirmed && confirmed.status === 'confirmed'));
    } else {
      for (const name of ['B 选择方案 200', '非提案方确认被拒 403', 'A 确认约会 200']) check(name, false, '无 dateId');
    }
  } else {
    for (const name of [
      'A 提交 3 个时间地点方案 200',
      '提案后状态 proposed 且方案数=3',
      '提案幂等重放一致（dateId 相同）',
      '提案方不能选择自己的方案 403',
      'B 选择方案 200',
      '非提案方确认被拒 403',
      'A 确认约会 200'
    ]) check(name, false, '无匹配');
  }

  // ---------- 9. 约会完成 ----------
  section('约会结案');
  if (dateId) {
    const early = await api('POST', '/api/dates/' + dateId + '/complete', { user: USERS.a.id, body: { occurred: true } });
    expectError('约会未开始不能结案 409/400', early, 409, 'STATE_INVALID');

    advance(4 * 3600_000); // 跨过第一个方案的开始时间
    const complete = await api('POST', '/api/dates/' + dateId + '/complete', {
      user: USERS.a.id,
      body: { occurred: true, note: '聊得很开心，逛了外滩' }
    });
    expectOk('约会开始后结案 200', complete, res => res.body.data && res.body.data.date && res.body.data.date.status === 'completed');

    const listDates = await api('GET', '/api/dates?scope=completed', { user: USERS.b.id });
    check('B 的已完成约会列表含该约会', Boolean(
      listDates.status === 200 && listDates.body && listDates.body.data
      && Array.isArray(listDates.body.data.items)
      && listDates.body.data.items.some(item => item.id === dateId)
    ), listDates.body && listDates.body.data);
  } else {
    for (const name of ['约会未开始不能结案 409/400', '约会开始后结案 200', 'B 的已完成约会列表含该约会']) check(name, false, '无 dateId');
  }

  // ---------- 10. 反馈 ----------
  section('约会反馈');
  if (dateId) {
    const feedbackKey = randomUUID();
    const feedbackA = await api('POST', '/api/feedback', {
      user: USERS.a.id,
      idempotencyKey: feedbackKey,
      body: { dateId, met: true, safety: 'safe', wouldMeetAgain: 'yes', rating: 5, note: '本人比照片更好聊' }
    });
    const fbA = feedbackA.body && feedbackA.body.data && feedbackA.body.data.feedback;
    expectOk('A 提交反馈 200', feedbackA, () => Boolean(fbA && fbA.id));

    const feedbackReplay = await api('POST', '/api/feedback', {
      user: USERS.a.id,
      idempotencyKey: feedbackKey,
      body: { dateId, met: true, safety: 'safe', wouldMeetAgain: 'yes', rating: 5, note: '本人比照片更好聊' }
    });
    check('反馈幂等重放一致（同一 feedback id）', Boolean(
      feedbackReplay.status === 200 && feedbackReplay.body && feedbackReplay.body.data
      && feedbackReplay.body.data.replayed === true
      && feedbackReplay.body.data.feedback && feedbackReplay.body.data.feedback.id === (fbA && fbA.id)
    ), { status: feedbackReplay.status, data: feedbackReplay.body && feedbackReplay.body.data });

    const feedbackB = await api('POST', '/api/feedback', {
      user: USERS.b.id,
      idempotencyKey: randomUUID(),
      body: { dateId, met: true, safety: 'safe', wouldMeetAgain: 'maybe', rating: 4 }
    });
    expectOk('B 提交反馈 200', feedbackB);

    const listFeedback = await api('GET', '/api/feedback', { user: USERS.a.id });
    const mine = listFeedback.body && listFeedback.body.data && listFeedback.body.data.items;
    check('反馈列表只给结论：mine 可见、peerSubmitted=true、不含对方内容', Boolean(
      listFeedback.status === 200 && Array.isArray(mine)
      && mine.length >= 1
      && mine[0].peerSubmitted === true
      && mine[0].feedback && mine[0].feedback.note !== undefined
    ), mine && mine[0]);
  } else {
    for (const name of ['A 提交反馈 200', '反馈幂等重放一致（同一 feedback id）', 'B 提交反馈 200', '反馈列表只给结论：mine 可见、peerSubmitted=true、不含对方内容']) check(name, false, '无 dateId');
  }

  // ---------- 11. 举报 / 拉黑（放最后，不改动已完成的状态机证据） ----------
  section('举报与拉黑');
  if (matchId) {
    const reportKey = randomUUID();
    const reportBody = { targetUserId: USERS.b.id, matchId, reason: 'spam', detail: 'E2E 冒烟举报（自动化）' };
    const report = await api('POST', '/api/reports', { user: USERS.a.id, idempotencyKey: reportKey, body: reportBody });
    const reportData = report.body && report.body.data && report.body.data.report;
    expectOk('A 举报 B 200', report, () => Boolean(reportData && reportData.id));

    const reportReplay = await api('POST', '/api/reports', { user: USERS.a.id, idempotencyKey: reportKey, body: reportBody });
    check('举报幂等重放一致（同一 report id）', Boolean(
      reportReplay.status === 200 && reportReplay.body && reportReplay.body.data
      && reportReplay.body.data.replayed === true
      && reportReplay.body.data.report && reportReplay.body.data.report.id === (reportData && reportData.id)
    ), { status: reportReplay.status, data: reportReplay.body && reportReplay.body.data });

    const blockKey = randomUUID();
    const blockBody = { targetUserId: USERS.b.id, matchId, reason: 'E2E 冒烟拉黑' };
    const block = await api('POST', '/api/blocks', { user: USERS.a.id, idempotencyKey: blockKey, body: blockBody });
    expectOk('A 拉黑 B 200', block, res => Boolean(res.body.data && res.body.data.block));

    const blockReplay = await api('POST', '/api/blocks', { user: USERS.a.id, idempotencyKey: blockKey, body: blockBody });
    check('拉黑幂等重放一致', Boolean(
      blockReplay.status === 200 && blockReplay.body && blockReplay.body.data && blockReplay.body.data.replayed === true
    ), { status: blockReplay.status, data: blockReplay.body && blockReplay.body.data });
  } else {
    for (const name of ['A 举报 B 200', '举报幂等重放一致（同一 report id）', 'A 拉黑 B 200', '拉黑幂等重放一致']) check(name, false, '无匹配');
  }

  // ---------- 12. 通知 ----------
  section('通知');
  const notificationsA = await api('GET', '/api/notifications', { user: USERS.a.id });
  const itemsA = notificationsA.body && notificationsA.body.data && notificationsA.body.data.items;
  check('A 收到通知（含 decision_needed 或 date 事件）', Boolean(
    notificationsA.status === 200 && Array.isArray(itemsA) && itemsA.length >= 1
    && itemsA.some(item => ['decision_needed', 'mutual_yes', 'date_selected', 'date_confirmed', 'date_completed', 'feedback_request'].includes(item.type))
  ), itemsA && itemsA.map(item => item.type).slice(0, 12));
  check('通知未读计数可用', Boolean(
    notificationsA.body && notificationsA.body.data && typeof notificationsA.body.data.unreadCount === 'number'
  ), notificationsA.body && notificationsA.body.data && notificationsA.body.data.unreadCount);

  const notificationsB = await api('GET', '/api/notifications', { user: USERS.b.id });
  check('B 收到通知（含对方已表态或约会议程）', Boolean(
    notificationsB.status === 200 && notificationsB.body && notificationsB.body.data
    && Array.isArray(notificationsB.body.data.items) && notificationsB.body.data.items.length >= 1
  ), notificationsB.body && notificationsB.body.data && notificationsB.body.data.items && notificationsB.body.data.items.map(item => item.type));

  const markRead = await api('POST', '/api/notifications', {
    user: USERS.a.id,
    body: { ids: (itemsA || []).map(item => item.id), read: true }
  });
  expectOk('通知标记已读 200', markRead);
}

// ---------------- 入口 ----------------

(async () => {
  const startedAt = Date.now();
  let fatal = null;
  try {
    await main();
  } catch (error) {
    fatal = error;
    console.error('\nE2E 异常终止：' + (error && error.message ? error.message : String(error)));
    if (error && error.stack && VERBOSE) console.error(error.stack);
  }

  const total = passCount + failCount;
  console.log('\n==================================================');
  console.log('E2E driver=' + DRIVER + ' checks=' + total + ' PASS=' + passCount + ' FAIL=' + failCount + ' 用时 ' + ((Date.now() - startedAt) / 1000).toFixed(1) + 's');
  if (failCount > 0) {
    console.log('失败项：');
    for (const item of checks.filter(entry => !entry.ok)) {
      console.log('  - ' + item.name + ' :: ' + brief(item.evidence));
    }
  }
  if (fatal) {
    console.log('终止原因：' + brief(fatal && (fatal.code || fatal.message)));
    console.log('RESULT: FAIL（运行期异常）');
    process.exitCode = 1;
    return;
  }
  const ok = failCount === 0 && total > 0;
  console.log('RESULT: ' + (ok ? 'PASS' : 'FAIL'));
  process.exitCode = ok ? 0 : 1;
})();
