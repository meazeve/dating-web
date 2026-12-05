const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../cloud.js'), 'utf8');

function setup(client, extra) {
  const window = Object.assign(
    { SUPABASE_CONFIG: { url: 'https://example.supabase.co', publishableKey: 'sb_publishable_test' }, supabase: { createClient: () => client } },
    extra || {}
  );
  vm.runInNewContext(source, { window, URL, crypto: { randomUUID: () => 'uuid-test' } });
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
