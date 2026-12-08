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
  const confirmFn = options.confirm || (() => true);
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
    crypto: { randomUUID: options.uuid || (() => 'uuid-fixed-1') },
    localStorage: options.localStorage || null,
    SCREENS: options.screens || [
      { id: 'home', html: () => 'home' },
      { id: 'onboard-chat', html: () => 'onboard' }
    ],
    addEventListener() {},
    esc: escapeHtml,
    toast() {},
    confirm: confirmFn,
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
    querySelectorAll(selector) {
      return options.querySelectorAll ? (options.querySelectorAll(selector) || []) : [];
    }
  };
  const intervals = new Map();
  const timeouts = new Map();
  let timeoutSeq = 0;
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
    setTimeout: options.fakeTimeouts ? (fn, ms) => { timeoutSeq += 1; timeouts.set(timeoutSeq, { fn, ms }); return timeoutSeq; } : setTimeout,
    clearTimeout: options.fakeTimeouts ? id => timeouts.delete(id) : clearTimeout,
    /* 假定时器：只登记不触发，避免轮换 interval 把测试进程挂住 */
    setInterval(fn, ms) {
      intervalSeq += 1;
      intervals.set(intervalSeq, { fn, ms });
      return intervalSeq;
    },
    clearInterval(id) { intervals.delete(id); },
    confirm: confirmFn,
  };
  vm.runInNewContext(source, context, { filename: 'real-flow.js' });
  return {
    window,
    state,
    elements,
    intervals,
    timeouts,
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

test('入池提示只列五项必填，中文具体原因保留、技术字段不外露', () => {
  assert.match(FlowLogic.admissionText('insufficient_fields', '', { missingFields: ['display_name', 'birth_date', 'expect_text', 'height_cm'] }), /称呼还没有填写；出生日期还没有填写/);
  for (const message of ['display_name unknown', '请补齐 city', '出生日期 confidence=0.5', '请求失败 INTERNAL']) {
    assert.doesNotMatch(FlowLogic.admissionText('insufficient_fields', message), /display_name|unknown|city|confidence|INTERNAL/);
  }
  assert.equal(FlowLogic.admissionText('insufficient_fields', '出生日期还没有填写'), '出生日期还没有填写');
});

test('匹配终态按服务端 startedAt 而非 finishedAt 或客户端时钟归属', () => {
  const attempt = { acceptedAt: '2026-12-07T15:00:00Z' };
  const terminal = { status: 'completed_without_recommendation', startedAt: '2026-12-07T14:00:00Z', finishedAt: '2026-12-07T16:00:00Z' };
  assert.equal(FlowLogic.matchingView(terminal, attempt), null);
  assert.equal(FlowLogic.matchingView({ ...terminal, startedAt: attempt.acceptedAt }, attempt).terminal, true);
  assert.equal(FlowLogic.matchingView(terminal, null).terminal, true);
  assert.equal(FlowLogic.matchingView({ status: 'unexpected' }, null), null);
  assert.equal(FlowLogic.matchingView(null, attempt), null);
});

const settle = () => new Promise(resolve => setImmediate(resolve));

function matchingHarness(results, attempt) {
  let calls = 0;
  const refresh = element({ dataset: { retry: 'currentMatch' } });
  const h = loadRealFlow({
    fakeTimeouts: true,
    screens: [{ id: 'home', html: () => '' }, { id: 'matching', html: () => '' }],
    querySelectorAll: selector => selector === '[data-retry="currentMatch"]' || selector === '[data-retry]' ? [refresh] : [],
    api: { currentMatch: async () => results[Math.min(calls++, results.length - 1)] }
  });
  h.state.active = 'matching';
  h.window.RealState.matchingAttempt = attempt;
  h.refresh = refresh;
  h.calls = () => calls;
  h.html = () => h.getScreen('matching').html();
  h.poll = async () => {
    const [id, timer] = [...h.timeouts][0];
    h.timeouts.delete(id);
    timer.fn();
    await settle();
  };
  return h;
}

for (const status of ['completed_without_recommendation', 'no_candidate', 'failed', 'published']) {
  test('明确匹配终态停止轮询、保留返回和刷新按钮：' + status, async () => {
    const h = matchingHarness([{ match: null, matching: { status, message: '本轮沟通已结束，暂未形成见面建议' } }]);
    h.window.ScreenHooks.matching();
    await settle();
    h.window.ScreenHooks.matching();
    assert.equal(h.calls(), 1);
    assert.equal(h.timeouts.size, 0);
    assert.match(h.html(), /本轮沟通已结束，暂未形成见面建议/);
    assert.doesNotMatch(h.html(), /分身正在和候选人对话|对方拒绝|agentConsent|dialogue_no_mutual_consent/);
    assert.match(h.html(), /再刷新一次|返回心动/);
    h.refresh.onclick();
    await settle();
    assert.equal(h.calls(), 2, '一次刷新只能请求一次');
    assert.equal(h.timeouts.size, 0);
  });
}

test('matching.running 超过旧三次预算仍轮询，message 按文本转义', async () => {
  const h = matchingHarness([{ match: null, matching: { status: 'running', message: '正在沟通 <img src=x onerror=alert(1)>' } }]);
  h.window.ScreenHooks.matching();
  await settle();
  for (let i = 0; i < 4; i += 1) await h.poll();
  assert.equal(h.calls(), 5);
  assert.equal(h.timeouts.size, 1);
  assert.match(h.html(), /正在沟通 &lt;img/);
  assert.doesNotMatch(h.html(), /<img src=x/);
  h.window.ScreenRuntime.leave();
  assert.equal(h.timeouts.size, 0);
});

test('无 matching 的旧接口保持三次轮询兼容', async () => {
  const h = matchingHarness([{ match: null }]);
  h.window.ScreenHooks.matching();
  await settle();
  await h.poll();
  await h.poll();
  assert.equal(h.calls(), 3);
  assert.equal(h.timeouts.size, 0);
  assert.match(h.html(), /再刷新一次/);
});

test('主动触发后忽略旧终态，startedAt 达到 acceptedAt 后才停止', async () => {
  const h = matchingHarness([
    { match: null, matching: { status: 'completed_without_recommendation', message: '上一轮结束', startedAt: '2026-12-07T14:00:00Z', finishedAt: '2026-12-07T14:01:00Z' } },
    { match: null, matching: { status: 'running', message: '本轮正在沟通', startedAt: '2026-12-07T15:00:01Z' } },
    { match: null, matching: { status: 'no_candidate', message: '本轮暂无合适候选', startedAt: '2026-12-07T15:00:01Z' } }
  ], { acceptedAt: '2026-12-07T15:00:00Z' });
  h.window.ScreenHooks.matching();
  await settle();
  assert.equal(h.timeouts.size, 1);
  assert.doesNotMatch(h.html(), /上一轮结束|本轮已结束/);
  assert.match(h.html(), /等待本轮结果/);
  await h.poll();
  assert.equal(h.timeouts.size, 1);
  await h.poll();
  assert.equal(h.timeouts.size, 0);
  assert.match(h.html(), /本轮暂无合适候选/);
});

test('主动触发无服务端边界或无 startedAt，不能把未知轮次当作本轮终态', async () => {
  for (const acceptedAt of [null, '2026-12-07T15:00:00Z']) {
    const h = matchingHarness([{ match: null, matching: { status: 'failed', message: '旧结果' } }], { acceptedAt });
    h.window.ScreenHooks.matching();
    await settle();
    assert.equal(h.timeouts.size, 1);
    assert.doesNotMatch(h.html(), /旧结果|本轮已结束/);
    h.window.ScreenRuntime.leave();
  }
});

test('真实 opt-in 响应保存 acceptedAt，并丢弃页面旧结果', async () => {
  const pair = element();
  const h = loadRealFlow({
    querySelectorAll: selector => selector === '[data-optin-pair]' ? [pair] : [],
    api: {
      optIn: async () => ({ matchRun: { triggered: true, acceptedAt: '2026-12-07T15:00:00Z' } }),
      optInStatus: async () => ({ optedIn: true }),
      home: async () => ({})
    }
  });
  h.window.RealState.data.currentMatch = { match: null, matching: { status: 'failed' } };
  h.window.ScreenHooks.home();
  await pair.onclick();
  assert.equal(h.window.RealState.matchingAttempt.acceptedAt, '2026-12-07T15:00:00Z');
  assert.equal(h.window.RealState.data.currentMatch, null);
  assert.equal(h.state.active, 'matching');
});

test('cooldown 沿用服务端 acceptedAt 和长轮询，不重复触发匹配', async () => {
  let optIns = 0;
  let polls = 0;
  const pair = element();
  const acceptedAt = '2026-12-07T15:00:00Z';
  const h = loadRealFlow({
    fakeTimeouts: true,
    screens: [{ id: 'home', html: () => '' }, { id: 'matching', html: () => '' }],
    querySelectorAll: selector => selector === '[data-optin-pair]' ? [pair] : [],
    api: {
      optIn: async () => { optIns += 1; return { matchRun: { triggered: false, reason: 'cooldown', acceptedAt, retryAfterMs: 0 } }; },
      optInStatus: async () => ({ optedIn: true }),
      home: async () => ({}),
      currentMatch: async () => { polls += 1; return { match: null, matching: { status: 'failed', message: '上一轮错误', startedAt: '2026-12-07T14:00:00Z' } }; }
    }
  });
  h.window.RealState.data.currentMatch = { match: null, matching: { status: 'failed' } };
  h.window.ScreenHooks.home();
  await pair.onclick();
  assert.equal(h.window.RealState.matchingAttempt.acceptedAt, acceptedAt);
  assert.equal(h.window.RealState.data.currentMatch, null);
  h.window.ScreenHooks.matching();
  await settle();
  for (let i = 0; i < 4; i += 1) {
    const [id, timer] = [...h.timeouts][0];
    assert.equal(timer.ms, 5000);
    h.timeouts.delete(id);
    timer.fn();
    await settle();
  }
  assert.equal(polls, 5);
  assert.equal(h.timeouts.size, 1);
  assert.equal(optIns, 1);
  assert.doesNotMatch(h.getScreen('matching').html(), /上一轮错误|本轮已结束/);
  h.window.ScreenRuntime.leave();
});

test('cooldown 缺少有效 acceptedAt 时保持旧接口三次查询兼容', async () => {
  for (const acceptedAt of [null, 'invalid']) {
    const pair = element();
    const h = loadRealFlow({
      querySelectorAll: selector => selector === '[data-optin-pair]' ? [pair] : [],
      api: {
        optIn: async () => ({ matchRun: { triggered: false, reason: 'cooldown', acceptedAt } }),
        optInStatus: async () => ({ optedIn: true }), home: async () => ({})
      }
    });
    h.window.ScreenHooks.home();
    await pair.onclick();
    assert.equal(h.window.RealState.matchingAttempt, undefined);
    assert.equal(h.state.active, 'matching');
  }
});

function entryFields() {
  return Object.fromEntries(Object.entries({ display_name: '小林', gender: 'female', birth_date: '1996-05-06', city: '上海', occupation: '设计师' }).map(([key, value]) => [key, { status: 'answered', value, confidence: 1 }]));
}

function onboardingHarness(overrides = {}, api = {}) {
  let seq = 0;
  const elements = Object.fromEntries(['onboard-input', 'onboard-send', 'onboard-retry', 'onboard-confirm', 'onboard-consent', 'onboard-restart'].map(id => [id, element({ value: '' })]));
  const harness = loadRealFlow({ elements, api, uuid: () => 'uuid-' + (++seq) });
  harness.state.active = 'onboard-chat';
  harness.window.RealState.onboard = onboardReadyState(Object.assign({
    session: { id: 'session-1', state: 'S4_confirm', canConfirm: true }, fields: entryFields()
  }, overrides));
  harness.window.ScreenHooks['onboard-chat']();
  harness.html = () => harness.getScreen('onboard-chat').html();
  harness.ob = harness.window.RealState.onboard;
  return harness;
}

test('S4 缺称呼仍能聊天补正，不根据确认态锁定输入', async () => {
  const calls = [];
  const fields = entryFields();
  fields.display_name = { status: 'unknown' };
  const h = onboardingHarness({ fields }, { sendMessage: async (...args) => {
    calls.push(args);
    return { extracted: { display_name: entryFields().display_name }, message: { id: 'answer', role: 'agent', content: '记住你的称呼了。' }, draftVersion: 2 };
  } });
  assert.doesNotMatch(h.html().match(/<textarea[^>]*>/)[0], /disabled/);
  assert.match(h.html(), /称呼还没有填写/);
  assert.doesNotMatch(h.html(), /达到 9 项可确认|display_name|unknown|confidence/);
  h.elements['onboard-input'].value = '叫我小林';
  await h.elements['onboard-send'].listeners.click();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], '叫我小林');
  assert.equal(h.ob.fields.display_name.value, '小林');
  assert.equal(h.ob.sending, false);
  assert.equal(h.ob.draft, '');
  assert.match(h.html(), /记住你的称呼了。/);
  assert.doesNotMatch(h.html().match(/id="onboard-confirm"[^>]*>/)[0], /disabled/);
});

