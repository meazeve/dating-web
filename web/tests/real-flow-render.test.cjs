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
    crypto: { randomUUID: () => 'uuid-fixed-1' },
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
    confirm: confirmFn,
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
