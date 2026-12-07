const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../cloud.js'), 'utf8');

function setup(client, extra, globals) {
  const window = Object.assign(
    { SUPABASE_CONFIG: { url: 'https://example.supabase.co', publishableKey: 'sb_publishable_test' }, supabase: { createClient: () => client } },
    extra || {}
  );
  const context = Object.assign(
    { window, URL, crypto: { randomUUID: () => 'uuid-test' }, console: { warn() {}, info() {}, error() {} } },
    globals || {}
  );
  vm.runInNewContext(source, context);
  return window.KB;
}
/* 链式 mock：模拟 supabase-js 的 from().select().eq().maybeSingle() 等调用链 */
function chain(result) {
  const api = {};
  for (const m of ['select', 'eq', 'order', 'update', 'delete', 'insert', 'upsert', 'single', 'maybeSingle']) {
    api[m] = () => api;
  }
  api.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  return api;
}

test('missing configuration fails closed', async () => {
  const window = {};
  vm.runInNewContext(source, { window, URL });
  const result = await window.KB.signInWithPassword('a@example.com', 'password');
  assert.match(result.error.message, /配置/);
});

test('registration without session requires confirmation', async () => {
  const kb = setup({ auth: { signUp: async () => ({ data: { user: {}, session: null }, error: null }) } });
  const result = await kb.signUp('a@example.com', 'password123');
  assert.equal(result.needsConfirmation, true);
  assert.equal(kb.session, null);
});

test('guestMode：无会话为游客，开发者身份（x-dev-user-id）不算游客', async () => {
  const cloudKb = setup({ auth: {} });
  assert.equal(cloudKb.guestMode, true);
  const devKb = setup({ auth: {} }, { APP_MODE: 'dev', DEV_USER_ID: '11111111-1111-4111-8111-111111111111' });
  assert.equal(devKb.guestMode, false);
});

test('registration returns the user even without a session (auto-confirm needs id)', async () => {
  const user = { id: 'user-1', email: 'a@example.com' };
  const kb = setup({ auth: { signUp: async () => ({ data: { user, session: null }, error: null }) } });
  const result = await kb.signUp('a@example.com', 'password123');
  assert.equal(result.needsConfirmation, true);
  assert.deepEqual(result.user, user);
});

test('resend confirmation uses the signup email type', async () => {
  const calls = [];
  const kb = setup({
    auth: {
      resend: async payload => { calls.push(payload); return { data: {}, error: null }; }
    }
  });
  const result = await kb.resendConfirmation(' a@example.com ');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'signup');
  assert.equal(calls[0].email, 'a@example.com');
  assert.equal(result.error, undefined);
});

test('login surfaces email_not_confirmed as needsConfirmation', async () => {
  const kb = setup({
    auth: {
      signInWithPassword: async () => ({
        data: { session: null },
        error: { code: 'email_not_confirmed', message: 'Email not confirmed', status: 400 }
      })
    }
  });
  const result = await kb.signInWithPassword('a@example.com', 'password123');
  assert.equal(result.needsConfirmation, true);
  assert.equal(result.error.code, 'email_not_confirmed');
});

test('login restores and logout clears the session', async () => {
  const session = { user: { id: 'abc', email: 'a@example.com' } };
  const kb = setup({ auth: { signInWithPassword: async () => ({ data: { session }, error: null }), getSession: async () => ({ data: { session }, error: null }), signOut: async () => ({ error: null }) } });
  await kb.signInWithPassword('a@example.com', 'password123');
  assert.equal((await kb.restore()).user.id, 'abc');
  await kb.signOut();
  assert.equal(kb.session, null);
});

test('profile save uses authenticated user identity and only whitelisted fields', async () => {
  let written;
  const kb = setup({
    auth: { getSession: async () => ({ data: { session: { user: { id: 'abc' } } }, error: null }) },
    from: () => ({ upsert: row => { written = row; return chain({ data: row, error: null }); } })
  });
  await kb.restore();
  await kb.saveProfile({ intro: 'me', expect: 'you', tags: ['看展'], is_admin: true, user_id: 'hacked' });
  assert.equal(written.user_id, 'abc', 'user_id 必须来自会话，不能被入参覆盖');
  assert.equal(written.intro, 'me');
  assert.deepEqual(written.tags, ['看展']);
  assert.equal('is_admin' in written, false, '白名单外的字段不得写入');
});