test('五项基础信息即可确认：七项选填、旧 progress.minAnswered 不成为门槛', () => {
  const h = onboardingHarness({ session: { id: 's1', state: 'S3_expectation', canConfirm: false } });
  assert.match(h.html(), /5 项基础信息必填，其余 7 项选填/);
  assert.doesNotMatch(h.html().match(/id="onboard-confirm"[^>]*>/)[0], /disabled/);
  assert.equal((h.html().match(/class="field-chip miss"/g) || []).length, 0);
  assert.equal((h.html().match(/class="field-chip on"/g) || []).length, 5);
});

for (const failure of [{ code: 'NETWORK', timeout: true, network: true }, { code: 'UPSTREAM_LLM', status: 502 }]) {
  test('发送失败恢复输入，普通发送与重试均复用同一消息幂等键：' + failure.code, async () => {
    const calls = [];
    const h = onboardingHarness({}, { sendMessage: async (...args) => { calls.push(args); throw failure; } });
    h.elements['onboard-input'].value = '叫我小林';
    await h.elements['onboard-send'].listeners.click();
    const renders = h.state.renderCalls;
    assert.equal(h.ob.sending, false);
    assert.equal(h.ob.draft, '叫我小林');
    assert.doesNotMatch(h.html().match(/<textarea[^>]*>/)[0], /disabled/);
    assert.doesNotMatch(h.html(), /正在整理…/);
    await h.elements['onboard-send'].listeners.click();
    await h.elements['onboard-retry'].listeners.click();
    assert.deepEqual(calls.map(call => call[2].clientMessageId), ['uuid-1', 'uuid-1', 'uuid-1']);
    assert.ok(h.state.renderCalls > renders);
  });
}

