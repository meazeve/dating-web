'use strict';

/*
 * 「我的 → 账号与安全 → 修改密码」与「登录页 → 忘记密码？」的前端行为回归。
 * 零依赖：vm + 最小 DOM 桩（沿用 app-auth-flow.test.cjs 的写法）。
 *
 * 锁死的四点：
 *   1) 新密码不足 8 位 / 两次不一致时，不发请求，并给出具体原因；
 *   2) 校验通过才调 KB.updatePassword，成功 toast「密码已更新」、表单收起、登录态不动；
 *   3) 忘记密码提交合法邮箱 → 调 KB.resetPassword，文案为「如果这个邮箱注册过…」；
 *   4) 邮箱非法 → 不调 KB.resetPassword。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

function createElement(id) {
  const el = {
    id,
    _html: '',
    textContent: '',
    value: '',
    disabled: false,
    hidden: undefined,
    autocomplete: '',
    className: '',
    listeners: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    remove() {},
    closest() { return null; },
    matches() { return false; },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return this._html; },
    set(value) { this._html = String(value); }
  });
  return el;
}

function loadApp(kb, api) {
  const known = new Map();
  const appended = [];
  const appEl = createElement('app');

  const document = {
    getElementById(id) {
      if (id === 'app') return appEl;
      if (known.has(id)) return known.get(id);
      const html = appEl._html + [...known.values()].map(el => el._html).join('');
      if (html.indexOf('id="' + id + '"') !== -1) {
        const el = createElement(id);
        known.set(id, el);
        return el;
      }
      return null;
    },
    querySelector(selector) {
      if (selector === '.auth-shell') return appEl._html.indexOf('auth-shell') !== -1 ? {} : null;
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener() {},
    createElement(tag) { return createElement(tag); },
    body: { appendChild(node) { appended.push(node.textContent); } }
  };

  const location = { search: '', hostname: 'localhost', origin: 'http://localhost:5173', reload() {} };
  const window = {
    D: { icon: () => '<svg></svg>' },
    ProfileForm: { toast: null },
    KB: kb,
    API: api,
    SCREENS: [
      { id: 'home', html: () => 'home', title: '', nav: '', tab: 'home' },
      { id: 'me', html: () => 'me', title: '', nav: '', tab: 'me' }
    ],
    RealFlow: { bootstrap: async () => ({ entry: 'home' }) },
    addEventListener() {}
  };
  /* toast 的 2400ms 定时器不必真的等待，避免拖慢测试 */
  const setTimeoutStub = (fn, ms) => (ms >= 2000 ? { unref() {} } : setTimeout(fn, ms));
  const context = {
    window,
    document,
    location,
    history: { replaceState() {} },
    localStorage: { getItem() { return null; }, setItem() {} },
    crypto: { randomUUID: () => 'uuid-test' },
    URLSearchParams,
    console: { info() {}, warn() {}, error() {} },
    setTimeout: setTimeoutStub,
    clearTimeout,
    KB: kb,
    ProfileForm: window.ProfileForm,
    D: window.D
  };
  vm.runInNewContext(source, context, { filename: 'app.js' });
  return { window, document, appended, appEl };
}

function baseKb(overrides) {
  const kb = {
    configured: true,
    session: { user: { id: 'user-1', email: 'a@example.com' } },
    sdkState: () => 'ready',
    ready: async () => true,
    reloadSdk: async () => {},
    displayName: () => '我',
    isEmailAccount: value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim()),
    profileCompleteness: () => ({ percent: 50, missing: [] }),
    updatePassword: async () => ({ data: {} }),
    resetPassword: async () => ({ data: {} }),
    restore: async () => kb.session,
    listFiles: async () => [],
    listQA: async () => [],
    signUp: async () => ({ needsConfirmation: true, user: { id: 'user-1' } }),
    signInWithPassword: async () => ({ data: { session: null } }),
    resendConfirmation: async () => ({ data: {} }),
    signOut: async () => { kb.session = null; }
  };
  return Object.assign(kb, overrides || {});
}

function openMe(app) {
  app.window.state.profile = { display_name: '我', tags: [], intro: '', expect: '' };
  app.window.openScreen('me', false);
}

function expandPwForm(app) {
  const toggle = app.document.getElementById('me-change-pw');
  assert.ok(toggle, '「我的」页必须有修改密码入口');
  toggle.listeners.click();
  const form = app.document.getElementById('me-pw-form');
  assert.ok(form, '必须渲染修改密码表单容器');
  assert.equal(form.hidden, false, '点击后表单应展开');
  return form;
}

test('改密：新密码不足 8 位时不调用 updatePassword，只给明确提示', async () => {
  const calls = [];
  const kb = baseKb({ updatePassword: async pw => { calls.push(pw); return { data: {} }; } });
  const app = loadApp(kb, {});
  openMe(app);
  const form = expandPwForm(app);
  app.document.getElementById('me-pw-new').value = 'short';
  app.document.getElementById('me-pw-confirm').value = 'short';

  await form.listeners.submit({ preventDefault() {} });

  assert.deepEqual(calls, [], '校验不通过不应发起改密请求');
  assert.ok(app.appended.includes('新密码至少 8 位'), '应 toast 明确原因');
  assert.equal(form.hidden, false, '失败时表单保持展开，方便重填');
});