test('unauthenticated data access is refused before touching the client', async () => {
  let touched = false;
  const kb = setup({ from: () => { touched = true; return chain({ data: [], error: null }); } });
  await assert.rejects(() => kb.loadProfile(), /请先登录/);
  await assert.rejects(() => kb.listFiles(), /请先登录/);
  assert.equal(touched, false, '未登录时不应发起任何数据库请求');
});

test('tags are trimmed, de-duplicated, truncated and capped', () => {
  const kb = setup({});
  assert.equal(JSON.stringify(kb.normalizeTags([' 咖啡 ', '咖啡', '看展', '', '   '])), '["咖啡","看展"]');
  assert.equal(kb.normalizeTags(['x'.repeat(30)])[0], 'x'.repeat(20));
  assert.equal(kb.normalizeTags(Array.from({ length: 20 }, (_, i) => 't' + i)).length, 12);
  assert.equal(kb.normalizeTags(null).length, 0);
  assert.equal(kb.normalizeTags('not-an-array').length, 0);
});

test('profile completeness reports missing fields', () => {
  const kb = setup({});
  assert.equal(kb.profileCompleteness(null).percent, 0);
  const full = kb.profileCompleteness({
    display_name: 'A', gender: 'female', birth_date: '1998-01-01', city: '上海',
    occupation: 'PM', tags: ['a'], intro: '1234567890x', expect: '1234567890x'
  });
  assert.equal(full.percent, 100);
  assert.equal(full.missing.length, 0);
  const partial = kb.profileCompleteness({ display_name: 'A', gender: 'female', tags: [], intro: '短' });
  assert.equal(partial.percent, 25);
  assert.ok(partial.missing.includes('兴趣标签'));
  assert.ok(partial.missing.includes('关于我'), '少于 10 字的自我介绍不算填了');
});

test('database constraint errors are translated for users', async () => {
  const kb = setup({
    auth: { getSession: async () => ({ data: { session: { user: { id: 'abc' } } }, error: null }) },
    from: () => ({ upsert: () => chain({ data: null, error: { message: 'new row violates check constraint "p1_profiles_tags_check"' } }) })
  });
  await kb.restore();
  await assert.rejects(() => kb.saveProfile({ tags: [] }), /标签最多 12 个/);
});

test('upload refuses oversized and non-image files before calling storage', async () => {
  let uploaded = 0;
  const kb = setup({
    auth: { getSession: async () => ({ data: { session: { user: { id: 'abc' } } }, error: null }) },
    from: () => ({ select: () => chain({ data: [], error: null }) }),
    storage: { from: () => ({ upload: async () => { uploaded++; return { error: null }; } }) }
  });
  await kb.restore();
  const rs = await kb.uploadFiles([
    { name: 'big.jpg', type: 'image/jpeg', size: 11 * 1024 * 1024 },
    { name: 'doc.pdf', type: 'application/pdf', size: 1024 }
  ]);
  assert.equal(uploaded, 0, '不合规文件不应上传到存储桶');
  assert.match(rs[0].error, /10MB/);
  assert.match(rs[1].error, /图片/);
});

test('auth events replace or clear the cached session', async () => {
  let authListener;
  const client = { auth: { onAuthStateChange: callback => { authListener = callback; } } };
  const kb = setup(client);
  const session = { user: { id: 'other' } };
  authListener('SIGNED_IN', session);
  assert.equal(kb.session.user.id, 'other');
  authListener('SIGNED_OUT', null);
  assert.equal(kb.session, null);
});