test('发送中双击、快捷键、确认和重来均不产生并行提交', async () => {
  let finish;
  let calls = 0;
  const h = onboardingHarness({ consented: true }, { sendMessage: () => { calls += 1; return new Promise(resolve => { finish = resolve; }); } });
  h.elements['onboard-input'].value = '叫我小林';
  const pending = h.elements['onboard-send'].listeners.click();
  await h.elements['onboard-send'].listeners.click();
  h.elements['onboard-input'].onkeydown({ key: 'Enter', ctrlKey: true, preventDefault() {} });
  await h.elements['onboard-confirm'].listeners.click();
  await h.elements['onboard-restart'].listeners.click();
  assert.equal(calls, 1);
  assert.match(h.html().match(/id="onboard-confirm"[^>]*>/)[0], /disabled/);
  finish({ message: { id: 'ok', role: 'agent', content: '收到' } });
  await pending;
  assert.equal(h.ob.sending, false);
});

test('未主动勾选协议时，聊天和确认均不会代签授权', async () => {
  let consents = 0;
  let confirms = 0;
  const h = onboardingHarness({}, {
    consents: async () => { consents += 1; },
    confirmOnboarding: async () => { confirms += 1; },
    sendMessage: async () => ({ message: { id: 'ok', role: 'agent', content: '收到' } })
  });
  await h.elements['onboard-confirm'].listeners.click();
  h.elements['onboard-input'].value = '还有一点补充';
  await h.elements['onboard-send'].listeners.click();
  assert.equal(consents, 0);
  assert.equal(confirms, 0);
});

