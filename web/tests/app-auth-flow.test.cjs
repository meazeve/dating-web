'use strict';

/*
 * 登录页注册/登录流程回归（零依赖：vm + 最小 DOM 桩）。
 *
 * 锁死三种注册/验证模式的前端行为：
 *   1) 需要确认邮箱时，明确提示「查收确认邮件」并渲染「重新发送确认邮件」；
 *   2) 后端开启自动确认（/api/config auth.autoConfirm）时，先 confirm 再 signIn；
 *   3) 登录失败且是邮箱未确认时，同样给出重发入口。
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

  const location = { search: '', hostname: 'localhost', reload() {} };
  const window = {
    D: { icon: () => '<svg></svg>' },
    ProfileForm: { toast: null },
    KB: kb,
    API: api,
    SCREENS: [{ id: 'home', html: () => 'home', title: '', nav: '', tab: 'home' }],
    RealFlow: { bootstrap: async () => ({ entry: 'home' }) },
    addEventListener() {}
  };
  /* toast/超时定时器无需真的等待：2000ms 以上一律不安排，避免测试变慢。 */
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

  return {
    window,
    document,
    known,
    appended,
    appEl,
    async submit({ mode, email, password }) {
      window.renderAuth();
      const account = document.getElementById('auth-account');
      const pass = document.getElementById('auth-pass');
      account.value = email;
      pass.value = password;
      document.getElementById(mode === 'register' ? 'auth-mode-register' : 'auth-mode-login').onclick();
      await document.getElementById('auth-form').onsubmit({ preventDefault() {} });
      return document.getElementById('auth-status');
    }
  };
}

function baseKb(overrides) {
  const kb = {
    configured: true,
    session: null,
    sdkState: () => 'ready',
    ready: async () => true,
    reloadSdk: async () => {},
    displayName: () => '我',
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

test('注册需要确认：提示查收邮件 + 渲染重发按钮，点击后 toast 已重新发送', async () => {
  const resends = [];
  const kb = baseKb({
    resendConfirmation: async email => { resends.push(email); return { data: {} }; }
  });
  const app = loadApp(kb, { config: async () => ({ auth: { autoConfirm: false } }) });
  const status = await app.submit({ mode: 'register', email: 'new@example.com', password: 'password123' });

  assert.match(status.innerHTML, /确认邮件已发送到 new@example.com/);
  assert.match(status.innerHTML, /请点邮件里的链接完成注册/);
  const resend = app.document.getElementById('auth-resend');
  assert.ok(resend, '必须渲染重发按钮');
  assert.match(status.innerHTML, /重新发送确认邮件/);

  await resend.listeners.click({ target: resend });
  assert.deepEqual(resends, ['new@example.com']);
  assert.ok(app.appended.includes('已重新发送'), '点击后应 toast 已重新发送');
});

test('自动确认开启：注册后先 confirmSignup 再 signInWithPassword', async () => {
  const calls = [];
  const kb = baseKb({
    signUp: async () => { calls.push('signUp'); return { needsConfirmation: true, user: { id: 'user-1' } }; },
    signInWithPassword: async (email, password) => {
      calls.push('signIn:' + email + ':' + password);
      kb.session = { user: { id: 'user-1' }, access_token: 'token-1' };
      return { data: { session: kb.session } };
    }
  });
  const api = {
    config: async () => ({ auth: { autoConfirm: true, mode: 'auto-confirm' } }),
    confirmSignup: async userId => { calls.push('confirm:' + userId); return { userId, confirmed: true }; }
  };
  const app = loadApp(kb, api);
  const status = await app.submit({ mode: 'register', email: 'new@example.com', password: 'password123' });

  assert.deepEqual(calls, ['signUp', 'confirm:user-1', 'signIn:new@example.com:password123']);
  assert.equal(status.textContent, '注册成功，正在进入…');
  assert.ok(kb.session, '自动确认后应建立登录态');
});

test('登录撞到未确认邮箱：提示查收邮件并给出重发按钮', async () => {
  const kb = baseKb({
    signInWithPassword: async () => ({
      error: { code: 'email_not_confirmed', message: 'Email not confirmed', status: 400 },
      needsConfirmation: true
    })
  });
  const app = loadApp(kb, { config: async () => ({ auth: { autoConfirm: false } }) });
  const status = await app.submit({ mode: 'login', email: 'pending@example.com', password: 'password123' });

  assert.match(status.innerHTML, /这个邮箱还没完成确认，请查收确认邮件/);
  assert.ok(app.document.getElementById('auth-resend'), '登录失败也要能重发');
  assert.doesNotMatch(status.innerHTML, /Supabase|email_not_confirmed/);
});
