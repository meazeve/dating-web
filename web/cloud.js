/* Supabase client: only the public project URL and publishable key belong here. */
const config = window.SUPABASE_CONFIG || {};
const loopback = host => ['localhost', '127.0.0.1', '[::1]'].includes(host);
function validApiUrl(value) {
  try {
    const url = new URL(value);
    // 同源转发（页面本身就是 http）不存在混合内容风险，直接放行。
    const sameOrigin = url.origin === window.location?.origin;
    return url.protocol === 'https:' || sameOrigin
      || (url.protocol === 'http:' && loopback(url.hostname) && loopback(window.location?.hostname));
  } catch (_) { return false; }
}
const configured = validApiUrl(config.url || '') && !!config.publishableKey && !config.publishableKey.includes('YOUR_');
/* H5 部署在裸 HTTP 上不是安全上下文，crypto.randomUUID 在那里是 undefined：
   用 getRandomValues 自己拼 v4 UUID（它不受安全上下文限制），都不可用时才退回 Math.random。 */
function uniqueId() {
  const c = typeof crypto !== 'undefined' ? crypto : null;
  let bytes = null;
  try {
    if (c && typeof c.randomUUID === 'function') return String(c.randomUUID()).toLowerCase();
    bytes = new Uint8Array(16);
    if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  } catch (_) { bytes = null; }
  if (!bytes) {
    bytes = new Uint8Array(16);
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; /* version 4 */
  bytes[8] = (bytes[8] & 0x3f) | 0x80; /* variant 10xx */
  let hex = '';
  for (let i = 0; i < 16; i++) hex += (bytes[i] + 0x100).toString(16).slice(1);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const SDK_URL = (() => {
  const host = (typeof window !== 'undefined' && window.location?.hostname) || '';
  /* 生产环境优先本地 vendor（服务器已预装，绕过本机代理拦 CDN）
     开发环境（localhost/127.0.0.1）直接走 CDN */
  if (['localhost', '127.0.0.1', '[::1]'].includes(host)) {
    return 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.js';
  }
  return '/vendor/supabase.js';
})();

let client = null;
let sdkPromise = null;
let sdkState = 'idle'; // idle | loading | ready | failed
/* SDK 不再用 <script> 同步加载：CDN 卡住会阻塞整页解析、白屏。
   改成按需注入，失败也只是回到登录页提示，不影响页面渲染。 */
function loadSdk() {
  if (typeof window !== 'undefined' && window.supabase) { sdkState = 'ready'; return Promise.resolve(window.supabase); }
  if (sdkPromise) return sdkPromise;
  sdkState = 'loading';
  sdkPromise = new Promise(resolve => {
    if (typeof document === 'undefined' || !document.createElement) { sdkState = 'failed'; resolve(null); return; }
    const script = document.createElement('script');
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      sdkState = value ? 'ready' : 'failed';
      try { window.KB && window.KB.onSdkChange && window.KB.onSdkChange(sdkState); } catch (_) {}
      resolve(value);
    };
    script.src = SDK_URL;
    script.async = true;
    script.onload = () => finish(window.supabase || null);
    script.onerror = () => finish(null);
    document.head.appendChild(script);
    /* CDN 卡住时最多等 6 秒：登录页给「加载失败 + 重试」，不无限转圈 */
    setTimeout(() => finish(window.supabase || null), 6000);
  });
  return sdkPromise;
}
/* 失败后允许用户手动重试；成功后保持同一个 client */
function reloadSdk() {
  sdkPromise = null;
  if (!(typeof window !== 'undefined' && window.supabase)) sdkState = 'idle';
  return loadSdk();
}
function getClient() {
  if (client) return client;
  if (!configured || typeof window === 'undefined' || !window.supabase) return null;
  client = window.supabase.createClient(config.url, config.publishableKey);
  attachAuth();
  return client;
}
function attachAuth() {
  const c = client;
  if (!c || c.__authBound || !c.auth || typeof c.auth.onAuthStateChange !== 'function') return;
  c.__authBound = true;
  c.auth.onAuthStateChange((event, session) => {
    /* 邮件「重置密码」链接：SDK 交换出 recovery 会话时触发。
       交给 app 渲染「设置新密码」落地页，不要当普通登录直接进应用。 */
    if (event === 'PASSWORD_RECOVERY') {
      window.KB.handlingRecovery = true;
      window.KB.onRecovery?.(session);
      return;
    }
    /* INITIAL_SESSION 可能晚于登录成功回调到达且携带 null：
       登录刚完成时忽略它，避免把刚建立的会话回写成游客态。 */
    if (event === 'INITIAL_SESSION' && !session && window.KB.session) return;
    const previousId = window.KB.session?.user?.id || null;
    window.KB.session = session || null;
    const nextId = session?.user?.id || null;
    if (event !== 'INITIAL_SESSION' && previousId !== nextId) {
      /* 换身份（含退出）后旧账号的图片字节不能再可读 */
      revokeAllPhotoBlobs();
      window.KB.onIdentityChange?.(nextId);
    }
  });
}
async function readyClient() {
  if (getClient()) return client;
  if (!configured) return null;
  await loadSdk();
  return getClient();
}
const unavailable = () => ({
  error: {
    message: configured
      ? (typeof window !== 'undefined' && window.supabase ? 'Supabase SDK 未加载，请检查网络。' : 'Supabase SDK 加载失败，请检查网络后刷新。')
      : '尚未配置 Supabase 项目 URL 和公开密钥。'
  }
});

/* 识别「邮箱未确认」：不同 SDK 版本分别给 code=email_not_confirmed 或英文 message。 */
function isEmailNotConfirmed(error) {
  if (!error) return false;
  const code = String(error.code || error.status || '').toLowerCase();
  const message = String(error.message || '').toLowerCase();
  return code.includes('email_not_confirmed') || message.includes('email not confirmed');
}
const PHOTO_BUCKET = 'photos';
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_TAGS = 12;
const MAX_TAG_LEN = 20;
/* 与 Supabase 项目的最短密码长度保持一致；前端先拦一次，少一次无意义的往返。 */
const MIN_PASSWORD_LEN = 8;

/* 资料字段白名单：只允许这些列进 upsert，避免前端把任意列写进库。 */
const PROFILE_FIELDS = [
  'display_name', 'gender', 'birth_date', 'city', 'height_cm', 'education_level',
  'occupation', 'relationship_status', 'wants_kids', 'gender_preference',
  'tags', 'intro', 'expect', 'onboarding_completed'
];
const PROFILE_SELECT = 'display_name,gender,birth_date,city,height_cm,education_level,occupation,relationship_status,wants_kids,gender_preference,tags,intro,expect,onboarding_completed,updated_at';

function sb() {
  const c = getClient();
  if (!c) throw new Error(unavailable().error.message);
  return c;
}
function requireSession() {
  if (!getClient()) throw new Error(unavailable().error.message);
  if (!window.KB.session) throw new Error('请先登录');
  return window.KB.session;
}
/* 把数据库约束错误翻译成人话。原始报错对用户没意义。 */
function friendly(error) {
  const msg = String(error?.message || '');
  if (msg.includes('p1_profiles_tags_check')) return `标签最多 ${MAX_TAGS} 个，每个不超过 ${MAX_TAG_LEN} 字，且不能重复或留空。`;
  if (msg.includes('p1_profiles_birth_date_ok')) return '出生日期无效：必须年满 18 岁，且不能是未来日期。';
  if (msg.includes('p1_profiles_gender_check')) return '性别取值无效。';
  if (msg.includes('p1_profiles_gender_preference_ok')) return '想认识的性别取值无效。';
  if (msg.includes('p1_profiles_relationship_status_ok')) return '期待的恋爱状态取值无效。';
  if (msg.includes('p1_profiles_education_level_check')) return '学历取值无效。';
  if (msg.includes('p1_profiles_height_cm_check')) return '身高需在 100–250 厘米之间。';
  if (msg.includes('p1_profiles_display_name_check')) return '昵称不能超过 40 字。';
  if (msg.includes('profile_photos_one_primary')) return '只能有一张首图，请先取消当前首图。';
  if (msg.includes('profile_photos_size_bytes_check')) return '照片不能超过 10MB。';
  if (msg.includes('duplicate key') && msg.includes('kb_qa')) return '这个问题你已经回答过了。';
  if (msg.includes('Bucket not found')) return '照片存储桶不存在，请先执行 p3_profile/001_profile_full.sql。';
  if (msg.includes('row-level security')) return '没有权限操作这条数据。';
  return msg || '操作失败，请重试。';
}
/* 认证类错误同样不能把英文原文抛给用户：按 code / message 归类成人话。 */
function friendlyAuth(error) {
  const code = String(error?.code || error?.error_code || error?.status || '').toLowerCase();
  const msg = String(error?.message || '').toLowerCase();
  if (!msg && !code) return '操作失败，请重试。';
  if (code.includes('weak_password') || msg.includes('password should be at least')) {
    return `密码至少 ${MIN_PASSWORD_LEN} 位，请换一个更安全的密码。`;
  }
  if (code.includes('same_password') || msg.includes('different from the old password')) {
    return '新密码不能和当前密码相同。';
  }
  if (code.includes('session_not_found') || msg.includes('auth session missing') || msg.includes('not authenticated')) {
    return '登录状态已过期，请重新登录后再试。';
  }
  if (code.includes('rate_limit') || msg.includes('rate limit') || msg.includes('too many requests')) {
    return '操作太频繁，请过几分钟再试。';
  }
  if (code.includes('email_address_invalid') || msg.includes('invalid email') || msg.includes('unable to validate email')) {
    return '邮箱格式不正确。';
  }
  if (msg.includes('failed to fetch') || msg.includes('network')) return '网络不可用，请检查网络后重试。';
  return '操作失败，请重试。';
}

/* ---------- 照片字节：带会话鉴权的对象下载（取代裸签名 URL） ----------
 * 北京 RDS Supabase 网关不认 Supabase 的签名 URL：
 *   GET <base>/storage/v1/object/sign/photos/<path>?token=<jwt>  → 401，
 *   且响应体是一段 window.top.location.href='/auth/login?next=...' 的 HTML，
 *   把它塞进 <img src> 不光图裂，还可能把整页顶去登录页。
 * 同一网关对下面这个带 Authorization 的路径返回 200：
 *   GET <base>/storage/v1/object/authenticated/photos/<path>
 * 所以显示图片不再向 Storage 要签名，而是拿当前会话的 access_token 直接下载字节，
 * 再转成 blob: URL 给 <img src> / window.open 用（blob: 对非图片类型同样能打开/下载）。
 * base 复用建 client 时同一个 SUPABASE_CONFIG.url，不在代码里写死主机：
 * 生产环境它是同源反代前缀 http://<host>:8080/sb（见 tools/dating-web-server.cjs），
 * 本地直连时是 http://127.0.0.1:54321，两种拼法都落到正确的网关。 */
const photoBlobs = new Map(); /* storage_path -> blob: URL */

function supabaseValue(key) {
  const live = (typeof window !== 'undefined' && window.SUPABASE_CONFIG) || null;
  return String((live && live[key]) || config[key] || '');
}
/* <base>/storage/v1/object/authenticated/<bucket>/<path> */
function authenticatedObjectUrl(bucket, path) {
  const base = supabaseValue('url').replace(/\/+$/, '');
  const clean = String(path || '').replace(/^\/+/, '');
  return `${base}/storage/v1/object/authenticated/${bucket}/${clean}`;
}
function isLocalImageUrl(value) { return /^(data|blob):/.test(String(value || '')); }
function revokePhotoBlob(path) {
  const key = String(path || '');
  const url = photoBlobs.get(key);
  if (!url) return;
  photoBlobs.delete(key);
  try { if (typeof URL !== 'undefined' && URL.revokeObjectURL) URL.revokeObjectURL(url); } catch (_) {}
}
/* 换账号 / 退出登录时必须撤掉全部 blob：旧会话的图片字节不能在新身份下继续可读。 */
function revokeAllPhotoBlobs() {
  for (const path of [...photoBlobs.keys()]) revokePhotoBlob(path);
  photoBlobs.clear();
}
/* token 优先读内存会话（onAuthStateChange 实时同步），没有再问 SDK。 */
async function readSessionToken() {
  const session = (typeof window !== 'undefined' && window.KB && window.KB.session) || null;
  if (session && session.access_token) return session.access_token;
  return askSdkForToken('getSession');
}
async function askSdkForToken(method) {
  const c = getClient();
  if (!c || !c.auth || typeof c.auth[method] !== 'function') return null;
  try {
    const { data } = await c.auth[method]();
    const session = data && data.session;
    if (session && window.KB) window.KB.session = session;
    return (session && session.access_token) || null;
  } catch (_) { return null; }
}
/* 401 最常见的原因是 access_token 过期，所以刷新一次会话再试；其它失败一律 null。 */
async function fetchAuthenticatedBytes(bucket, path) {
  if (typeof fetch !== 'function') return null;
  const url = authenticatedObjectUrl(bucket, path);
  const apikey = supabaseValue('publishableKey');
  let token = await readSessionToken();
  if (!token) return null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    /* 与 SDK 的 REST 约定保持一致：apikey 与 Authorization 同时带 */
    const headers = { Authorization: `Bearer ${token}`, Accept: '*/*' };
    if (apikey) headers.apikey = apikey;
    let res = null;
    try { res = await fetch(url, { method: 'GET', headers, cache: 'no-store' }); }
    catch (err) { console.warn('[storage] 照片下载失败', path, (err && err.message) || err); return null; }
    if (res && res.status === 401 && attempt === 0) {
      token = await askSdkForToken('refreshSession');
      if (token) continue;
    }
    if (!res || res.status < 200 || res.status >= 300) return null;
    try {
      const blob = await res.blob();
      return blob && blob.size ? blob : null;
    } catch (_) { return null; }
  }
  return null;
}
/* 主入口：row 取 profile_photos 行（需要 storage_path）；opts.force 重下并撤掉旧 blob。
   任何失败都返回 null 而不是抛：6 个调用点本来就按 null 显示占位。 */