for (const failure of [{ code: 'NETWORK', timeout: true, network: true }, { code: 'UPSTREAM_DB', status: 503 }]) {
  test('确认失败 finally 刷新释放，保留草稿并稳定重试：' + failure.code, async () => {
    const calls = [];
    let consents = 0;
    const h = onboardingHarness({ consented: true, draft: '我还想补充周末爱好' }, {
      consents: async () => { consents += 1; },
      confirmOnboarding: async (id, payload) => { calls.push({ id, payload: JSON.stringify(payload) }); throw failure; }
    });
    for (let i = 0; i < 2; i += 1) {
      const renders = h.state.renderCalls || 0;
      await h.elements['onboard-confirm'].listeners.click();
      assert.equal(h.ob.sending, false);
      assert.equal(h.ob.draft, '我还想补充周末爱好');
      assert.equal(h.state.renderCalls - renders, 2);
      assert.doesNotMatch(h.html(), /正在整理…/);
      assert.doesNotMatch(h.html().match(/id="onboard-confirm"[^>]*>/)[0], /disabled/);
    }
    assert.equal(consents, 1);
    assert.equal(calls[0].payload, calls[1].payload);
    assert.equal(h.state.active, 'onboard-chat');
  });
}

test('确认中不可重复请求，失败后补正资料使用新确认键和新版本', async () => {
  let reject;
  let consents = 0;
  const payloads = [];
  const h = onboardingHarness({ consented: true }, {
    consents: async () => { consents += 1; },
    confirmOnboarding: (id, payload) => { payloads.push(payload); return new Promise((resolve, fail) => { reject = fail; }); },
    sendMessage: async () => ({ draftVersion: 3, message: { id: 'a2', role: 'agent', content: '已更正。' } })
  });
  const pending = h.elements['onboard-confirm'].listeners.click();
  await h.elements['onboard-confirm'].listeners.click();
  await Promise.resolve();
  assert.equal(consents, 1);
  assert.equal(payloads.length, 1);
  reject({ code: 'NETWORK', timeout: true });
  await pending;
  h.elements['onboard-input'].value = '补充一下';
  await h.elements['onboard-send'].listeners.click();
  const second = h.elements['onboard-confirm'].listeners.click();
  await Promise.resolve();
  assert.notEqual(payloads[0].confirmIdempotencyKey, payloads[1].confirmIdempotencyKey);
  assert.equal(payloads[1].draftVersion, 3);
  reject({ code: 'UPSTREAM_DB' });
  await second;
});

test('授权失败也释放 loading，且不执行确认', async () => {
  const h = onboardingHarness({ consented: true }, { consents: async () => { throw { code: 'NETWORK', network: true }; } });
  await h.elements['onboard-confirm'].listeners.click();
  assert.equal(h.ob.sending, false);
  assert.equal(h.state.renderCalls, 2);
  assert.equal(h.ob.consentSaved, undefined);
});

test('确认返回未入池时显示具体中文原因并转义，不暴露技术字段', async () => {
  const h = onboardingHarness({ consented: true }, {
    consents: async () => {},
    confirmOnboarding: async () => ({ admitted: false, state: 'S4_confirm', draftVersion: 4, admissionReason: 'insufficient_fields', missingFields: ['display_name', 'expect_text'] })
  });
  await h.elements['onboard-confirm'].listeners.click();
  assert.match(h.html(), /称呼还没有填写/);
  assert.doesNotMatch(h.html(), /insufficient_fields|display_name|expect_text|我想认识的人还没有填写/);
  h.ob.confirmResult.message = '请确认称呼 <img src=x onerror=alert(1)>';
  assert.match(h.html(), /请确认称呼 &lt;img/);
  assert.doesNotMatch(h.html(), /<img src=x/);
  assert.equal(h.ob.draftVersion, 4);
  assert.equal(h.ob.sending, false);
});

test('确认校验错误用后端具体中文提示，HTML 不能执行', async () => {
  const h = onboardingHarness({ consented: true }, {
    consents: async () => {},
    confirmOnboarding: async () => { throw { code: 'VALIDATION_ERROR', message: '请补充称呼 <script>bad()</script>' }; }
  });
  await h.elements['onboard-confirm'].listeners.click();
  assert.match(h.html(), /请补充称呼 &lt;script&gt;/);
  assert.doesNotMatch(h.html(), /<script>bad/);
});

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

