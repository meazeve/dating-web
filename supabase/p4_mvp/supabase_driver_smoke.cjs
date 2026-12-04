'use strict';

/**
 * Supabase 仓储驱动 × 本地真实栈 冒烟验证
 * ------------------------------------------------------------------
 * 证据等级：真实执行（本地 Kong + PostgREST + Postgres）。
 * 只使用 service_role key（从本地 auth 容器现场签发，绝不打印/落盘）。
 *
 * 用法：node supabase/p4_mvp/supabase_driver_smoke.cjs
 * 或：  SUPABASE_URL=... P4_SERVICE_KEY=... node supabase/p4_mvp/supabase_driver_smoke.cjs
 *
 * 覆盖：ensureUser 幂等、saveProfile 乐观锁 409、投影仅 4 键、
 * onboarding 起会话→S4→confirm 幂等、matching 建对/重复 409/表态/after_mutual 投影、
 * 举报/拉黑/通知/consent/config/idempotency。结束删除测试用户（级联清理）。
 */

const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const BASE = (process.env.SUPABASE_URL || 'http://127.0.0.1:54321').replace(/\/+$/, '');
const TAG = `smoke-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

function localServiceKey() {
  let secret = process.env.P4_JWT_SECRET;
  if (!secret) {
    try {
      secret = execFileSync('docker', ['exec', 'supabase_auth_local-p1', 'printenv', 'GOTRUE_JWT_SECRET'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
    } catch {
      secret = '';
    }
  }
  if (!secret) return process.env.P4_SERVICE_KEY || '';
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: 'HS256', typ: 'JWT' });
  const payload = b64({
    iss: 'supabase-demo', aud: 'authenticated', role: 'service_role', iat: now, exp: now + 3600
  });
  return `${header}.${payload}.${crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')}`;
}

const SERVICE_KEY = (process.env.P4_SERVICE_KEY || '').trim() || localServiceKey();
if (!SERVICE_KEY) {
  console.error('缺少 service key：无法读取本地 JWT secret，也未提供 P4_SERVICE_KEY');
  process.exit(2);
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
}

async function admin(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let payload = null;
  if (text) { try { payload = JSON.parse(text); } catch { payload = text; } }
  return { status: res.status, payload };
}

async function createUser(label) {
  const email = `${TAG}-${label}@example.invalid`;
  const password = crypto.randomBytes(12).toString('base64url');
  const created = await admin('POST', '/auth/v1/admin/users', { email, password, email_confirm: true });
  if (created.status >= 300 || !created.payload || !created.payload.id) {
    throw new Error(`创建测试用户失败 ${label}: ${created.status}`);
  }
  return { id: created.payload.id, email };
}

const path = require('node:path');
const { createRepositories, RepositoryError } = require(path.join(__dirname, '../../backend/repositories/index.cjs'));

async function codeOf(fn) {
  try {
    await fn();
    return { code: null, http: null };
  } catch (err) {
    return { code: err && err.code, http: err && err.http, message: String(err && err.message).slice(0, 120) };
  }
}

function answeredFields() {
  return {
    display_name: { status: 'answered', value: '烟测小A' },
    gender: { status: 'answered', value: 'female', confidence: 0.9 },
    birth_date: { status: 'answered', value: '1994-05-01' },
    city: { status: 'answered', value: '上海' },
    height_cm: { status: 'answered', value: 165 },
    education_level: { status: 'answered', value: 'master' },
    occupation: { status: 'answered', value: '设计师' },
    relationship_status: { status: 'answered', value: ['long_term'] },
    wants_kids: { status: 'answered', value: 'maybe' },
    gender_preference: { status: 'answered', value: ['male'], confidence: 0.9 }
  };
}