test('改密：两次输入不一致时不调用 updatePassword', async () => {
  const calls = [];
  const kb = baseKb({ updatePassword: async pw => { calls.push(pw); return { data: {} }; } });
  const app = loadApp(kb, {});
  openMe(app);
  const form = expandPwForm(app);
  app.document.getElementById('me-pw-new').value = 'password123';
  app.document.getElementById('me-pw-confirm').value = 'password124';

  await form.listeners.submit({ preventDefault() {} });

  assert.deepEqual(calls, [], '两次不一致不应发起改密请求');
  assert.ok(app.appended.includes('两次输入的新密码不一致'));
});

test('改密：校验通过才调用 updatePassword，toast 密码已更新并收起表单', async () => {
  const calls = [];
  const session = { user: { id: 'user-1', email: 'a@example.com' } };
  const kb = baseKb({
    session,
    updatePassword: async pw => { calls.push(pw); return { data: { user: { id: 'user-1' } } }; }
  });
  const app = loadApp(kb, {});
  openMe(app);
  const form = expandPwForm(app);
  app.document.getElementById('me-pw-new').value = 'brandnew123';
  app.document.getElementById('me-pw-confirm').value = 'brandnew123';

  await form.listeners.submit({ preventDefault() {} });

  assert.deepEqual(calls, ['brandnew123']);
  assert.ok(app.appended.includes('密码已更新'));
  assert.equal(form.hidden, true, '成功后表单应收起');
  assert.equal(kb.session, session, '改密不退出登录');
  assert.equal(app.document.getElementById('me-pw-new').value, '');
});

test('改密：接口报错时把中文提示透出，不收起表单也不动登录态', async () => {
  const session = { user: { id: 'user-1' } };
  const kb = baseKb({
    session,
    updatePassword: async () => ({ error: { message: '新密码不能和当前密码相同。' } })
  });
  const app = loadApp(kb, {});
  openMe(app);
  const form = expandPwForm(app);
  app.document.getElementById('me-pw-new').value = 'brandnew123';
  app.document.getElementById('me-pw-confirm').value = 'brandnew123';

  await form.listeners.submit({ preventDefault() {} });

  assert.ok(app.appended.includes('新密码不能和当前密码相同。'));
  assert.equal(form.hidden, false);
  assert.equal(kb.session, session);
});

test('忘记密码：合法邮箱调用 resetPassword，文案不暴露邮箱是否存在', async () => {
  const calls = [];
  const kb = baseKb({
    session: null,
    resetPassword: async email => { calls.push(email); return { data: {} }; }
  });
  const app = loadApp(kb, {});
  app.window.renderAuth();

  const link = app.document.getElementById('auth-forgot');
  assert.ok(link, '登录页必须有「忘记密码？」入口');
  link.listeners.click();
  const form = app.document.getElementById('auth-forgot-form');
  assert.equal(form.hidden, false, '点击后应切到邮箱输入');

  app.document.getElementById('auth-forgot-email').value = 'me@example.com';
  await form.listeners.submit({ preventDefault() {} });

  assert.deepEqual(calls, ['me@example.com']);
  assert.equal(
    app.document.getElementById('auth-forgot-status').textContent,
    '如果这个邮箱注册过，重置链接已发送，请查收邮件（收件箱没有时请看垃圾箱）。'
  );
});

test('忘记密码：非法邮箱不调用 resetPassword', async () => {
  const calls = [];
  const kb = baseKb({
    session: null,
    resetPassword: async email => { calls.push(email); return { data: {} }; }
  });
  const app = loadApp(kb, {});
  app.window.renderAuth();

  app.document.getElementById('auth-forgot').listeners.click();
  const form = app.document.getElementById('auth-forgot-form');
  app.document.getElementById('auth-forgot-email').value = 'not-an-email';
  await form.listeners.submit({ preventDefault() {} });

  assert.deepEqual(calls, []);
  assert.match(app.document.getElementById('auth-forgot-status').textContent, /请输入有效的邮箱地址/);
});

test('忘记密码：返回登录后主表单恢复，忘记密码表单收起', async () => {
  const kb = baseKb({ session: null });
  const app = loadApp(kb, {});
  app.window.renderAuth();
  app.document.getElementById('auth-forgot').listeners.click();
  app.document.getElementById('auth-forgot-back').listeners.click();

  assert.equal(app.document.getElementById('auth-forgot-form').hidden, true);
  assert.equal(app.document.getElementById('auth-form').hidden, false);
  assert.equal(app.document.getElementById('auth-heading').textContent, '登录后使用你的分身');
});