test('分身对话：按用户名署名，红娘消息不下发，不再出现 A/B 代号', () => {
  const harness = loadRealFlow({
    screens: [{ id: 'home', html: () => 'home' }, { id: 'dialogue', html: () => '' }]
  });
  const { window } = harness;
  window.RealState.status.matchDetail = 'ready';
  window.RealState.data.me = { id: 'u-a', displayName: '阿岚' };
  window.RealState.data.matchDetail = {
    match: { id: 'm-1', status: 'awaiting_decision' },
    me: { userId: 'u-a', side: 'a', decision: 'pending', displayName: '阿岚' },
    peer: { userId: 'u-b', displayName: '亦辰' },
    dialogue: {
      status: 'done',
      rounds: 9,
      messages: [
        { round: 1, speaker: 'a_agent', content: '你好' },
        { round: 1, speaker: 'b_agent', content: '你也好' },
        { round: 1, speaker: 'moderator', content: '双方再说具体一点。' }
      ]
    }
  };

  const html = harness.getScreen('dialogue').html();
  assert.match(html, /<p class="speaker">阿岚<\/p>/);
  assert.match(html, /<p class="speaker">亦辰<\/p>/);
  assert.doesNotMatch(html, /<p class="speaker">红娘<\/p>/);
  assert.doesNotMatch(html, /双方再说具体一点/);
  assert.doesNotMatch(html, /AI 分身 [AB]|我的 AI 分身|对方的 AI 分身/);
});

