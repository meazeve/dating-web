'use strict';

/*
 * AI 分身对话页渲染回归（零依赖：vm + 手写最小 DOM 桩，不需要 jsdom）。
 *
 * 锁死一条产品底线：对话页永远渲染对话外壳。任何失败（断网 / 超时 / 服务端错误 / 401）
 * 都只能给行内提示，不能把整页换成「暂时无法加载 / 返回心动」，也不能把用户弹走。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const FlowLogic = require('../flow-logic.js');

const source = fs.readFileSync(path.join(__dirname, '..', 'real-flow.js'), 'utf8');

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function element(initial) {
  const listeners = {};
  return Object.assign({
    listeners,
    addEventListener(type, listener) {
      listeners[type] = listener;
    }
  }, initial || {});
}

function loadRealFlow(options = {}) {
  const elements = options.elements || {};
  const state = options.state || { profile: {}, active: 'home', banner: null };
  state.openScreenCalls = state.openScreenCalls || [];
  const window = {
    API: options.api || {},
    KB: options.kb || { guestMode: false, session: null },
    D: {
      icon: () => '<svg></svg>',
      head: (title, subtitle) => `<h1>${escapeHtml(title)}</h1>${subtitle ? `<p>${escapeHtml(subtitle)}</p>` : ''}`,
      link: (label, target) => `<a data-go="${escapeHtml(target)}">${escapeHtml(label)}</a>`,
      button: (label, target) => `<button data-go="${escapeHtml(target)}">${escapeHtml(label)}</button>`
    },
    FlowLogic,
    ScreenHooks: {},
    REAL_SCREENS: new Set(),
    crypto: { randomUUID: () => 'uuid-fixed-1' },
    SCREENS: options.screens || [
      { id: 'home', html: () => 'home' },
      { id: 'onboard-chat', html: () => 'onboard' }
    ],
    addEventListener() {},
    esc: escapeHtml,
    toast() {},
    openScreen(target) {
      state.active = target;
      state.openScreenCalls.push(target);
    },
    render() {
      state.renderCalls = (state.renderCalls || 0) + 1;
    },
    state
  };

  const document = {
    hidden: false,
    getElementById(id) {
      return elements[id] || null;
    },
    querySelector(selector) {
      if (selector === '.onboard-chat') return { scrollTop: 0, scrollHeight: 100 };
      return null;
    },
    querySelectorAll() {
      return [];
    }
  };
  const intervals = new Map();
  let intervalSeq = 0;
  const context = {
    window,
    document,
    location: { search: '' },
    URLSearchParams,
    Intl,
    Date,
    Set,
    Map,
    Promise,
    Math,
    Number,
    Object,
    Array,
    String,
    Boolean,
    JSON,
    console: { warn() {}, error() {}, info() {} },
    setTimeout,
    clearTimeout,
    /* 假定时器：只登记不触发，避免轮换 interval 把测试进程挂住 */
    setInterval(fn, ms) {
      intervalSeq += 1;
      intervals.set(intervalSeq, { fn, ms });
      return intervalSeq;
    },
    clearInterval(id) { intervals.delete(id); },
    confirm: options.confirm || (() => true)
  };
  vm.runInNewContext(source, context, { filename: 'real-flow.js' });
  return {
    window,
    state,
    elements,
    intervals,
    getScreen(id) {
      return window.SCREENS.find(screen => screen.id === id);
    }
  };
}

/* 一个「已建立会话、已有一条消息」的对话页状态 */
function onboardReadyState(overrides) {
  return Object.assign({
    session: { id: 'session-1', state: 'S1_self', canConfirm: false },
    messages: [{ id: 'agent-1', role: 'agent', content: '你的性别是？' }],
    fields: { display_name: { status: 'answered', value: '阿岚', confidence: 1 } },
    openQuestions: [],
    progress: { answered: 1, minAnswered: 9, total: 12 },
    admission: null,
    draftVersion: 1,
    draft: '',
    sending: false,
    starting: false,
    consented: false,
    error: null,
    loaded: true,
    confirmResult: null,
    lastContent: null,
    lastClientMessageId: null,
    pendingClientId: null
  }, overrides || {});
}

test('AI 分身对话：发送失败只给行内提示，不出现整页错误也不跳走', () => {
  const harness = loadRealFlow();
  const { window, state } = harness;
  window.RealState.onboard = onboardReadyState({
    error: { code: 'UPSTREAM_LLM', status: 502, requestId: 'req-1' },
    draft: '我还没说完',
    lastContent: '我还没说完',
    lastClientMessageId: 'c-1'
  });
  state.active = 'onboard-chat';

  const html = harness.getScreen('onboard-chat').html();
  assert.doesNotMatch(html, /暂时无法加载|返回心动/);
  assert.doesNotMatch(html, /data-go="home"/);
  assert.doesNotMatch(html, /data-retry="onboard"/);
  /* 输入框内容与已有消息都还在 */
  assert.match(html, /id="onboard-input"[^>]*>我还没说完<\/textarea>/);
  assert.match(html, /你的性别是？/);
  assert.match(html, /id="onboard-send"/);
  /* 失败文案克制，且 requestId 不进页面 */
  assert.match(html, /AI 分身刚刚没回复，消息已保留，可以重试/);
  assert.doesNotMatch(html, /req-1/);
  assert.equal(state.active, 'onboard-chat');
});

