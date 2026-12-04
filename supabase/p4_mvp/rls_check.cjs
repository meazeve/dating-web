'use strict';

/**
 * P4 真实 RLS 验证脚本（仅本地 Supabase 栈）
 * ------------------------------------------------------------------
 * 证据等级：真实执行（需要本地栈已启动且已按 §3.2 应用 p1→p4）。
 * 不写入任何密钥：默认从本地 auth 容器读取 JWT secret 后现场签发
 * anon/service_role key；也可以显式传 P4_ANON_KEY / P4_SERVICE_KEY。
 *
 * 用法：
 *   node supabase/p4_mvp/rls_check.cjs
 *   SUPABASE_URL=http://127.0.0.1:54321 P4_ANON_KEY=... P4_SERVICE_KEY=... node supabase/p4_mvp/rls_check.cjs
 *
 * 覆盖：
 *   1) A 不能读 B 资料；2) A 不能改 B；3) 匹配参与者可读、非参与者拒绝；
 *   4) 未发布 match 不可读；5) decision 只看自己；6) peer_projection 只回 age_band；
 *   7) 举报/封禁接口不向 authenticated 开放；8) 匿名请求拒绝。
 * 结束时删除测试用户（级联清理）。
 */

const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const BASE = (process.env.SUPABASE_URL || 'http://127.0.0.1:54321').replace(/\/+$/, '');
const RUN_TAG = `rls-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function signJwt(secret, payload) {
  const header = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64(payload);
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function localKeys() {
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
  if (!secret) return null;
  const now = Math.floor(Date.now() / 1000);
  const base = { iss: 'supabase-demo', aud: 'authenticated', iat: now, exp: now + 3600 };
  return {
    anon: signJwt(secret, { ...base, role: 'anon' }),
    service: signJwt(secret, { ...base, role: 'service_role' })
  };
}

const keys = (process.env.P4_ANON_KEY && process.env.P4_SERVICE_KEY)
  ? { anon: process.env.P4_ANON_KEY, service: process.env.P4_SERVICE_KEY }
  : localKeys();

if (!keys) {
  console.error('缺少 key：无法从本地 auth 容器读取 JWT secret，也没有 P4_ANON_KEY/P4_SERVICE_KEY');
  process.exit(2);
}

async function http(method, path, { token, apikey, body, prefer } = {}) {
  const headers = { Accept: 'application/json' };
  const key = apikey || keys.anon;
  headers.apikey = key;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${BASE}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let payload = null;
  if (text) { try { payload = JSON.parse(text); } catch { payload = text; } }
  return { status: res.status, payload };
}

const service = (method, path, opts = {}) => http(method, path, { ...opts, apikey: keys.service, token: keys.service });
const asUser = (token, method, path, opts = {}) => http(method, path, { ...opts, token });

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
}

async function createUser(label) {
  const email = `${RUN_TAG}-${label}@example.invalid`;
  const password = crypto.randomBytes(12).toString('base64url');
  const created = await service('POST', '/auth/v1/admin/users', {
    body: { email, password, email_confirm: true }
  });
  if (created.status >= 300 || !created.payload || !created.payload.id) {
    throw new Error(`创建测试用户失败 ${label}: ${created.status} ${String(created.payload && created.payload.message) || ''}`);
  }
  const login = await http('POST', '/auth/v1/token?grant_type=password', {
    body: { email, password }
  });
  if (login.status >= 300 || !login.payload || !login.payload.access_token) {
    throw new Error(`登录测试用户失败 ${label}: ${login.status}`);
  }
  return { id: created.payload.id, email, token: login.payload.access_token };
}

function pick(...values) {
  for (const value of values) if (value !== undefined && value !== null) return value;
  return null;
}

async function main() {
  const [a, b, c] = [await createUser('a'), await createUser('b'), await createUser('c')];
  const created = [a, b, c];
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    for (const user of created) {
      await service('DELETE', `/auth/v1/admin/users/${user.id}`);
    }
    const ids = created.map((user) => user.id).join(',');
    const remainProfiles = await service('GET', `/rest/v1/p1_profiles?select=user_id&user_id=in.(${ids})`);
    const remainUsers = await service('GET', `/rest/v1/mvp_app_user?select=user_id&user_id=in.(${ids})`);
    const remainMatches = await service('GET', `/rest/v1/mvp_match?select=id&or=(user_a.in.(${ids}),user_b.in.(${ids}))`);
    check('测试用户清理（级联删除 profile/app_user/match）',
      remainProfiles.payload.length === 0 && remainUsers.payload.length === 0 && remainMatches.payload.length === 0,
      `profiles=${remainProfiles.payload.length} app_user=${remainUsers.payload.length} matches=${remainMatches.payload.length}`);
  };

  try {
    await runChecks({ a, b, c });
  } finally {
    await cleanup();
  }

  const passed = results.filter((row) => row.ok).length;
  for (const row of results) {
    console.log(`${row.ok ? 'PASS' : 'FAIL'}\t${row.name}\t${row.detail}`);
  }
  console.log(`\n${passed}/${results.length} RLS 用例通过`);
  if (passed !== results.length) process.exitCode = 1;
}

async function runChecks({ a, b, c }) {
  const pairA = a.id < b.id ? [a.id, b.id] : [b.id, a.id];
  const pairC = b.id < c.id ? [b.id, c.id] : [c.id, b.id];

  // ---------- 数据准备（service_role） ----------
  for (const user of [a, b, c]) {
    await service('POST', '/rest/v1/rpc/ensure_user', {
      body: { p_user_id: user.id, p_email: user.email }
    });
  }
  const profile = (displayName, gender, pref) => ({
    display_name: displayName, gender, birth_date: '1995-03-04',
    city: '上海', height_cm: 168, education_level: 'master',
    occupation: '设计师', relationship_status: ['long_term'],
    wants_kids: 'maybe', intro: 'bio', expect: 'expect',
    gender_preference: pref
  });
  await service('POST', '/rest/v1/p1_profiles', {
    body: [
      { user_id: a.id, ...profile('Alice', 'female', ['male']) },
      { user_id: b.id, ...profile('Bob', 'male', ['female']) },
      { user_id: c.id, ...profile('Carol', 'female', ['male']) }
    ],
    prefer: 'return=minimal'
  });

  const nowIso = new Date().toISOString();
  const published = await service('POST', '/rest/v1/mvp_match', {
    body: {
      user_a: pairA[0], user_b: pairA[1], status: 'awaiting_decision',
      score: 80, published_at: nowIso,
      decision_due_at: new Date(Date.now() + 72 * 3600 * 1000).toISOString()
    },
    prefer: 'return=representation'
  });
  if (!published.payload || !published.payload[0]) throw new Error('创建 match 失败');
  const matchId = published.payload[0].id;

  const decisionsSeed = await service('POST', '/rest/v1/mvp_match_decision', {
    body: [
      { match_id: matchId, user_id: a.id, decision: 'accept', decided_at: nowIso },
      { match_id: matchId, user_id: b.id, decision: 'pending', decided_at: null }
    ],
    prefer: 'return=representation'
  });
  if (decisionsSeed.status >= 300) {
    throw new Error(`初始化 decision 失败: ${decisionsSeed.status} ${JSON.stringify(decisionsSeed.payload).slice(0, 200)}`);
  }

  const draft = await service('POST', '/rest/v1/mvp_match', {
    body: {
      user_a: pairC[0], user_b: pairC[1], status: 'pending_dialogue', score: 60
    },
    prefer: 'return=representation'
  });
  const unpublishedMatchId = draft.payload[0].id;

  const dialogue = await service('POST', '/rest/v1/mvp_dialogue_session', {
    body: { match_id: matchId, status: 'done', round_count: 1 },
    prefer: 'return=representation'
  });
  const dialogueSessionId = dialogue.payload[0].id;
  await service('POST', '/rest/v1/mvp_dialogue_message', {
    body: { session_id: dialogueSessionId, round: 1, speaker: 'a_agent', content: '烟测对话' },
    prefer: 'return=minimal'
  });

  // ---------- 1. A 不能读 B 资料 ----------
  {
    const readB = await asUser(a.token, 'GET', `/rest/v1/p1_profiles?select=user_id,city&user_id=eq.${b.id}`);
    const own = await asUser(a.token, 'GET', `/rest/v1/p1_profiles?select=user_id&user_id=eq.${a.id}`);
    check('authenticated 只能读自己资料（A 读 B 返回 0 行 / A 读自己 1 行）',
      readB.status === 200 && Array.isArray(readB.payload) && readB.payload.length === 0
      && Array.isArray(own.payload) && own.payload.length === 1
      && own.payload[0].user_id === a.id,
      `A读B=${readB.status}/${Array.isArray(readB.payload) ? readB.payload.length : 'n/a'} A读自己=${own.status}/${Array.isArray(own.payload) ? own.payload.length : 'n/a'}`);
  }

  // ---------- 2. A 不能改 B ----------
  {
    const ownPatch = await asUser(a.token, 'PATCH', `/rest/v1/p1_profiles?user_id=eq.${a.id}`, {
      body: { city: '上海' }, prefer: 'return=representation'
    });
    check('authenticated 可写本人资料（A 改自己影响 1 行）',
      ownPatch.status < 300 && Array.isArray(ownPatch.payload) && ownPatch.payload.length === 1,
      `PATCH自己=${ownPatch.status}/${Array.isArray(ownPatch.payload) ? ownPatch.payload.length : 'n/a'}`);

    const patch = await asUser(a.token, 'PATCH', `/rest/v1/p1_profiles?user_id=eq.${b.id}`, {
      body: { city: '被篡改' }, prefer: 'return=representation'
    });
    const verify = await service('GET', `/rest/v1/p1_profiles?select=city&user_id=eq.${b.id}`);
    const city = verify.payload && verify.payload[0] ? verify.payload[0].city : null;
    check('authenticated 不能改他人资料（A 改 B 影响 0 行且值未变）',
      patch.status < 300 && Array.isArray(patch.payload) && patch.payload.length === 0 && city === '上海',
      `PATCH=${patch.status} 影响行=${Array.isArray(patch.payload) ? patch.payload.length : 'n/a'} city=${city}`);
  }

  // ---------- 3. match 参与者可读、非参与者拒绝、未发布不可读 ----------
  {
    const participant = await asUser(a.token, 'GET', `/rest/v1/mvp_match?select=id&id=eq.${matchId}`);
    const outsider = await asUser(c.token, 'GET', `/rest/v1/mvp_match?select=id&id=eq.${matchId}`);
    const unpublished = await asUser(b.token, 'GET', `/rest/v1/mvp_match?select=id&id=eq.${unpublishedMatchId}`);
    check('match 只对参与者且已发布可见（A=1, C=0, 未发布=0）',
      participant.status === 200 && participant.payload.length === 1
      && outsider.status === 200 && outsider.payload.length === 0
      && unpublished.status === 200 && unpublished.payload.length === 0,
      `A=${participant.payload.length} C=${outsider.payload.length} 未发布=${unpublished.payload.length}`);
  }

  // ---------- 4. decision 只看自己 ----------
  {
    const decisions = await asUser(a.token, 'GET', `/rest/v1/mvp_match_decision?select=user_id,decision&match_id=eq.${matchId}`);
    const ownOnly = Array.isArray(decisions.payload)
      && decisions.payload.length === 1
      && decisions.payload[0].user_id === a.id;
    check('decision 只暴露本人（看不到对方 pending/accept）', ownOnly,
      `行数=${Array.isArray(decisions.payload) ? decisions.payload.length : 'n/a'}`);
  }

  // ---------- 5. 对话只对已发布 match 的双方可读 ----------
  {
    const aSession = await asUser(a.token, 'GET', `/rest/v1/mvp_dialogue_session?select=id&id=eq.${dialogueSessionId}`);
    const bMsg = await asUser(b.token, 'GET', `/rest/v1/mvp_dialogue_message?select=id,content&session_id=eq.${dialogueSessionId}`);
    const outsiderMsg = await asUser(c.token, 'GET', `/rest/v1/mvp_dialogue_message?select=id&session_id=eq.${dialogueSessionId}`);
    const writeSession = await asUser(a.token, 'PATCH', `/rest/v1/mvp_dialogue_session?id=eq.${dialogueSessionId}`, {
      body: { status: 'failed' }, prefer: 'return=representation'
    });
    check('对话只对匹配双方可读且不可写（A=1, B消息=1, C=0, 写=403）',
      aSession.payload.length === 1 && bMsg.payload.length === 1 && outsiderMsg.payload.length === 0
      && writeSession.status >= 400,
      `A=${aSession.payload.length} Bmsg=${bMsg.payload.length} C=${outsiderMsg.payload.length} write=${writeSession.status}`);
  }

  // ---------- 6. peer_projection 只回 age_band，且拒绝他人视角 ----------
  {
    const ok = await asUser(a.token, 'POST', '/rest/v1/rpc/peer_projection', {
      body: { p_viewer: a.id, p_target: b.id, p_stage: 'match_card' }
    });
    const row = Array.isArray(ok.payload) ? ok.payload[0] : ok.payload;
    const keys = row ? Object.keys(row) : [];
    const noSensitive = !keys.some((key) => ['birth_date', 'gender', 'gender_preference'].includes(key));
    const hasAgeBand = Boolean(row && (row.age_band === '30-34' || row.age_band === '35-39'));
    // 函数列固定返回全部列名，但非 after_mutual 阶段其余隐私列必须为 null
    const extraFields = ['height_cm', 'education_level', 'occupation', 'relationship_status', 'wants_kids', 'bio_text', 'expect_text', 'tags'];
    const extrasNull = Boolean(row) && extraFields.every((key) => row[key] === null);
    check('peer_projection(match_card) 只返回 userId/display_name/age_band/city，其余隐私列为 null',
      ok.status === 200 && noSensitive && hasAgeBand && extrasNull,
      `status=${ok.status} age_band=${row && row.age_band} 额外列全空=${extrasNull}`);

    const spoof = await asUser(c.token, 'POST', '/rest/v1/rpc/peer_projection', {
      body: { p_viewer: a.id, p_target: b.id, p_stage: 'match_card' }
    });
    check('peer_projection 拒绝伪造 viewer（C 以 A 视角调用）', spoof.status >= 400,
      `status=${spoof.status}`);

    const notDecided = await asUser(b.token, 'POST', '/rest/v1/rpc/peer_projection', {
      body: { p_viewer: b.id, p_target: a.id, p_stage: 'match_card' }
    });
    const notDecidedRow = Array.isArray(notDecided.payload) ? notDecided.payload[0] : notDecided.payload;
    // 产品决策 2026-12-04：候选卡阶段即应可见低敏投影；未表态也必须能看 name/age_band/city。
    check('peer_projection 未表态时仍可看候卡低敏字段（B 仍 pending）',
      notDecided.status === 200 && Boolean(notDecidedRow && notDecidedRow.age_band),
      `status=${notDecided.status} age_band=${notDecidedRow && notDecidedRow.age_band}`);
  }

  // ---------- 6. 举报/封禁/审计不对 authenticated 开放；不能改 match ----------
  {
    const reports = await asUser(a.token, 'GET', '/rest/v1/mvp_report?select=id');
    const bans = await asUser(a.token, 'GET', '/rest/v1/mvp_ban?select=id');
    const audit = await asUser(a.token, 'GET', '/rest/v1/mvp_audit_log?select=id');
    const patchMatch = await asUser(a.token, 'PATCH', `/rest/v1/mvp_match?id=eq.${matchId}`, {
      body: { status: 'cancelled' }, prefer: 'return=representation'
    });
    const statusAfter = await service('GET', `/rest/v1/mvp_match?select=status&id=eq.${matchId}`);
    check('举报/封禁/审计只经 service_role，authenticated 不可读写',
      reports.status >= 400 && bans.status >= 400 && audit.status >= 400,
      `report=${reports.status} ban=${bans.status} audit=${audit.status}`);
    check('authenticated 不能改 match 状态',
      patchMatch.status >= 400 && statusAfter.payload[0].status === 'awaiting_decision',
      `PATCH=${patchMatch.status} status=${statusAfter.payload[0].status}`);
  }

  // ---------- 7. 匿名拒绝 ----------
  {
    const profiles = await http('GET', '/rest/v1/p1_profiles?select=user_id&limit=1');
    const matches = await http('GET', '/rest/v1/mvp_match?select=id&limit=1');
    const notifications = await http('GET', '/rest/v1/mvp_notification?select=id&limit=1');
    check('匿名（无 Bearer，仅 apikey）被拒绝',
      profiles.status === 401 && matches.status === 401 && notifications.status === 401,
      `profiles=${profiles.status} matches=${matches.status} notifications=${notifications.status}`);
  }
}

main().catch((err) => {
  console.error('RLS 验证异常：', String(err && err.message).slice(0, 300));
  process.exitCode = 1;
});