test('分身对话：只展示本人思考与双向同意状态，非 mutual 不显示结论', () => {
  const harness = loadRealFlow({
    screens: [{ id: 'home', html: () => 'home' }, { id: 'dialogue', html: () => '' }]
  });
  const { window } = harness;
  window.RealState.status.matchDetail = 'ready';
  window.RealState.data.me = { id: 'u-a', displayName: '阿岚' };
  window.RealState.data.matchDetail = {
    match: { id: 'm-1', status: 'awaiting_decision' },
    me: { userId: 'u-a', side: 'a', decision: 'pending', displayName: '阿岚' },
    peer: { userId: 'u-b', displayName: '亦辰' },
    dialogue: {
      status: 'done',
      rounds: 9,
      summary: '双方都很合适。',
      agentConsent: { mutual: false, mine: true },
      thinking: [{ round: 3, text: '对方的家庭观需要再确认。' }],
      messages: [
        { round: 1, speaker: 'a_agent', content: '你好' },
        { round: 1, speaker: 'b_agent', content: '你也好' }
      ]
    }
  };

  const html = harness.getScreen('dialogue').html();
  assert.match(html, /你的分身在判断什么/);
  assert.match(html, /对方的家庭观需要再确认/);
  assert.match(html, /对方的分身这次还有顾虑/);
  assert.doesNotMatch(html, /双方都很合适/);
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

/* ---------- 注册引导（性别 / 关于我 / 我想认识的人 / 头像）接真实 API ----------
 * 产品决策：三步都可跳过、不强制 12 项资料；引导只需完成一次（做过就不再弹），
 * 完成标记 = localStorage `dating.onboarded`，资料里已有 gender 也视为完成。 */

function fakeStorage(initial) {
  const store = Object.assign({}, initial);
  return {
    store,
    getItem: key => (key in store ? store[key] : null),
    setItem: (key, value) => { store[key] = String(value); },
    removeItem: key => { delete store[key]; }
  };
}

const ONBOARD_SCREENS = [
  { id: 'home', html: () => 'home' },
  { id: 'gender', html: () => 'gender' },
  { id: 'profile-input', html: () => 'profile-input' },
  { id: 'photos', html: () => 'photos' }
];

test('注册引导：无 dating.onboarded 标记且资料无 gender → 启动落点是「我是」', async () => {
  const harness = loadRealFlow({
    localStorage: fakeStorage(),
    api: {
      me: async () => ({ id: 'user-1' }),
      getProfile: async () => ({ fields: {}, version: 1, tags: [] })
    }
  });
  const result = await harness.window.RealFlow.bootstrap();
  assert.equal(result.entry, 'gender');
});

test('注册引导：localStorage 已有 dating.onboarded 标记 → 直接进心动，不再弹引导', async () => {
  const harness = loadRealFlow({
    localStorage: fakeStorage({ 'dating.onboarded': '1' }),
    api: {
      me: async () => ({ id: 'user-1' }),
      getProfile: async () => ({ fields: {}, version: 1, tags: [] })
    }
  });
  const result = await harness.window.RealFlow.bootstrap();
  assert.equal(result.entry, 'home');
});

test('注册引导：资料已有 gender 视为已完成，落点心动并补写 dating.onboarded 标记', async () => {
  const storage = fakeStorage();
  const harness = loadRealFlow({
    localStorage: storage,
    api: {
      me: async () => ({ id: 'user-1' }),
      getProfile: async () => ({ fields: { gender: { status: 'answered', value: 'female' } }, version: 3, tags: [] })
    }
  });
  const result = await harness.window.RealFlow.bootstrap();
  assert.equal(result.entry, 'home');
  assert.equal(storage.store['dating.onboarded'], '1');
});

test('注册引导：性别选择后 PUT /api/profile 保存成功才进入资料填写', async () => {
  const puts = [];
  const maleBtn = element({ dataset: { obGender: 'male' } });
  const elements = {
    'ob-gender-continue': element({ disabled: false, textContent: '' }),
    'ob-gender-skip': element()
  };
  const harness = loadRealFlow({
    elements,
    screens: ONBOARD_SCREENS,
    localStorage: fakeStorage(),
    querySelectorAll: selector => (selector === '[data-ob-gender]' ? [maleBtn] : []),
    state: { profile: { _version: 1, gender: null, intro: '', expect: '' }, active: 'gender', banner: null },
    api: {
      putProfile: async (version, fields) => {
        puts.push({ version, fields });
        return { fields: { gender: fields.gender }, version: version + 1, tags: [] };
      }
    }
  });
  harness.window.ScreenHooks.gender();
  maleBtn.listeners.click();
  await elements['ob-gender-continue'].listeners.click();

  assert.equal(puts.length, 1);
  assert.equal(puts[0].version, 1, '要带当前版本号（乐观锁）');
  /* patch 只带 gender，不碰其它字段（vm 里建的对象原型不同，逐属性断言） */
  assert.deepEqual(Object.keys(puts[0].fields), ['gender']);
  assert.equal(puts[0].fields.gender.status, 'answered');
  assert.equal(puts[0].fields.gender.value, 'male');
  assert.equal(harness.state.active, 'profile-input');
  assert.equal(harness.state.profile.gender, 'male', '保存成功后本地资料同步回显');
});

test('注册引导：性别保存失败不进入下一步，留在本页且「先跳过」仍可用', async () => {
  const femaleBtn = element({ dataset: { obGender: 'female' } });
  const elements = { 'ob-gender-continue': element(), 'ob-gender-skip': element() };
  const harness = loadRealFlow({
    elements,
    screens: ONBOARD_SCREENS,
    localStorage: fakeStorage(),
    querySelectorAll: selector => (selector === '[data-ob-gender]' ? [femaleBtn] : []),
    state: { profile: { _version: 1, gender: null }, active: 'gender', banner: null },
    kb: { guestMode: false, session: null },
    api: {
      putProfile: async () => { throw Object.assign(new Error('网络不可用'), { network: true }); }
    }
  });
  harness.window.ScreenHooks.gender();
  femaleBtn.listeners.click();
  await elements['ob-gender-continue'].listeners.click();

  assert.equal(harness.state.active, 'gender');
  assert.deepEqual(harness.state.openScreenCalls, []);

  elements['ob-gender-skip'].listeners.click();
  assert.equal(harness.state.active, 'profile-input');
});

test('注册引导：资料页回显 bio/expect，「先跳过」不调任何保存接口直接进头像', () => {
  const puts = [];
  const elements = {
    'ob-bio': element({ value: '' }),
    'ob-expect': element({ value: '' }),
    'ob-profile-continue': element(),
    'ob-profile-skip': element()
  };
  const harness = loadRealFlow({
    elements,
    screens: ONBOARD_SCREENS,
    state: { profile: { _version: 1, intro: '喜欢散步和展览', expect: '想认识认真沟通的人' }, active: 'profile-input', banner: null },
    api: { putProfile: async (...args) => { puts.push(args); return {}; } }
  });

  /* 回显：两段已存文本都出现在 textarea 里 */
  const html = harness.getScreen('profile-input').html();
  assert.match(html, /id="ob-expect"[^>]*>想认识认真沟通的人<\/textarea>/);
  assert.match(html, /id="ob-bio"[^>]*>喜欢散步和展览<\/textarea>/);

  harness.window.ScreenHooks['profile-input']();
  elements['ob-profile-skip'].listeners.click();
  assert.equal(harness.state.active, 'photos');
  assert.equal(puts.length, 0, '跳过不产生写请求');
});

test('注册引导：资料页两段文本可留空保存（patch 带 unknown 状态清空）', async () => {
  const puts = [];
  const elements = {
    'ob-bio': element({ value: '' }),
    'ob-expect': element({ value: '' }),
    'ob-profile-continue': element(),
    'ob-profile-skip': element()
  };
  const harness = loadRealFlow({
    elements,
    screens: ONBOARD_SCREENS,
    state: { profile: { _version: 2, intro: '旧内容', expect: '' }, active: 'profile-input', banner: null },
    api: {
      putProfile: async (version, fields) => {
        puts.push({ version, fields });
        return { fields: {}, version: version + 1, tags: [] };
      }
    }
  });
  harness.window.ScreenHooks['profile-input']();
  await elements['ob-profile-continue'].listeners.click();

  assert.equal(puts.length, 1);
  assert.deepEqual(Object.keys(puts[0].fields), ['bio_text'], 'expect 没变不传');
  assert.equal(puts[0].fields.bio_text.status, 'unknown', '清空 bio 用 unknown 状态');
  assert.equal(harness.state.active, 'photos');
});

test('注册引导：头像步「完成」与「跳过」都写 dating.onboarded 并回心动', () => {
  const storage = fakeStorage();
  const elements = {
    'ob-photo-file': element(),
    'ob-photos-continue': element(),
    'ob-photos-skip': element()
  };
  const harness = loadRealFlow({
    elements,
    screens: ONBOARD_SCREENS,
    localStorage: storage,
    kb: { guestMode: false, session: null },
    state: { profile: {}, active: 'photos', banner: null }
  });

  /* 0 张照片也允许直接完成（可跳过，不强制上传） */
  harness.window.ScreenHooks.photos();
  elements['ob-photos-skip'].listeners.click();
  assert.equal(harness.state.active, 'home');
  assert.equal(storage.store['dating.onboarded'], '1');

  /* 再来一次（完成按钮路径）：标记保持，仍回心动 */
  harness.state.active = 'photos';
  elements['ob-photos-continue'].listeners.click();
  assert.equal(harness.state.active, 'home');
  assert.equal(storage.store['dating.onboarded'], '1');
});

test('我的分身：三分区可用；游客态提示登录', () => {
  const harness = loadRealFlow({
    screens: [{ id: 'home', html: () => 'home' }, { id: 'agent-profile', html: () => '' }]
  });
  const { window } = harness;
  window.RealState.status.agentProfile = 'ready';
  window.RealState.data.agentProfile = {
    memories: [{ id: 'm-1', text: '不喜欢烟味', createdAt: '2026-12-01T00:00:00Z' }],
    knowledge: [
      { id: 'k-1', name: '关于我.md', kind: 'text', status: 'parsed', excerpt: '周末喜欢爬山。' },
      { id: 'k-2', name: '简历.docx', kind: 'document', status: 'pending_parse' }
    ],
    instruction: '回答简短一点'
  };

  const html = harness.getScreen('agent-profile').html();
  assert.match(html, /近期记忆/);
  assert.match(html, /知识库/);
  assert.match(html, /指令/);
  assert.match(html, /不喜欢烟味/);
  assert.match(html, /关于我.md/);
  assert.match(html, /待解析/);
  assert.match(html, /回答简短一点/);

  const guestHarness = loadRealFlow({
    screens: [{ id: 'home', html: () => 'home' }, { id: 'agent-profile', html: () => '' }],
    kb: { guestMode: true, session: null }
  });
  const guestHtml = guestHarness.getScreen('agent-profile').html();
  assert.match(guestHtml, /登录后可以使用「我的分身」/);
});

test('对话记录：列表合并资料收集与配对提问，回复区只给进行中的配对线程', () => {
  const harness = loadRealFlow({
    screens: [
      { id: 'home', html: () => 'home' },
      { id: 'agent-threads', html: () => '' },
      { id: 'agent-thread', html: () => '' }
    ]
  });
  const { window } = harness;
  window.RealState.status.agentThreads = 'ready';
  window.RealState.data.agentThreads = {
    items: [
      {
        id: 't-1', kind: 'match', title: '和小 B匹配时，分身想问你', status: 'open',
        updatedAt: '2026-12-07T10:00:00Z',
        lastMessage: { role: 'agent', content: '对方问到「老家」，我这边没有你的真实信息。' }
      },
      {
        id: 't-2', kind: 'match', title: '和小 C匹配时，分身想问你', status: 'open', pendingReply: true,
        updatedAt: '2026-12-07T09:00:00Z',
        lastMessage: { role: 'agent', content: '对方问到「过去的感情经历」' }
      },
      { id: 's-1', kind: 'onboarding', title: '资料收集', status: 'closed', updatedAt: null, lastMessage: null }
    ]
  };
  const listHtml = harness.getScreen('agent-threads').html();
  assert.match(listHtml, /配对提问/);
  assert.match(listHtml, /资料收集/);
  assert.match(listHtml, /data-open-thread="t-1"/);
  assert.match(listHtml, /对方问到「老家」/);
  assert.match(listHtml, /可以回复/);
  // 只被提问、没回复过的线程不进记录；资料收集不是配对线程，不给删除
  assert.ok(!/data-open-thread="t-2"/.test(listHtml));
  assert.ok(!/过去的感情经历/.test(listHtml));
  assert.match(listHtml, /data-delete-thread="t-1"/);
  assert.match(listHtml, /批量删除/);
  assert.ok(!/data-delete-thread="s-1"/.test(listHtml));

  // 只有待回复的提问时，列表为空但提示区分「还没回过分身」
  window.RealState.data.agentThreads = {
    items: [
      { id: 't-9', kind: 'match', title: '和小 D匹配时，分身想问你', status: 'open', pendingReply: true,
        updatedAt: '2026-12-07T09:00:00Z', lastMessage: { role: 'agent', content: '对方问到「家庭」' } }
    ]
  };
  const pendingOnlyHtml = harness.getScreen('agent-threads').html();
  assert.match(pendingOnlyHtml, /还没有回复过的对话/);
  assert.ok(!/批量删除/.test(pendingOnlyHtml));

  window.RealState.status.agentThread = 'ready';
  window.RealState.data.agentThread = {
    thread: { id: 't-1', kind: 'match', title: '和小 B匹配时，分身想问你', status: 'open' },
    messages: [
      { id: 'm-1', role: 'agent', content: '对方问到「老家」，方便跟我说说吗？' },
      { id: 'm-2', role: 'owner', content: '老家在苏州' }
    ]
  };
  const detailHtml = harness.getScreen('agent-thread').html();
  assert.match(detailHtml, /id="at-input"/);
  assert.match(detailHtml, /老家在苏州/);
  assert.match(detailHtml, /自动记进分身记忆/);

  window.RealState.data.agentThread = {
    thread: { id: 's-1', kind: 'onboarding', title: '资料收集', status: 'closed' },
    messages: [{ id: 'm-1', role: 'owner', content: '我在上海做产品经理' }]
  };
  const readonlyHtml = harness.getScreen('agent-thread').html();
  assert.ok(!/id="at-input"/.test(readonlyHtml));
  assert.match(readonlyHtml, /只读/);
});

test('对话记录：单删确认后调删除接口并刷新，批量删除勾选后整批提交', async () => {
  const deleted = [];
  const batchDeleted = [];
  const delBtn = element({ dataset: { deleteThread: 't-1' }, disabled: false });
  const boxes = [{ checked: false, dataset: { threadSelect: 't-1' } }];
  const elements = {
    'thread-manage-toggle': element(),
    'thread-select-all': element(),
    'thread-delete-selected': element({ disabled: true })
  };
  const harness = loadRealFlow({
    elements,
    screens: [
      { id: 'home', html: () => 'home' },
      { id: 'agent-threads', html: () => '' }
    ],
    querySelectorAll(selector) {
      if (selector === '[data-thread-select]') return boxes;
      if (selector === '[data-delete-thread]') return [delBtn];
      return [];
    },
    api: {
      deleteAgentThread: async id => { deleted.push(id); },
      deleteAgentThreads: async ids => { batchDeleted.push(ids); return { removed: ids.length }; }
    }
  });
  const { window, state } = harness;
  const readyItems = () => ({
    items: [
      {
        id: 't-1', kind: 'match', title: '和小 B匹配时，分身想问你', status: 'open',
        updatedAt: '2026-12-07T10:00:00Z',
        lastMessage: { role: 'owner', content: '老家在苏州' }
      },
      { id: 's-1', kind: 'onboarding', title: '资料收集', status: 'closed', updatedAt: null, lastMessage: null }
    ]
  });
  window.RealState.status.agentThreads = 'ready';
  window.RealState.data.agentThreads = readyItems();

  // 单条删除：确认后调接口，删除完成回到列表并清缓存重拉
  window.ScreenHooks['agent-threads']();
  await delBtn.onclick({ stopPropagation() {} });
  assert.deepEqual(deleted, ['t-1']);
  assert.equal(window.RealState.status.agentThreads, 'idle');
  assert.ok(state.openScreenCalls.includes('agent-threads'));

  // 进入批量模式，全选后整批删除
  window.RealState.status.agentThreads = 'ready';
  window.RealState.data.agentThreads = readyItems();
  elements['thread-manage-toggle'].listeners.click();
  window.ScreenHooks['agent-threads']();
  elements['thread-select-all'].listeners.click();
  assert.equal(boxes[0].checked, true);
  await elements['thread-delete-selected'].listeners.click({
    currentTarget: elements['thread-delete-selected']
  });
  // vm 沙箱里的数组原型和宿主不同，转成普通数组再比
  assert.deepEqual(batchDeleted.map(list => Array.from(list)), [['t-1']]);
  assert.equal(window.RealState.status.agentThreads, 'idle');
});

test('匹配详情：有配对提问线程时，心动→约会之间露出「你的分身想问你」卡片', () => {
  const harness = loadRealFlow({
    screens: [
      { id: 'home', html: () => 'home' },
      { id: 'recommendation', html: () => '' }
    ]
  });
  const { window } = harness;
  window.RealState.matchId = 'match-1';
  window.RealState.status.matchDetail = 'ready';
  window.RealState.data.matchDetail = {
    match: { id: 'match-1', status: 'awaiting_decision', reasons: ['作息相近'], score: 0.8 },
    peer: { displayName: '小 B' },
    ownerThread: {
      id: 't-1', status: 'open', title: '和小 B匹配时，分身想问你',
      lastMessage: { role: 'agent', content: '对方问到「老家」，没敢替你编。' }
    }
  };
  const html = harness.getScreen('recommendation').html();
  assert.match(html, /你的分身想问你/);
  assert.match(html, /去回复分身/);
  assert.match(html, /对方问到「老家」/);
});

test('心动首页：初筛通过后直接露出「和分身的对话」并可直接点入线程', () => {
  const harness = loadRealFlow({
    screens: [{ id: 'home', html: () => '' }]
  });
  const { window } = harness;
  window.RealState.status.home = 'ready';
  window.RealState.data.home = {
    me: { displayName: '小 A' },
    onboarding: { completed: true, eligible: true },
    eligibility: { canMatch: true },
    agentQuestion: { threadId: 't-9', question: '对方问到老家，方便说说吗？', title: '和分身的对话' }
  };
  const html = harness.getScreen('home').html();
  assert.match(html, /和分身的对话/);
  assert.match(html, /对方问到老家/);
  assert.match(html, /data-open-thread="t-9"/);
  assert.match(html, /去回复分身/);
});

test('心动首页：没有待回复的提问时不渲染分身卡片', () => {
  const harness = loadRealFlow({
    screens: [{ id: 'home', html: () => '' }]
  });
  const { window } = harness;
  window.RealState.status.home = 'ready';
  window.RealState.data.home = {
    me: { displayName: '小 A' },
    onboarding: { completed: true, eligible: true },
    eligibility: { canMatch: true },
    agentQuestion: null
  };
  const html = harness.getScreen('home').html();
  assert.doesNotMatch(html, /和分身的对话/);
});

test('记录页：暂停等资料时卡片显示分身问题，点击直接进入对话线程', () => {
  const harness = loadRealFlow({
    screens: [{ id: 'records', html: () => '' }]
  });
  const { window } = harness;
  window.RealState.status.matches = 'ready';
  window.RealState.data.matches = {
    items: [{
      id: 'match-1',
      status: 'pending_dialogue',
      inProgress: true,
      closeReason: 'dialogue_waiting_owner',
      createdAt: '2026-12-08T02:00:00Z',
      ownerThread: { id: 't-9', question: '对方问到老家，方便说说吗？' }
    }]
  };
  const html = harness.getScreen('records').html();
  assert.match(html, /和分身的对话/);
  assert.match(html, /对方问到老家/);
  assert.match(html, /data-open-thread="t-9"/);
});

test('暂停等资料：matching 视图提示去对话记录，且不算终态', () => {
  const view = FlowLogic.matchingView({ status: 'waiting_owner', startedAt: '2026-12-08T08:00:00Z' }, null);
  assert.ok(view);
  assert.equal(view.terminal, false);
  assert.match(view.message, /对话记录/);
});