test('AI 分身对话：首次加载失败时对话外壳仍在，并给出可重试的行内状态', () => {
  const harness = loadRealFlow();
  const { window, state } = harness;
  window.RealState.onboard = onboardReadyState({
    session: null,
    messages: [],
    fields: {},
    nextQuestion: null,
    loaded: true,
    error: { code: 'NETWORK', network: true, message: '网络不可用' }
  });
  state.active = 'onboard-chat';

  const html = harness.getScreen('onboard-chat').html();
  assert.match(html, /id="onboard-input"/);
  assert.match(html, /id="onboard-send"/);
  assert.match(html, /chat-inline/);
  assert.match(html, /AI 分身暂时没接上，正在重试…/);
  assert.match(html, /id="onboard-inline-retry"[^>]*>重试</);
  assert.doesNotMatch(html, /暂时无法加载|返回心动/);
  assert.doesNotMatch(html, /data-go="home"|data-retry="onboard"/);
});

test('AI 分身对话：页面文案统一用「AI 分身」，不再出现「资料收集」', () => {
  /* real-flow 只在页面还没注册时补注册，这里给一个不含 onboard-chat 的 SCREENS */
  const harness = loadRealFlow({ screens: [{ id: 'home', html: () => 'home' }] });
  const screen = harness.getScreen('onboard-chat');
  assert.equal(screen.title, 'AI 分身');
  assert.equal(screen.nav, 'AI 分身');

  harness.window.RealState.onboard = onboardReadyState();
  const html = screen.html();
  assert.match(html, /AI 分身/);
  assert.doesNotMatch(html, /资料收集|资料分身/);
});

test('AI 分身对话：会话未建立时发送不崩，建立后自动补发同一条', async () => {
  const sent = [];
  const elements = {
    'onboard-input': element({ value: '我先说说我自己' }),
    'onboard-send': element()
  };
  const harness = loadRealFlow({
    elements,
    api: {
      startOnboarding: async () => ({ session: { id: 'session-new' }, messages: [] }),
      getOnboarding: async () => ({ session: { id: 'session-new' }, messages: [] }),
      sendMessage: async (sessionId, content, options) => {
        sent.push({ sessionId, content, clientMessageId: options && options.clientMessageId });
        return { message: { id: 'agent-9', role: 'agent', content: '收到。' } };
      }
    }
  });
  const { window, state } = harness;
  window.RealState.onboard = onboardReadyState({ session: null, messages: [], loaded: true });
  state.active = 'onboard-chat';

  window.ScreenHooks['onboard-chat']();
  await elements['onboard-send'].listeners.click();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionId, 'session-new');
  assert.equal(sent[0].content, '我先说说我自己');
  assert.equal(sent[0].clientMessageId, 'uuid-fixed-1', '补发要带同一个 clientMessageId');
  assert.equal(window.RealState.onboard.session.id, 'session-new');
  assert.equal(state.active, 'onboard-chat');
});

test('AI 分身对话：401 只给行内重新登录入口，不自动换页', async () => {
  const harness = loadRealFlow();
  const { window, state } = harness;
  window.RealState.onboard = onboardReadyState({ session: null, messages: [], fields: {}, loaded: true });
  state.active = 'onboard-chat';

  await window.onApiUnauthorized({ code: 'AUTH_REQUIRED', status: 401, requestId: 'req-401' });
  assert.equal(state.active, 'onboard-chat');
  assert.deepEqual(state.openScreenCalls, []);

  const html = harness.getScreen('onboard-chat').html();
  assert.match(html, /重新登录/);
  assert.match(html, /data-auth-return/);
  assert.doesNotMatch(html, /暂时无法加载|返回心动|req-401/);
});

test('匹配等待页：状态文案轮换，离开页面时清掉定时器', () => {
  const harness = loadRealFlow({
    screens: [{ id: 'home', html: () => 'home' }, { id: 'matching', html: () => 'matching' }],
    api: {
      /* 挂载时的 watchMatch 会拉一次 currentMatch；这里给失败返回，避免排下一次轮询 */
      currentMatch: async () => { throw new Error('test: no current match'); }
    }
  });
  const { window, state } = harness;
  const statusNode = element({ textContent: '' });
  harness.elements['matching-status-text'] = statusNode;
  state.active = 'matching';

  /* 初始扫描态：状态行带稳定 id，先给第一句轮换文案 */
  const html = harness.getScreen('matching').html();
  assert.match(html, /id="matching-status-text"/);
  assert.match(html, /正在为你寻找值得认识的人…/);
  assert.doesNotMatch(html, /正在匹配，请稍候/);

  /* 挂载 → 起一个 3s 的 interval，并且同一时刻只有一个（重复 render 不叠加） */
  window.ScreenHooks.matching();
  window.ScreenHooks.matching();
  assert.equal(harness.intervals.size, 1);
  const [, timer] = [...harness.intervals][0];
  assert.equal(timer.ms, 3000);

  /* 每 tick 换下一句，循环回到第一句 */
  const expected = [
    '正在分析你们的期待是否合拍…',
    '正在对比生活节奏与关键判据…',
    '快好了，马上就好…',
    '正在为你寻找值得认识的人…'
  ];
  expected.forEach(line => {
    timer.fn();
    assert.equal(statusNode.textContent, line);
  });

  /* 离开匹配页（openScreen 会调 ScreenRuntime.leave）→ interval 必须被清掉 */
  window.ScreenRuntime.leave();
  assert.equal(harness.intervals.size, 0);
});