test('loopback HTTP requires both the app and API to run on loopback', () => {
  function accepted(page, api) {
    let called = false;
    const window = { location: { hostname: page }, SUPABASE_CONFIG: { url: api, publishableKey: 'test-key' }, supabase: { createClient: () => { called = true; return {}; } } };
    vm.runInNewContext(source, { window, URL });
    return called;
  }
  assert.equal(accepted('localhost', 'http://127.0.0.1:54321'), true);
  assert.equal(accepted('127.0.0.1', 'http://localhost:54321'), true);
  assert.equal(accepted('example.com', 'http://127.0.0.1:54321'), false);
  assert.equal(accepted('localhost', 'http://localhost.evil.test:54321'), false);
  assert.equal(accepted('localhost', 'http://192.168.1.2:54321'), false);
  assert.equal(accepted('example.com', 'https://example.supabase.co'), true);
});

test('改密走 updateUser，过短的密码不发请求', async () => {
  const calls = [];
  const kb = setup({ auth: { updateUser: async payload => { calls.push(payload); return { data: { user: { id: 'abc' } }, error: null }; } } });
  const short = await kb.updatePassword('short');
  assert.match(short.error.message, /至少 8 位/);
  assert.equal(calls.length, 0, '前端先拦一次，不为明显不合规的密码往返');
  const ok = await kb.updatePassword('12345678');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].password, '12345678');
  assert.equal(ok.error, undefined);
});

test('改密失败时英文报错翻成中文', async () => {
  const kb = setup({
    auth: {
      updateUser: async () => ({ data: {}, error: { code: 'weak_password', message: 'Password should be at least 6 characters.' } })
    }
  });
  const result = await kb.updatePassword('12345678');
  assert.match(result.error.message, /密码至少 8 位/);
  assert.doesNotMatch(result.error.message, /Password should be/);
});

test('忘记密码带上 redirectTo，非法邮箱不发请求', async () => {
  const calls = [];
  const kb = setup(
    { auth: { resetPasswordForEmail: async (email, options) => { calls.push({ email, options }); return { data: {}, error: null }; } } },
    { location: { origin: 'https://app.example.com' } }
  );
  const invalid = await kb.resetPassword('not-an-email');
  assert.match(invalid.error.message, /邮箱/);
  assert.equal(calls.length, 0);
  const ok = await kb.resetPassword(' a@example.com ');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].email, 'a@example.com');
  assert.equal(calls[0].options.redirectTo, 'https://app.example.com');
  assert.equal(ok.error, undefined);
});

/* ===================================================================
 * 照片字节：带会话鉴权的对象下载（取代裸签名 URL）
 * 北京 RDS Supabase 网关对 /storage/v1/object/sign/...?token= 一律 401，
 * 只有 /storage/v1/object/authenticated/... + Authorization: Bearer 才 200。
 * =================================================================== */
function storageHarness(options = {}) {
  const RealURL = URL;
  const calls = [];
  const revoked = [];
  let created = 0;
  const responses = options.responses || [{ status: 200, blob: { size: 1024 } }];
  const removed = [];
  const auth = {
    getSession: async () => ({ data: { session: options.sdkSession || null }, error: null }),
    signOut: async () => ({ error: null })
  };
  if (options.refreshToken) {
    auth.refreshSession = async () => ({ data: { session: { user: { id: 'abc' }, access_token: options.refreshToken } }, error: null });
  }
  const client = {
    auth,
    from: () => ({ delete: () => chain({ data: null, error: null }) }),
    storage: {
      from: () => ({
        remove: async paths => { removed.push(...paths); return { data: [], error: null }; },
        createSignedUrl: async () => { throw new Error('不应再向网关请求裸签名 URL'); }
      })
    }
  };
  /* URL 既要能 new（validApiUrl 用），也要带 objectURL 两个静态方法 */
  const UrlStub = function (input, base) { return new RealURL(input, base); };
  UrlStub.createObjectURL = () => `blob:photo-${++created}`;
  UrlStub.revokeObjectURL = url => revoked.push(url);
  const kb = setup(client, {}, {
    URL: UrlStub,
    fetch: async (url, init) => {
      const response = responses[Math.min(calls.length, responses.length - 1)];
      calls.push({ url, init });
      return { status: response.status, blob: async () => response.blob || null };
    }
  });
  kb.session = 'session' in options ? options.session : { user: { id: 'abc' }, access_token: 'jwt-1' };
  return { kb, calls, revoked, removed, client };
}