async function main() {
  const a = await createUser('a');
  const b = await createUser('b');
  const created = [a, b];
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    const deleteStatuses = [];
    for (const user of created) {
      const res = await admin('DELETE', `/auth/v1/admin/users/${user.id}`);
      deleteStatuses.push(res.status);
    }
    const ids = created.map((u) => u.id).join(',');
    const remain = await admin('GET', `/rest/v1/p1_profiles?select=user_id&user_id=in.(${ids})`);
    const remainMatches = await admin('GET', `/rest/v1/mvp_match?select=id&or=(user_a.in.(${ids}),user_b.in.(${ids}))`);
    check('测试用户清理', Array.isArray(remain.payload) && remain.payload.length === 0
      && Array.isArray(remainMatches.payload) && remainMatches.payload.length === 0,
    `delete=${deleteStatuses.join('/')} profiles=${Array.isArray(remain.payload) ? remain.payload.length : 'n/a'} matches=${Array.isArray(remainMatches.payload) ? remainMatches.payload.length : 'n/a'}`);
  };

  try {
    await runChecks(a, b);
  } finally {
    await cleanup();
  }

  const passed = results.filter((r) => r.ok).length;
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}\t${r.name}\t${r.detail}`);
  console.log(`\n${passed}/${results.length} supabase 驱动冒烟用例通过`);
  if (passed !== results.length) process.exitCode = 1;
}

async function runChecks(a, b) {
  const repos = createRepositories({
    driver: 'supabase',
    env: {
      SUPABASE_URL: BASE,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
      SUPABASE_ANON_KEY: ''
    }
  });

  // 1. ensureUser 幂等 + 不可自我提权
  {
    const first = await repos.users.ensureUser({ userId: a.id, email: a.email, roleHint: 'admin' });
    const second = await repos.users.ensureUser({ userId: a.id, email: a.email });
    check('ensureUser 幂等且 roleHint 不提权',
      first.userId === a.id && second.userId === a.id && first.role === 'user' && second.role === 'user',
      `role=${first.role}`);
    await repos.users.ensureUser({ userId: b.id, email: b.email });
  }

  // 2. saveProfile 乐观锁
  {
    const fields = { display_name: '烟测小A', gender: 'female', birth_date: '1994-05-01', city: '上海' };
    const v1 = await repos.profiles.saveProfile({ userId: a.id, expectedVersion: 0, fields });
    const stale = await codeOf(() => repos.profiles.saveProfile({ userId: a.id, expectedVersion: 0, fields: { city: '北京' } }));
    const v2 = await repos.profiles.saveProfile({ userId: a.id, expectedVersion: v1.profileVersion, fields: { city: '杭州' } });
    check('saveProfile 版本推进 + 旧版本 409',
      v1.profileVersion === 1 && v2.profileVersion === 2 && stale.code === 'CONFLICT' && stale.http === 409,
      `v1=${v1.profileVersion} v2=${v2.profileVersion} stale=${stale.code}/${stale.http}`);
    check('saveProfile 落 p1_profiles 并可读回', v2.city === '杭州', `city=${v2.city}`);
    await repos.profiles.saveProfile({ userId: b.id, expectedVersion: 0, fields: fields });
  }

  // 3. 投影只 4 键
  {
    const proj = await repos.profiles.getProjection({ viewerId: a.id, targetUserId: a.id, stage: 'match_card' });
    const keys = Object.keys(proj).sort();
    check('match_card 投影仅 userId/displayName/ageBand/city',
      keys.join(',') === 'ageBand,city,displayName,userId' && proj.ageBand === '30-34'
      && !('birthDate' in proj) && !('gender' in proj),
      `keys=${keys.join(',')} ageBand=${proj.ageBand}`);
  }

  // 4. onboarding 起会话 → S4 → confirm 幂等
  {
    const { session } = await repos.onboarding.startOrResume({ userId: a.id });
    const msg = await repos.onboarding.appendMessage({
      sessionId: session.id, userId: a.id, role: 'user', content: '我在上海做设计',
      clientMessageId: crypto.randomUUID()
    });
    await repos.onboarding.updateSessionState({ userId: a.id, sessionId: session.id, state: 'S4_confirm' });
    const draft = await repos.onboarding.getDraft(a.id);
    const key = crypto.randomUUID();
    const args = {
      userId: a.id, sessionId: session.id, confirmIdempotencyKey: key,
      draftVersion: draft ? draft.versionNo : 0,
      fields: answeredFields(), openQuestions: [], termsVersion: '2026-12-01'
    };
    const first = await repos.onboarding.confirm(args);
    const replay = await repos.onboarding.confirm(args);
    const own = await repos.profiles.getOwn(a.id);
    check('onboarding confirm 真实落库 + 幂等重放 + 入池',
      Boolean(msg.id) && first.replayed === false && first.admitted === true
      && replay.replayed === true && replay.versionNo === first.versionNo
      && own.onboardingCompleted === true && own.displayName === '烟测小A',
      `admitted=${first.admitted} v=${first.versionNo} replay=${replay.replayed}`);
  }

  // 5. matching：建对 / 重复 409 / 未表态不可投影 / 互相接受后 after_mutual
  {
    const match = await repos.matching.createMatch({ userA: a.id, userB: b.id, score: 88 });
    const dup = await codeOf(() => repos.matching.createMatch({ userA: b.id, userB: a.id, score: 90 }));
    await repos.matching.updateMatchStatus({ matchId: match.id, status: 'awaiting_decision' });
    const beforeDecision = await codeOf(() => repos.profiles.getProjection({
      viewerId: b.id, targetUserId: a.id, stage: 'after_mutual'
    }));
    await repos.matching.setDecision({ matchId: match.id, userId: b.id, decision: 'accept' });
    const closed = await codeOf(() => repos.matching.setDecision({ matchId: match.id, userId: b.id, decision: 'decline' }));
    await repos.matching.setDecision({ matchId: match.id, userId: a.id, decision: 'accept' });
    const after = await repos.profiles.getProjection({ viewerId: b.id, targetUserId: a.id, stage: 'after_mutual' });
    const current = await repos.matching.getCurrentMatch(b.id);
    check('无序用户对唯一 + 重复建对 409', dup.code === 'CONFLICT' && dup.http === 409, `dup=${dup.code}/${dup.http}`);
    check('未互相接受时 after_mutual 拒绝 + 已表态不可改', beforeDecision.code === 'CONFLICT' && closed.code === 'DECISION_CLOSED',
      `before=${beforeDecision.code} closed=${closed.code}`);
    check('互相接受后 after_mutual 投影含扩展字段',
      after.educationLevel === 'master' && after.bioText === '' && current.status === 'mutual_yes',
      `edu=${after.educationLevel} status=${current.status}`);
  }

  // 6. 通知 / 举报 / 拉黑 / consent / config / idempotency
  {
    const note = await repos.notifications.create({
      userId: b.id, type: 'match_new', title: '有人对你心动',
      payload: { email: 'leak@example.invalid', birth_date: '1994-05-01', score: 88 }
    });
    const unread = await repos.notifications.countUnread(b.id);
    const listed = await repos.notifications.list({ userId: b.id, limit: 10 });
    await repos.notifications.markRead({ userId: b.id, ids: [note.id] });
    const afterRead = await repos.notifications.countUnread(b.id);
    const leak = JSON.stringify(listed);
    check('通知创建/未读/已读 + payload 脱敏',
      unread === 1 && afterRead === 0 && !leak.includes('leak@example.invalid') && !leak.includes('birth_date'),
      `unread=${unread}->0 脱敏=${!leak.includes('leak@example.invalid')}`);

    const report = await repos.safety.createReport({
      reporterId: b.id, targetUserId: a.id, reason: 'harassment', detail: '烟测'
    });
    // 契约 §9.9：同一 reporter+target 已有 open 举报时返回已有记录（200, replayed），不重复建
    const dupReport = await repos.safety.createReport({
      reporterId: b.id, targetUserId: a.id, reason: 'harassment', detail: '重复'
    });
    const block = await repos.safety.createBlock({ blockerId: b.id, blockedId: a.id, reason: '烟测' });
    const blocked = await repos.safety.isBlocked({ userIdA: a.id, userIdB: b.id });
    check('举报去重返回同一条 + 拉黑双向生效',
      Boolean(report.id) && dupReport.id === report.id && Boolean(block.id) && blocked === true,
      `report=${report.id ? 'ok' : 'x'} dupSame=${dupReport.id === report.id} blocked=${blocked}`);

    await repos.consents.upsert({ userId: a.id, type: 'terms', version: '2026-12-01', granted: true });
    const hasConsent = await repos.consents.has({ userId: a.id, type: 'terms', version: '2026-12-01' });
    const config = await repos.config.getPublic();
    check('consent 落库 + 公开配置可读',
      hasConsent === true && config && typeof config === 'object' && Object.keys(config).length > 0,
      `consent=${hasConsent} configKeys=${Object.keys(config).length}`);

    await repos.idempotency.put({
      scope: 'http', key: 'smoke-1', userId: a.id, method: 'POST', path: '/x',
      requestHash: 'hash-smoke-1',
      response: { ok: true }, status: 200, expiresAt: new Date(Date.now() + 3600_000)
    });
    const record = await repos.idempotency.get({ scope: 'http', key: 'smoke-1', userId: a.id });
    const conflict = await codeOf(() => repos.idempotency.put({
      scope: 'http', key: 'smoke-1', userId: a.id, method: 'POST', path: '/x',
      requestHash: 'hash-smoke-2', response: { ok: false }, status: 200,
      expiresAt: new Date(Date.now() + 3600_000)
    }));
    check('idempotency 重放同一结果 + 同键不同 body 冲突',
      Boolean(record) && record.response && record.response.ok === true && conflict.code === 'IDEMPOTENCY_CONFLICT',
      `status=${record && record.status} conflict=${conflict.code}`);
  }
}

main().catch((err) => {
  console.error('冒烟异常：', err instanceof RepositoryError
    ? `${err.code}/${err.http} ${String(err.message).slice(0, 300)}`
    : String(err && err.message).slice(0, 300));
  process.exitCode = 1;
});