async function loadPhotoUrl(row, opts) {
  const force = !!(opts && opts.force);
  const path = String((row && row.storage_path) || '');
  /* 没有 storage_path 的行是本地/演示数据：已有的 data:/blob: 图原样保留。 */
  if (!path) return isLocalImageUrl(row && row._url) ? String(row._url) : null;
  if (force) revokePhotoBlob(path);
  else if (photoBlobs.get(path)) return photoBlobs.get(path);
  if (!window.KB || !window.KB.session) return null;
  const blob = await fetchAuthenticatedBytes(PHOTO_BUCKET, path).catch(() => null);
  if (!blob) { revokePhotoBlob(path); return null; }
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
  let url = null;
  try { url = URL.createObjectURL(blob); } catch (_) { return null; }
  const stale = photoBlobs.get(path);
  if (stale && stale !== url) { try { URL.revokeObjectURL(stale); } catch (_) {} }
  photoBlobs.set(path, url);
  return url;
}

window.KB = {
  session: null,
  mode: 'cloud',
  configured,
  uniqueId,
  /* 真实登录/注册会用到这里；SDK 未就绪时按需加载，不阻塞首屏 */
  async ready() { return Boolean(await readyClient()); },
  sdkState() { return sdkState; },
  reloadSdk,
  /* 登录页订阅 SDK 状态变化（加载中 → 成功/失败），用于切换提示 */
  onSdkChange: null,
  isEmailAccount(value) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim()); },

  /* ---------- 认证 ---------- */
  async signUp(email, password) {
    const supabase = getClient() || await readyClient();
    if (!supabase) return unavailable();
    if (!this.isEmailAccount(email)) return { error: { message: '请输入有效的邮箱地址。' } };
    const { data, error } = await supabase.auth.signUp({ email: email.trim(), password });
    if (error) return { error };
    this.session = data.session || null;
    /* user 一并返回：需要确认邮箱时调用方拿不到 session，只能靠 user.id 走自动确认。 */
    return { data, user: data.user || null, needsConfirmation: !data.session };
  },
  async signInWithPassword(email, password) {
    const supabase = getClient() || await readyClient();
    if (!supabase) return unavailable();
    if (!this.isEmailAccount(email)) return { error: { message: '请输入有效的邮箱地址。' } };
    const { data, error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    if (error) {
      /* 未确认邮箱时 Supabase 返回 400 email_not_confirmed / "Email not confirmed"，
         上层要能给出「去查收邮件 + 重发」的可操作提示，而不是一句泛化的登录失败。 */
      return { error, needsConfirmation: isEmailNotConfirmed(error) };
    }
    this.session = data.session || null;
    return { data };
  },
  async resendConfirmation(email) {
    const supabase = getClient() || await readyClient();
    if (!supabase) return unavailable();
    if (!this.isEmailAccount(email)) return { error: { message: '请输入有效的邮箱地址。' } };
    const { data, error } = await supabase.auth.resend({ type: 'signup', email: email.trim() });
    if (error) return { error };
    return { data };
  },
  /* 已登录改密：不依赖邮件，改完当前会话保持（Supabase 会刷新 token）。 */
  async updatePassword(newPassword) {
    const supabase = getClient() || await readyClient();
    if (!supabase) return unavailable();
    const password = String(newPassword ?? '');
    if (password.length < MIN_PASSWORD_LEN) return { error: { message: `新密码至少 ${MIN_PASSWORD_LEN} 位。` } };
    const { data, error } = await supabase.auth.updateUser({ password });
    if (error) return { error: { message: friendlyAuth(error), code: error.code } };
    return { data };
  },
  /* 忘记密码：Supabase 对未注册邮箱也返回成功（防枚举），真正的投递取决于项目是否配了 SMTP。 */
  async resetPassword(email) {
    const supabase = getClient() || await readyClient();
    if (!supabase) return unavailable();
    if (!this.isEmailAccount(email)) return { error: { message: '请输入有效的邮箱地址。' } };
    const origin = (typeof window !== 'undefined' && window.location && window.location.origin) || undefined;
    const { data, error } = await supabase.auth.resetPasswordForEmail(email.trim(), origin ? { redirectTo: origin } : undefined);
    if (error) return { error: { message: friendlyAuth(error), code: error.code } };
    return { data };
  },
  async restore() {
    /* 刷新页面也要恢复登录态：SDK 未就绪就先加载（本地 vendor 很小），
       不能因为首屏没等到 SDK 就把已登录用户当成游客。 */
    const supabase = getClient() || await readyClient();
    if (!supabase) return null;
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    this.session = data.session || null;
    return this.session;
  },
  async signOut() {
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase 未配置。');
    const { error } = await supabase.auth.signOut();
    if (error) throw error;
    this.session = null;
    /* 会话没了：这些 blob: URL 对应的字节也不该继续能被页面读到 */
    revokeAllPhotoBlobs();
  },
  displayName() { return this.session?.user?.email || '我'; },

  /* ---------- 资料（12 字段 + 自定义标签） ---------- */
  async loadProfile() {
    const session = requireSession();
    const { data, error } = await sb().from('p1_profiles')
      .select(PROFILE_SELECT).eq('user_id', session.user.id).maybeSingle();
    if (error) throw new Error(friendly(error));
    return data;
  },
  /* patch 只接受白名单字段；未传的字段保持库中原值，不会被清空。 */
  async saveProfile(patch) {
    const session = requireSession();
    const row = { user_id: session.user.id };
    for (const key of PROFILE_FIELDS) {
      if (patch && Object.prototype.hasOwnProperty.call(patch, key)) row[key] = patch[key];
    }
    const { data, error } = await sb().from('p1_profiles')
      .upsert(row, { onConflict: 'user_id' }).select(PROFILE_SELECT).single();
    if (error) throw new Error(friendly(error));
    return data;
  },
  /* 资料完整度：0–100。前端用它决定是否强制走引导，也用来提示还差什么。 */
  profileCompleteness(p) {
    if (!p) return { percent: 0, missing: ['全部资料'] };
    const checks = [
      ['display_name', '昵称', v => !!String(v || '').trim()],
      ['gender', '性别', v => !!v],
      ['birth_date', '出生日期', v => !!v],
      ['city', '常住城市', v => !!String(v || '').trim()],
      ['occupation', '职业', v => !!String(v || '').trim()],
      ['tags', '兴趣标签', v => Array.isArray(v) && v.length > 0],
      ['intro', '关于我', v => String(v || '').trim().length >= 10],
      ['expect', '我想认识的人', v => String(v || '').trim().length >= 10]
    ];
    const missing = checks.filter(([key, , fn]) => !fn(p[key])).map(([, label]) => label);
    const done = checks.length - missing.length;
    return { percent: Math.round(done / checks.length * 100), missing };
  },

  /* ---------- 标签 ---------- */
  normalizeTags(list) {
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const tag = String(raw || '').trim().slice(0, MAX_TAG_LEN);
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
      if (out.length >= MAX_TAGS) break;
    }
    return out;
  },

  /* ---------- 照片库（真实 Supabase Storage，非本地假数据） ---------- */
  async listFiles() {
    const session = requireSession();
    const { data, error } = await sb().from('profile_photos')
      .select('id, storage_path, display_name, content_type, size_bytes, sort_order, is_primary, created_at')
      .eq('user_id', session.user.id)
      .order('is_primary', { ascending: false })
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: false });
    if (error) throw new Error(friendly(error));
    return data || [];
  },
  async uploadFiles(fileList) {
    const session = requireSession();
    const uid = session.user.id;
    const results = [];
    for (const file of [...fileList]) {
      if (file.size > MAX_PHOTO_BYTES) { results.push({ name: file.name, error: '超过 10MB，未上传' }); continue; }
      if (!/^image\//.test(file.type || '')) { results.push({ name: file.name, error: '只支持图片格式' }); continue; }
      const ext = (String(file.name || '').split('.').pop() || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase();
      const path = `${uid}/${uniqueId()}${ext ? '.' + ext : ''}`;
      const up = await sb().storage.from(PHOTO_BUCKET).upload(path, file, {
        contentType: file.type, cacheControl: '3600', upsert: false
      });
      if (up.error) { results.push({ name: file.name, error: friendly(up.error) }); continue; }
      const existing = await this.listFiles();
      const ins = await sb().from('profile_photos').insert({
        user_id: uid, storage_path: path, display_name: file.name,
        content_type: file.type, size_bytes: file.size,
        sort_order: existing.length, is_primary: existing.length === 0
      }).select().single();
      if (ins.error) {
        await sb().storage.from(PHOTO_BUCKET).remove([path]);
        results.push({ name: file.name, error: friendly(ins.error) });
        continue;
      }
      results.push({ name: file.name, ok: true, row: ins.data });
    }
    return results;
  },
  /* 显示用图片地址：走带鉴权的对象下载，返回 blob: URL（原因见文件上方注释）。
     signedUrl 是旧名字，保留给 app.js / profile-form.js / real-flow.js 的 6 个调用点；
     它的第二个参数（原签名 ttl）已经没有意义，接受并忽略。 */
  async photoUrl(row, opts) { return loadPhotoUrl(row, opts); },
  async signedUrl(row) { return loadPhotoUrl(row); },
  /* 手动让某张图重新下载（例如外部覆盖同路径文件），以及清掉整片缓存。 */
  refreshPhotoUrl(row) { return loadPhotoUrl(row, { force: true }); },
  revokePhotoUrl(row) { revokePhotoBlob(row && row.storage_path); },
  clearPhotoCache() { revokeAllPhotoBlobs(); },
  /* 拼出网关可访问的带鉴权对象地址（调试用，测试也拿它校验形状） */
  authenticatedObjectUrl(bucket, path) { return authenticatedObjectUrl(bucket || PHOTO_BUCKET, path); },
  async renameFile(row, newName) {
    const session = requireSession();
    const name = String(newName || '').trim().slice(0, 120);
    if (!name) throw new Error('名称不能为空');
    const { data, error } = await sb().from('profile_photos')
      .update({ display_name: name }).eq('id', row.id).eq('user_id', session.user.id).select().single();
    if (error) throw new Error(friendly(error));
    return data;
  },
  async deleteFile(row) {
    const session = requireSession();
    /* 先删元数据再删文件：反过来的话，元数据删失败会留下指向不存在文件的死行。 */
    const { error } = await sb().from('profile_photos')
      .delete().eq('id', row.id).eq('user_id', session.user.id);
    if (error) throw new Error(friendly(error));
    const rm = await sb().storage.from(PHOTO_BUCKET).remove([row.storage_path]);
    if (rm.error) console.warn('存储文件删除失败（元数据已删）', rm.error);
    /* 字节已经不在了，缓存里的 blob: URL 必须一起撤掉，否则占着内存且渲染出一张死图 */
    revokePhotoBlob(row.storage_path);
    return true;
  },
  /* 设为首图：先清掉旧首图再设新的，唯一索引保证不会并存两张。 */
  async setPrimaryPhoto(row) {
    const session = requireSession();
    const clear = await sb().from('profile_photos')
      .update({ is_primary: false }).eq('user_id', session.user.id).eq('is_primary', true);
    if (clear.error) throw new Error(friendly(clear.error));
    const { data, error } = await sb().from('profile_photos')
      .update({ is_primary: true }).eq('id', row.id).eq('user_id', session.user.id).select().single();
    if (error) throw new Error(friendly(error));
    return data;
  },

  /* ---------- 分身知识问答（补齐 app.js 一直在调的 addQA） ---------- */
  async listQA() {
    const session = requireSession();
    const { data, error } = await sb().from('kb_qa')
      .select('id, question, answer, created_at, updated_at')
      .eq('user_id', session.user.id).order('created_at', { ascending: true });
    if (error) throw new Error(friendly(error));
    return data || [];
  },
  async addQA(question, answer) {
    const session = requireSession();
    const q = String(question || '').trim().slice(0, 200);
    const a = String(answer || '').trim().slice(0, 2000);
    if (!q) throw new Error('问题不能为空');
    if (!a) throw new Error('回答不能为空');
    const { data, error } = await sb().from('kb_qa')
      .upsert({ user_id: session.user.id, question: q, answer: a }, { onConflict: 'user_id,question' })
      .select().single();
    if (error) throw new Error(friendly(error));
    return data;
  },
  async deleteQA(id) {
    const session = requireSession();
    const { error } = await sb().from('kb_qa').delete().eq('id', id).eq('user_id', session.user.id);
    if (error) throw new Error(friendly(error));
    return true;
  }
};

/* ---------- 演示账号系统 ----------
 * 当 Supabase SDK 不可用（网络/配置问题）时，提供 user@example.com / 123456 演示身份。
 * 所有读方法返回假/空数据，写方法静默（不报错也不落库）。
 * 用户可浏览所有公开页面、看到"还没有...快来..."的占位；
 * 点到需要身份的写操作时 toast 提示演示模式。
 * 登录成功后自动切换回真实 KB。 */
const DEMO_USER = {
  session: { user: { id: 'demo-user', email: 'user@example.com', aud: 'demo', role: 'authenticated' }, access_token: 'demo-token' },
  profile: {
    user_id: 'demo-user', display_name: '小演', gender: 'female', city: '上海',
    occupation: '设计师', tags: ['散步', '看展', '摄影'],
    intro: '我喜欢周末去苏州河边散步，看到好看的展也会冲去。',
    expect: '希望对方沟通顺畅，生活节奏不要完全相反。',
    relationship_status: ['long_term'], gender_preference: ['male'],
    onboarding_completed: true, profile_version: 1
  },
  files: [],
  qa: []
};
function demoWrap() {
  KB.mode = 'demo';
  KB.session = DEMO_USER.session;
  KB.displayName = () => '小演（演示）';
  /* 保存原始方法，让它们自动走"演示模式友好降级" */
  if (!KB.__orig) {
    KB.__orig = {
      loadProfile: KB.loadProfile, saveProfile: KB.saveProfile,
      listFiles: KB.listFiles, uploadFiles: KB.uploadFiles,
      listQA: KB.listQA, addQA: KB.addQA, deleteQA: KB.deleteQA,
      signOut: KB.signOut
    };
  }
  KB.loadProfile = async () => DEMO_USER.profile;
  KB.saveProfile = async () => DEMO_USER.profile; /* 演示模式下不报错，只是不落库 */
  KB.listFiles = async () => DEMO_USER.files;
  KB.uploadFiles = async () => { throw new Error('演示模式下不能上传照片，请先登录'); };
  /* 演示模式没有 Storage：本地 data:/blob: 图原样保留，其余一律走占位。
     不能返回裸签名 URL —— 网关根本不认（见文件上方注释）。 */
  const demoPhotoUrl = async row => (isLocalImageUrl(row && row._url) ? String(row._url) : null);
  KB.signedUrl = demoPhotoUrl;
  KB.photoUrl = demoPhotoUrl;
  KB.refreshPhotoUrl = demoPhotoUrl;
  KB.listQA = async () => DEMO_USER.qa;
  KB.addQA = async () => ({ id: 'demo-q', question: arguments[0], answer: arguments[1] });
  KB.deleteQA = async () => true;
  /* signOut 在演示模式下清掉假 session，回到 renderAuth 让用户选择 */
  KB.signOut = async () => { KB.mode = 'cloud'; KB.session = null; revokeAllPhotoBlobs(); };
}
/* 演示身份就绪后不再回调 boot：enterDemoMode 自己会切页，
   避免 boot 拿假 token 请求真实 API 闪一下登录页 */
window.enterDemoLogin = function () { demoWrap(); if (window.APP_MODE !== 'demo') boot(); };

/* ---------- 游客态：未登录也能浏览 ----------
 * KB.guestMode 标识当前没有 Supabase 会话。
 * 所有依赖 session 的方法在未登录时抛错，上层（real-flow.js）捕获后弹登录。 */
Object.defineProperty(window.KB, 'guestMode', {
  /* 开发者模式用 x-dev-user-id 标识身份，虽无 Supabase 会话也算已登录 */
  get() { if (window.APP_MODE === 'dev' && window.DEV_USER_ID) return false; return !this.session && this.configured; },
  configurable: true
});

/* 若页面/测试里已经加载了 SDK，保持原有行为：立刻建 client 并监听登录态；否则等登录时按需加载 */
getClient();