test('signedUrl 走带鉴权的对象下载，Authorization 与 apikey 同时带上', async () => {
  const h = storageHarness();
  const url = await h.kb.signedUrl({ storage_path: 'abc/1.jpg' }, 60);
  assert.equal(url, 'blob:photo-1');
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, 'https://example.supabase.co/storage/v1/object/authenticated/photos/abc/1.jpg');
  assert.equal(h.calls[0].init.method, 'GET');
  assert.equal(h.calls[0].init.headers.Authorization, 'Bearer jwt-1');
  assert.equal(h.calls[0].init.headers.apikey, 'sb_publishable_test');
  assert.doesNotMatch(h.calls[0].url, /[?&]token=/);
  assert.equal(h.revoked.length, 0);
});

test('同一路径命中缓存：不再下载，也不产生第二个 blob', async () => {
  const h = storageHarness();
  const row = { storage_path: 'abc/2.jpg' };
  const first = await h.kb.signedUrl(row);
  const second = await h.kb.photoUrl(row);
  assert.equal(first, 'blob:photo-1');
  assert.equal(second, first);
  assert.equal(h.calls.length, 1);
});

test('强制刷新会先撤掉旧 blob 再换新 blob 进缓存', async () => {
  const h = storageHarness({ responses: [{ status: 200, blob: { size: 10 } }, { status: 200, blob: { size: 20 } }] });
  const row = { storage_path: 'abc/3.jpg' };
  const first = await h.kb.signedUrl(row);
  const next = await h.kb.refreshPhotoUrl(row);
  assert.equal(next, 'blob:photo-2');
  assert.deepEqual(h.revoked, [first], '旧 object URL 必须 revoke，否则漏内存');
  assert.equal(h.calls.length, 2);
  assert.equal(await h.kb.signedUrl(row), next, '新 blob 已进缓存，不再发第三次请求');
  assert.equal(h.calls.length, 2);
});

test('网关 401 时返回 null：不抛异常，也不把签名 URL 交给调用方', async () => {
  const h = storageHarness({ responses: [{ status: 401 }] });
  const row = { storage_path: 'abc/4.jpg' };
  assert.equal(await h.kb.signedUrl(row), null);
  assert.equal(h.calls.length, 1, '没有可刷新的会话时不再打第二枪');
  assert.equal(h.revoked.length, 0);
});

test('token 过期：刷新会话后自动重试一次并成功', async () => {
  const h = storageHarness({ responses: [{ status: 401 }, { status: 200, blob: { size: 9 } }], refreshToken: 'jwt-2' });
  const url = await h.kb.signedUrl({ storage_path: 'abc/5.jpg' });
  assert.equal(url, 'blob:photo-1');
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].init.headers.Authorization, 'Bearer jwt-2');
});

test('游客态不发任何存储请求，直接返回占位 null', async () => {
  const h = storageHarness({ session: null });
  assert.equal(await h.kb.signedUrl({ storage_path: 'abc/6.jpg' }), null);
  assert.equal(h.calls.length, 0);
});

test('没有内存会话时向 SDK 取一次 token（restore 之后 onAuthStateChange 才到的场景）', async () => {
  const h = storageHarness({ session: null, sdkSession: { user: { id: 'abc' }, access_token: 'jwt-sdk' } });
  /* KB.session 为空但 SDK 里有会话：loadPhotoUrl 要求先有身份，故此处先补上外壳会话 */
  h.kb.session = {};
  const url = await h.kb.signedUrl({ storage_path: 'abc/7.jpg' });
  assert.equal(url, 'blob:photo-1');
  assert.equal(h.calls[0].init.headers.Authorization, 'Bearer jwt-sdk');
});

test('删除照片：先删库再删文件，并撤掉缓存 blob', async () => {
  const h = storageHarness();
  const row = { id: 'r1', storage_path: 'abc/8.jpg' };
  const url = await h.kb.signedUrl(row);
  await h.kb.deleteFile(row);
  assert.deepEqual(h.removed, ['abc/8.jpg']);
  assert.deepEqual(h.revoked, [url]);
});

test('退出登录：清掉全部 blob 缓存', async () => {
  const h = storageHarness();
  const a = await h.kb.signedUrl({ storage_path: 'abc/9.jpg' });
  const b = await h.kb.signedUrl({ storage_path: 'abc/10.jpg' });
  await h.kb.signOut();
  assert.equal(h.kb.session, null);
  assert.deepEqual(h.revoked.sort(), [a, b].sort());
});

test('本地/演示数据：无 storage_path 时保留已有 data: 图而不是回落 null', async () => {
  const h = storageHarness();
  const dataUrl = 'data:image/png;base64,AAAA';
  assert.equal(await h.kb.signedUrl({ display_name: 'x.png', _url: dataUrl }), dataUrl);
  assert.equal(await h.kb.signedUrl({ display_name: 'y.png' }), null, '没有本地图才给占位');
  assert.equal(h.calls.length, 0);
});

test('cloud.js 不再调用 createSignedUrl，也不拼 /object/sign 请求', async () => {
  assert.doesNotMatch(source, /\.createSignedUrl\(/, '签名 URL 已被网关拒绝');
  assert.match(source, /storage\/v1\/object\/authenticated\//);
  assert.match(source, /URL\.createObjectURL/);
});

/* ===================================================================
 * 裸 HTTP 部署（非安全上下文）：crypto.randomUUID 不存在，只剩 getRandomValues
 * =================================================================== */
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let randomCalls = 0;
const onlyGetRandomValues = {
  getRandomValues: a => { for (let i = 0; i < a.length; i++) a[i] = (i * 37 + 11 + ++randomCalls) & 0xff; return a; }
};

function uploadHarness(globals) {
  const paths = [];
  const kb = setup({
    auth: { getSession: async () => ({ data: { session: { user: { id: 'abc' } } }, error: null }) },
    from: () => ({
      select: () => chain({ data: [], error: null }),
      insert: () => chain({ data: { id: 'row-1' }, error: null })
    }),
    storage: { from: () => ({ upload: async path => { paths.push(path); return { error: null }; } }) }
  }, {}, globals);
  return { kb, paths };
}

test('只有 getRandomValues 时上传不抛错，对象路径为 <uid>/<v4 uuid>.<ext>', async () => {
  const { kb, paths } = uploadHarness({ crypto: onlyGetRandomValues });
  await kb.restore();
  const rs = await kb.uploadFiles([{ name: 'A.JPG', type: 'image/jpeg', size: 2048 }]);
  assert.equal(rs[0].ok, true);
  assert.equal(paths.length, 1);
  assert.match(paths[0], /^abc\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.jpg$/);
});

test('uniqueId 在只有 getRandomValues 时给出 RFC-4122 v4 形状的字符串', () => {
  const kb = setup({}, {}, { crypto: onlyGetRandomValues });
  const first = kb.uniqueId();
  assert.match(first, UUID_V4);
  assert.notEqual(first, kb.uniqueId(), '两次取值不能重复');
});

test('uniqueId 在 crypto 完全缺失时仍给出 RFC-4122 v4 形状的字符串', () => {
  const kb = setup({}, {}, { crypto: undefined });
  assert.match(kb.uniqueId(), UUID_V4);
});

test('randomUUID 可用时上传路径仍然走原生实现（无回归）', async () => {
  const { kb, paths } = uploadHarness();
  await kb.restore();
  const rs = await kb.uploadFiles([{ name: 'b.png', type: 'image/png', size: 10 }]);
  assert.equal(rs[0].ok, true);
  assert.deepEqual(paths, ['abc/uuid-test.png']);
  assert.equal(kb.uniqueId(), 'uuid-test');
});
