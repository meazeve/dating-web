/*
 * web/real-flow.js —— 把端到端主路径从演示数据切到真实产品 API（Lane E）
 *
 * 只依赖 window.API（api-client.js）与 cloud.js 的 KB（Auth/Storage）。
 * 页面结构、样式与导航沿用原型；未接通的页面继续保留「演示数据」角标。
 * 每页都有：加载态 / 空态 / 错误态；网络断开时回退到 DemoHtml 并明确标注。
 */
(() => {
  const API = window.API;
  const { esc, toast, openScreen, render, state } = window;
  const D = window.D;
  const KB = window.KB;

  /* ---------- 页面级状态 ---------- */
  const RS = window.RealState = {
    data: {},        // 接口返回的数据
    status: {},      // idle | loading | ready | offline | error
    error: {},
    matchId: null,
    dateId: null,
    threadId: null,
    threadKind: null,
    onboard: null,
    lastAction: null
  };

  const ICON = (name, size = 20) => D.icon(name, size);
  const DEV = !!window.DEV_USER_ID || new URLSearchParams(location.search).get('dev') === '1';
  const CONSENT_VERSION = window.CONSENT_VERSION || '2026-12-01';
  const CONSENT_TYPES = ['terms', 'privacy', 'ai_agent'];

  const FIELD_LABELS = {
    display_name: '称呼', gender: '性别', birth_date: '出生日期', city: '常住城市',
    height_cm: '身高', education_level: '学历', occupation: '职业',
    relationship_status: '期待的恋爱状态', wants_kids: '是否要孩子',
    bio_text: '关于我', expect_text: '我想认识的人', gender_preference: '想认识的人的性别'
  };
  /* 注册引导三步（性别/关于我/我想认识的人/头像）已接真实 API，只剩纯原型演示页 */
  const MOCK_ONLY = ['demo'];

  /* 状态 → 文案的映射放在 flow-logic.js（纯函数，可单测），这里只取别名 */
  const FL = window.FlowLogic;
  const { MATCH_TEXT, DATE_TEXT, ADMISSION_TEXT, REPORT_TEXT } = FL;
  const errText = FL.errText;
  const { fmtDate, fmtClock, fmtWhen } = FL;

  /* 错误 toast 统一带“反馈给运维”：自动带上 requestId / code，方便运维定位。 */
  function errDetail(err) {
    const e = err || {};
    return { errorText: errText(err), requestId: e.requestId || null, code: e.code || null, status: e.status || null };
  }
  function toastError(text, err) {
    if (typeof window.toastError !== 'function') return toast(text);
    /* 只有文案没有 err（比如逐文件上传失败的字符串）时，别让 errDetail 覆盖成“未知错误” */
    window.toastError(text, err ? errDetail(err) : { requestId: null });
  }

  /* ---------- 通用工具 ---------- */

  /* 日期输入框用上海时区的 YYYY-MM-DD，避免 UTC 跨天把最早可选日算早一天 */
  function shDate(offsetDays) {
    const d = new Date(Date.now() + (offsetDays || 0) * 86400000);
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(d);
    } catch (_) {
      return d.toISOString().slice(0, 10);
    }
  }
  function newUuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    if (window.KB && typeof window.KB.uniqueId === 'function') return window.KB.uniqueId();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }
  function firstPhoto(peer) {
    const photo = peer && Array.isArray(peer.photos) ? peer.photos.find(p => p && p.url) : null;
    return photo ? photo.url : null;
  }
  function peerAvatar(peer, size = 44) {
    const url = firstPhoto(peer);
    if (url) return `<img class="avatar" src="${esc(url)}" alt="${esc(peer.displayName || '对方')}的照片" style="width:${size}px;height:${size}px">`;
    const initial = (peer && peer.displayName ? peer.displayName.trim().charAt(0) : '·') || '·';
    return `<span class="peer-placeholder" aria-hidden="true" style="width:${size}px;height:${size}px">${esc(initial)}</span>`;
  }
  function statusTag(text) { return `<span class="tag">${esc(text)}</span>`; }

  /* 匹配理由有两种形状：契约里的字符串，或 {kind,text,evidence} 结构。
     统一取文本，否则直接 esc(对象) 会渲染成 [object Object]。 */
  function reasonText(reason) {
    if (typeof reason === 'string') return reason;
    if (reason && typeof reason.text === 'string') return reason.text;
    return '';
  }
  function reasonsText(reasons) {
    return (Array.isArray(reasons) ? reasons : []).map(reasonText).filter(Boolean);
  }

  /* ---------- 加载 / 错误 / 空态 ---------- */

  function loadingBlock(text) {
    return `<div class="real-state">
      <div class="waiting-dots" aria-hidden="true"><i></i><i></i><i></i></div>
      <p class="small muted">${esc(text || '正在加载…')}</p>
    </div>`;
  }
  function errorBlock(err, retryKey, extra = '') {
    const consent = err && err.code === 'CONSENT_REQUIRED'
      ? `<button class="btn btn-outline" data-consent-grant>同意用户协议 / 隐私政策 / AI 对话并继续</button>`
      : '';
    return `<div class="stack">
      <div class="empty-panel" style="padding-top:40px">
        <div class="status-symbol">${ICON('clock', 30)}</div>
        <h2>暂时无法加载</h2>
        <p>${esc(errText(err))}</p>
        ${window.OpsFeedback ? `<p class="tiny muted" style="text-align:center">${window.OpsFeedback.link('反馈给运维', errDetail(err))}</p>` : ''}
      </div>
      ${extra}
      ${consent}
      ${retryKey ? `<button class="btn btn-outline" data-retry="${esc(retryKey)}">重试</button>` : ''}
      <button class="btn btn-ghost" data-go="home">返回心动</button>
      ${err && err.requestId ? `<p class="tiny muted" style="text-align:center">requestId: ${esc(err.requestId)}</p>` : ''}
    </div>`;
  }
  function emptyBlock({ icon = 'heart', title, text = '', actions = '' }) {
    return `<div class="stack">
      <div class="empty-panel" style="padding-top:40px">
        <div class="status-symbol">${ICON(icon, 32)}</div>
        <h2>${esc(title)}</h2>
        <p>${text}</p>
      </div>
      ${actions}
    </div>`;
  }
  function offlineBlock(id, note) {
    const demo = window.DemoHtml && window.DemoHtml[id] ? window.DemoHtml[id]() : '';
    console.warn('[offline] 页面 ' + id + ' 显示离线态' + (note ? '：' + note : ''));
    return `<div class="demo-fallback">
      ${demo}
      <button class="btn btn-outline" data-retry="__reload" style="margin-top:16px">重新连接</button>
    </div>`;
  }
  function setBanner(text, kind, action) {
    state.banner = text ? { text, kind: kind || '', action: action || null } : null;
  }

  /* ---------- 数据加载 ---------- */

  const FETCHERS = {
    me: () => API.me(),
    home: () => API.home(),
    optin: () => API.optInStatus(),
    profile: () => API.getProfile(),
    currentMatch: () => API.currentMatch(),
    matchDetail: () => Promise.all([
      API.getMatch(RS.matchId),
      API.listAgentThreads().catch(() => null)
    ]).then(([detail, threads]) => {
      const items = (threads && threads.items) || [];
      const ownerThread = items.find(item => item.kind === 'match' && item.matchId === RS.matchId) || null;
      return Object.assign({}, detail, { ownerThread });
    }),
    agentThreads: () => API.listAgentThreads(),
    agentThread: () => (RS.threadKind === 'onboarding'
      ? API.getOnboardingThread(RS.threadId)
      : API.getAgentThread(RS.threadId)),
    matches: () => API.listMatches({ status: 'all', limit: 20 }),
    datesUpcoming: () => API.listDates('upcoming'),
    datesCompleted: () => API.listDates('completed'),
    datesCancelled: () => API.listDates('cancelled'),
    dateDetail: () => API.getDate(RS.dateId),
    feedbackList: () => API.listFeedback(),
    notifications: () => API.notifications({ limit: 20 }),
    agentProfile: () => Promise.all([
      API.listAgentMemories(),
      API.listAgentKnowledge(),
      API.getAgentInstruction()
    ]).then(([memories, knowledge, instruction]) => ({
      memories: (memories && memories.items) || [],
      knowledge: (knowledge && knowledge.items) || [],
      instruction: (instruction && instruction.instruction && instruction.instruction.text) || ''
    }))
  };
  const inflight = {};

  async function load(key, fetcher, options = {}) {
    /* 游客态：不请求需要登录的产品 API，页面直接显示「还没有…」空态。
       否则 401 会把首页打成「暂时无法加载」并反复弹登录。 */
    if (KB.guestMode) {
      RS.status[key] = 'idle';
      RS.error[key] = null;
      return { ok: false, guest: true };
    }
    if (inflight[key] && !options.force) return inflight[key];
    if (!options.silent) { RS.status[key] = 'loading'; render(); }
    const task = (async () => {
      try {
        const data = await fetcher();
        RS.data[key] = data;
        RS.error[key] = null;
        RS.status[key] = 'ready';
        return { ok: true, data };
      } catch (err) {
        RS.error[key] = err;
        RS.status[key] = err && err.network ? 'offline' : 'error';
        return { ok: false, error: err };
      } finally {
        delete inflight[key];
        if (!options.silent) render();
      }
    })();
    inflight[key] = task;
    return task;
  }

  async function ensure(key, fetcher) {
    const status = RS.status[key];
    /* 只有「没加载过」才自动拉取；loading/ready/offline/error 都交给重试按钮，
       否则 mount → load → render → mount 会形成死循环。 */
    if (status && status !== 'idle') return { ok: status === 'ready', cached: true };
    return load(key, fetcher);
  }

  function bindRetries(refresh) {
    document.querySelectorAll('[data-retry]').forEach(btn => {
      btn.onclick = () => {
        if (btn.dataset.retry === '__reload') {
          const key = refresh ? refresh() : null;
          if (key) { RS.status[key] = 'idle'; ensure(key, FETCHERS[key]); }
          return;
        }
        retry(btn.dataset.retry);
      };
    });
    /* 缺授权时（CONSENT_REQUIRED）给一个明确的「同意并继续」，不靠静默自动授权 */
    document.querySelectorAll('[data-consent-grant]').forEach(btn => {
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await API.consents(CONSENT_TYPES);
          toast('已记录授权');
          const key = refresh ? refresh() : null;
          if (key) { RS.status[key] = 'idle'; retry(key); }
        } catch (err) {
          toastError(errText(err), err);
        } finally {
          btn.disabled = false;
        }
      };
    });
  }
  function retry(key) {
    RS.status[key] = 'idle';
    const fetcher = FETCHERS[key];
    if (fetcher) load(key, fetcher, { force: true });
  }

  /* 写操作成功后让聚合页失效，避免回到首页/约会列表看到旧状态 */
  function invalidateHome() {
    RS.status.home = 'idle';
    RS.error.home = null;
  }
  function invalidateDates() {
    ['datesUpcoming', 'datesCompleted', 'datesCancelled'].forEach(key => {
      RS.status[key] = 'idle';
      RS.error[key] = null;
    });
  }

  /* ---------- 轮询 ---------- */
  let pollTimer = null;
  function stopPoll() { if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; } }
  function schedulePoll(fn, ms) {
    stopPoll();
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (document.hidden) { schedulePoll(fn, ms); return; }
      Promise.resolve().then(fn).catch(err => console.error('[poll]', err));
    }, ms);
  }
  window.ScreenRuntime = {
    leave() {
      stopPoll();
      watchingMatch = false;
      waitingPoll = false;
      stopMatchingPhrases();
      /* 开发者/离线演示的横幅是全局的（sticky），只清页面级网络错误提示 */
      if (!state.banner || !state.banner.sticky) setBanner(null);
    }
  };

  /* ---------- 匹配等待页轮换文案 ---------- */
  const MATCHING_STATUS_LINES = [
    '正在为你寻找值得认识的人…',
    '正在分析你们的期待是否合拍…',
    '正在对比生活节奏与关键判据…',
    '快好了，马上就好…'
  ];
  const MATCHING_STATUS_MS = 3000;
  let matchingPhraseTimer = null;
  let matchingPhraseIdx = 0;
  /* 挂载时启动；已运行时复用同一 timer（渲染会重建节点，但文案 span 靠 id 定位，不重置轮换进度） */
  function startMatchingPhrases() {
    if (matchingPhraseTimer) return;
    const el = document.getElementById('matching-status-text');
    /* 轮询耗尽后页面切成「暂无匹配」卡片，状态行不在了，就不再空转 */
    if (!el) { stopMatchingPhrases(); return; }
    matchingPhraseTimer = setInterval(() => {
      matchingPhraseIdx = (matchingPhraseIdx + 1) % MATCHING_STATUS_LINES.length;
      const node = document.getElementById('matching-status-text');
      if (node) node.textContent = MATCHING_STATUS_LINES[matchingPhraseIdx];
    }, MATCHING_STATUS_MS);
  }
  function stopMatchingPhrases() {
    if (matchingPhraseTimer) { clearInterval(matchingPhraseTimer); matchingPhraseTimer = null; }
    matchingPhraseIdx = 0;
  }

  /* ---------- 首页 ---------- */

  function devPanel() {
    return `<div class="soft-card stack-sm" style="margin-top:6px">
      <div class="row between"><strong class="small">开发调试</strong>${DEV ? statusTag('DEV') : ''}</div>
      <p class="tiny muted">触发一次匹配（POST /api/matching/run，需要 admin 或 ops 角色）。仅本地开发使用，失败会明确提示。</p>
      <button class="btn btn-soft btn-sm" id="dev-run-match" ${DEV ? '' : 'disabled'}>触发匹配（仅开发）</button>
      <p class="tiny muted" id="dev-run-result" role="status" aria-live="polite"></p>
    </div>`;
  }

  function homeHtml() {
    /* 游客态：不显示"一直在读取"的假加载，直接给空态与登录入口 */
    if (KB.guestMode) {
      return `<section class="stack home-real">
        <header class="row between">
          <div><p class="tiny muted">我的分身</p><h1 class="page-title">欢迎来到千寻</h1></div>
        </header>
        <div class="records-empty-state">
          <h2>还没有匹配，快来开启你的心动吧</h2>
          <p class="muted">登录后即可报名本周匹配，让 AI 分身先替你去聊。</p>
          <button class="btn btn-primary" data-auth-return type="button" style="width:auto">登录 / 注册</button>
        </div>
      </section>`;
    }
    const status = RS.status.home;
    if (status === 'offline') return offlineBlock('home');
    if (status === 'error') return errorBlock(RS.error.home, 'home');
    if (status !== 'ready') return loadingBlock('正在读取你的匹配状态…');
    const home = RS.data.home || {};
    const me = home.me || {};
    const onboarding = home.onboarding || {};
    const eligibility = home.eligibility || {};
    const match = home.match;
    const unread = home.notifications && home.notifications.unread ? Number(home.notifications.unread) : 0;
    const upcoming = (home.dates && home.dates.upcoming) || [];
    const pending = (home.dates && home.dates.pendingFeedback) || [];
    const agentQuestion = home.agentQuestion;

    let onboardingCard = '';
    if (!onboarding.completed) {
      onboardingCard = `<div class="notice">
        资料还不多，随时可以继续补充；填写的内容用于推荐和 AI 分身对话时的引导。
        <button class="text-link" data-go="onboard-chat">继续资料收集</button>
      </div>`;
    } else if (!onboarding.eligible) {
      const reason = FL.admissionText(onboarding.reason, onboarding.message, onboarding);
      onboardingCard = `<div class="notice warn">${esc(reason)}<button class="text-link" data-go="onboard-chat">查看资料</button></div>`;
    }

    let matchCard = '';
    if (match) {
      const reasons = reasonsText(match.reasons).slice(0, 3);
      matchCard = `<section class="card stack-sm">
        <div class="row between">
          <div class="person-line">${peerAvatar(match.peer, 48)}<div>
            <strong>${esc(match.peer && match.peer.displayName || '对方')}</strong>
            <p class="tiny muted">${esc([match.peer && match.peer.ageBand, match.peer && match.peer.city].filter(Boolean).join(' · ') || '资料对方已隐藏')}</p>
          </div></div>
          ${statusTag(MATCH_TEXT[match.status] || match.status)}
        </div>
        ${reasons.length ? `<ul class="reasons">${reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : '<p class="tiny muted">分身还没给出理由</p>'}
        <div class="action-pair">
          <button class="btn btn-outline" data-open-match="${esc(match.id)}" data-open-match-target="dialogue">完整分身对话</button>
          <button class="btn btn-primary" data-open-match="${esc(match.id)}" data-open-match-target="recommendation">看匹配结果</button>
        </div>
        ${match.status === 'mutual_yes' ? `<button class="text-link" data-close-match="${esc(match.id)}" type="button">结束这段匹配</button>` : ''}
      </section>`;
    } else {
      const canMatch = eligibility.canMatch;
      const optin = RS.data.optin || {};
      const optedIn = Boolean(optin.optedIn);
      const autoWeekly = Boolean(optin.autoWeekly);
      const statusText = !canMatch ? '暂不可匹配' : (optedIn ? '已报名' : '未报名');
      matchCard = `<section class="card stack-sm">
        <div class="row between"><strong>本周匹配</strong>${statusTag(statusText)}</div>
        <p class="small muted">${canMatch
          ? (optedIn
            ? '你已报名本周匹配。点「开始配对」会马上为你跑一次，之后每周一 00:00 重新报名。'
            : '报名后才能进入本周匹配池；点「开始配对」会立刻跑一次匹配。')
          : esc(FL.admissionText(eligibility.reason, eligibility.message, eligibility))}</p>
        ${canMatch ? `
        <div class="action-pair">
          <button class="btn ${optedIn ? 'btn-soft' : 'btn-primary'}" data-optin-enroll ${optedIn ? 'disabled' : ''}>${optedIn ? '已报名本周匹配' : '报名本周匹配'}</button>
        </div>
        <label class="optin-check"><input type="checkbox" data-optin-auto-enroll ${autoWeekly ? 'checked' : ''}><span>自动每周进入配对池子</span></label>
        <div class="action-pair" style="margin-top:6px">
          <button class="btn btn-outline" data-optin-pair>开始配对</button>
        </div>
        ` : `<div class="action-pair"><button class="btn btn-primary" data-go="onboard-chat">完善资料</button></div>`}
      </section>`;
    }

    let agentCard = '';
    if (agentQuestion && agentQuestion.threadId) {
      // 初筛通过后分身已经在替用户聊：缺资料时在心动页直接露出询问入口，不再只藏在「我的 → 对话记录」
      agentCard = `<section class="card stack-sm">
        <div class="row between"><strong>和分身的对话</strong>${statusTag('等你回复')}</div>
        <p class="small muted">你的分身已经在和对方的分身聊了。遇到没有你真实资料的问题，分身没敢替你编，先来问你：</p>
        <p class="small">「${esc(String(agentQuestion.question || '').slice(0, 90))}」</p>
        <div class="action-pair">
          <button class="btn btn-primary" data-open-thread="${esc(agentQuestion.threadId)}" data-thread-kind="match">去回复分身</button>
        </div>
      </section>`;
    }

    const summary = [];
    if (upcoming.length) summary.push(`待赴约 ${upcoming.length} 个`);
    if (pending.length) summary.push(`待反馈 ${pending.length} 个`);

    return `<section class="stack home-real">
      <header class="row between">
        <div>
          <p class="tiny muted">我的分身</p>
          <h1 class="page-title">你好，${esc(me.displayName || state.profile?.display_name || '你')}</h1>
        </div>
        <button class="btn btn-soft btn-sm" style="width:auto" data-go="notifications">通知${unread ? ` · ${unread}` : ''}</button>
      </header>
      ${onboardingCard}
      ${agentCard}
      ${matchCard}
      ${summary.length ? `<p class="small muted">${esc(summary.join('，'))} · <button class="text-link" data-go="dates">查看约会</button></p>` : ''}
      <div class="row" style="gap:10px">
        <button class="btn btn-soft btn-sm" data-go="me">我的资料</button>
        <button class="btn btn-soft btn-sm" data-go="records">匹配记录</button>
        <button class="btn btn-soft btn-sm" data-go="safety">安全中心</button>
      </div>
      ${DEV ? devPanel() : ''}
    </section>`;
  }

  /* 本周报名 + 自动报名偏好（产品决策：每周一 00:00 清空，重新报名）
     报名成功后服务端会立刻为该用户跑一次 scope=user 匹配（后台执行）。 */
  async function doOptIn(btn, autoWeekly) {
    if (btn) btn.disabled = true;
    try {
      const result = await API.optIn(autoWeekly);
      const runTriggered = Boolean(result && result.matchRun && result.matchRun.triggered);
      const runAccepted = runTriggered || Boolean(result && result.matchRun
        && result.matchRun.reason === 'cooldown' && Number.isFinite(Date.parse(result.matchRun.acceptedAt)));
      if (runAccepted) {
        RS.matchingAttempt = { acceptedAt: result.matchRun.acceptedAt || null };
        RS.data.currentMatch = null;
        RS.status.currentMatch = 'idle';
        watchMatch.exhausted = false;
        watchMatch.attempts = 0;
        watchMatch.maxAttempts = 40;
        watchMatch.intervalMs = 5000;
      }
      toast(runTriggered ? '已报名，正在为你配对' : '已报名本周匹配');
      RS.status.optin = 'idle';
      RS.error.optin = null;
      invalidateHome();
      await Promise.all([
        load('optin', FETCHERS.optin, { force: true, silent: true }),
        load('home', FETCHERS.home, { force: true, silent: true })
      ]);
      render();
      return runAccepted ? { ok: true, runTriggered, runAccepted: true } : true;
    } catch (err) {
      toastError(errText(err), err);
      return false;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function bindOptin() {
    document.querySelectorAll('[data-optin-enroll]').forEach(btn => {
      btn.onclick = () => {
        const auto = document.querySelector('[data-optin-auto-enroll]');
        doOptIn(btn, auto ? Boolean(auto.checked) : false);
      };
    });
    /* 「开始配对」不再有独立开关：与「报名」共用同一个 [data-optin-auto-enroll] 的值 */
    document.querySelectorAll('[data-optin-pair]').forEach(btn => {
      btn.onclick = async () => {
        const auto = document.querySelector('[data-optin-auto-enroll]');
        const ok = await doOptIn(btn, auto ? Boolean(auto.checked) : false);
        if (ok) {
          /* 用户主动进入匹配页：清掉上一轮的轮询用尽标记，重新看一次结果 */
          watchMatch.exhausted = false;
          watchMatch.attempts = 0;
          /* 报名已触发后台匹配：双分身对话要几十秒到几分钟，轮询窗口跟着放宽 */
          const runAccepted = ok !== true && Boolean(ok.runAccepted);
          watchMatch.maxAttempts = runAccepted ? 40 : 3;
          watchMatch.intervalMs = runAccepted ? 5000 : 4000;
          openScreen('matching');
        }
      };
    });
    document.querySelectorAll('[data-optin-auto-enroll]').forEach(cb => {
      cb.onchange = async () => {
        const next = Boolean(cb.checked);
        cb.disabled = true;
        try {
          await API.updateOptInSettings(next);
          toast(next ? '已开启：每周一自动进入配对池' : '已关闭每周自动报名');
          await load('optin', FETCHERS.optin, { force: true, silent: true });
          render();
        } catch (err) {
          cb.checked = !next;
          toastError(errText(err), err);
        } finally {
          cb.disabled = false;
        }
      };
    });
  }

  window.ScreenHooks.home = () => {
    bindRetries(() => 'home');
    bindOpeners();
    document.getElementById('dev-run-match')?.addEventListener('click', runMatching);
    bindOptin();
    ensure('home', FETCHERS.home);
    ensure('optin', FETCHERS.optin);
  };

  /* 统一绑定「点开某个匹配 / 约会」，首页与记录页共用 */
  function bindOpeners() {
    document.querySelectorAll('[data-open-thread]').forEach(node => {
      node.onclick = () => {
        RS.threadId = node.dataset.openThread;
        RS.threadKind = node.dataset.threadKind || 'match';
        RS.status.agentThread = 'idle';
        openScreen('agent-thread');
      };
    });
    document.querySelectorAll('[data-open-match]').forEach(node => {
      node.onclick = () => {
        RS.matchId = node.dataset.openMatch;
        RS.status.matchDetail = 'idle';
        openScreen(node.dataset.openMatchTarget || 'match-detail');
      };
    });
    document.querySelectorAll('[data-close-match]').forEach(node => {
      node.onclick = async () => {
        if (!window.confirm('结束后这段匹配会释放回匹配池，未完成的约会也会取消。确定吗？')) return;
        node.disabled = true;
        try {
          await API.closeMatch(node.dataset.closeMatch);
          toast('这段匹配已结束');
          await load('home', FETCHERS.home, { force: true, silent: true });
          await load('optin', FETCHERS.optin, { force: true, silent: true });
          render();
        } catch (err) {
          node.disabled = false;
          toastError(errText(err), err);
        }
      };
    });
    document.querySelectorAll('[data-open-date]').forEach(node => {
      node.onclick = () => {
        RS.dateId = node.dataset.openDate;
        RS.status.dateDetail = 'idle';
        const active = state.active;
        openScreen(active === 'dates-done' ? 'date-history' : 'date-confirmed');
      };
    });
  }

  async function runMatching() {
    const btn = document.getElementById('dev-run-match');
    const out = document.getElementById('dev-run-result');
    if (btn) btn.disabled = true;
    if (out) out.textContent = '正在触发匹配…';
    try {
      const result = await API.matchingRun('all');
      const counts = (result && result.counts) || {};
      const text = `已完成：候选 ${counts.candidates ?? 0}，入围 ${counts.dialoguesStarted ?? 0}，发布 ${counts.matchesPublished ?? 0}`;
      if (out) out.textContent = text;
      toast('匹配已运行');
      RS.status.home = 'idle';
      ensure('home', FETCHERS.home);
    } catch (err) {
      const text = `触发失败：${errText(err)}${err.status === 403 ? '（需要 admin/ops 角色）' : ''}`;
      if (out) out.textContent = text;
      toast(text);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ---------- 匹配中（轮询 /matches/current，不假跳转） ---------- */
  let watchingMatch = false;

  function matchingHtml() {
    const status = RS.status.currentMatch;
    if (status === 'offline') return offlineBlock('matching');
    if (status === 'error' && RS.error.currentMatch && !RS.error.currentMatch.network) {
      return errorBlock(RS.error.currentMatch, 'currentMatch', '<p class="tiny muted" style="text-align:center">匹配服务暂时不可用，资料已保留。</p>');
    }
    const current = RS.data.currentMatch || {};
    const hasMatch = !!current.match;
    const matching = FL.matchingView(current.matching, RS.matchingAttempt);
    const terminal = !hasMatch && matching && matching.terminal;
    const pendingRun = !hasMatch && current.matching && !matching && RS.matchingAttempt;
    const phase = terminal ? 'waiting' : FL.matchPhase({ status, hasMatch });
    const scanning = `<section class="matching-page matching-refined">
      <header class="matching-heading"><h1>正在查询<br>本周的匹配结果</h1></header>
      <div class="matching-scene" aria-hidden="true">
        <div class="matching-halo"></div><div class="matching-orbit"></div>
        <article class="match-profile-card match-card-self"><span class="match-card-icon">${ICON('person', 25)}</span><strong>我是谁</strong><span class="match-card-lines"><i></i><i></i><i></i></span></article>
        <article class="match-profile-card match-card-wish"><span class="match-card-icon">${ICON('heart', 25)}</span><strong>我想找谁</strong><span class="match-card-lines"><i></i><i></i><i></i></span></article>
        <div class="matching-heart">${ICON('heart', 28)}</div>
      </div>
      <div class="matching-status" role="status"><div class="waiting-dots" aria-hidden="true"><i></i><i></i><i></i></div><p id="matching-status-text" data-phrase="${matchingPhraseIdx}">${MATCHING_STATUS_LINES[matchingPhraseIdx]}</p></div>
      <div class="matching-exit">${D.link('稍后再看', 'home')}</div>
      ${DEV ? devPanel() : ''}
    </section>`;
    if (phase !== 'waiting') return scanning;
    return `<section class="stack matching-page matching-refined">
      <header class="matching-heading"><h1>还没有<br>新的匹配结果</h1></header>
      <div class="soft-card stack-sm">
        <div class="row between"><strong class="small">当前状态</strong>${statusTag(terminal ? '本轮已结束' : '等待中')}</div>
        <p class="small muted">${esc(matching ? matching.message : (pendingRun ? '已收到本次配对请求，正在等待本轮结果。' : '你的分身正在和候选人对话，有合适的人时结果会出现在这里，也会发通知给你。'))}</p>
        ${terminal ? '' : `<p class="tiny muted">${pendingRun ? '上一轮结果不代表本次配对结果。' : (matching ? '页面会继续自动刷新。' : `已刷新 ${watchMatch.maxAttempts || 3} 次，暂时没有新结果。`)}可以稍后再来看，或回心动页再点一次「开始配对」。</p>`}
      </div>
      <button class="btn btn-primary" data-retry="currentMatch">再刷新一次</button>
      <button class="btn btn-outline" data-go="home">返回心动</button>
      ${DEV ? devPanel() : ''}
    </section>`;
  }

  window.ScreenHooks.matching = () => {
    document.getElementById('dev-run-match')?.addEventListener('click', runMatching);
    /* 状态文案轮换：渲染会重建节点，用 id 定位；leave() 里统一 clearInterval */
    startMatchingPhrases();
    /* 每次 render 都会重建节点，listener 只挂在新节点上，不会叠加触发 */
    document.querySelectorAll('[data-retry="currentMatch"]').forEach(btn => {
      btn.onclick = () => {
        if (watchingMatch) return;
        watchMatch.exhausted = false;
        watchMatch.attempts = 0;
        watchingMatch = true;
        watchMatch();
      };
    });
    /* 3 次轮询用尽后（exhausted）不再自动重启，只能由用户点「再刷新一次」恢复 */
    if (!watchingMatch && !watchMatch.exhausted) { watchingMatch = true; watchMatch.attempts = 0; watchMatch(); }
  };

  async function watchMatch() {
    if (!watchingMatch) return;
    if (state.active !== 'matching') { watchingMatch = false; return; }
    const res = await load('currentMatch', FETCHERS.currentMatch, { silent: true });
    if (!watchingMatch) return;
    if (state.active !== 'matching') { watchingMatch = false; return; }
    if (!res.ok) {
      watchingMatch = false;
      if (res.error && res.error.network) { RS.status.currentMatch = 'offline'; render(); }
      else { RS.status.currentMatch = 'error'; RS.error.currentMatch = res.error; render(); }
      return;
    }
    const match = res.data && res.data.match;
    if (match) {
      watchingMatch = false;
      RS.matchId = match.id;
      openScreen('recommendation');
      return;
    }
    const matching = FL.matchingView(res.data && res.data.matching, RS.matchingAttempt);
    if (matching && matching.terminal) {
      watchingMatch = false;
      watchMatch.exhausted = true;
      stopPoll();
      stopMatchingPhrases();
      render();
      return;
    }
    watchMatch.attempts = (watchMatch.attempts || 0) + 1;
    RS.status.currentMatch = 'ready';
    if ((!matching || matching.status !== 'running') && watchMatch.attempts >= (watchMatch.maxAttempts || 3)) {
      /* 不假跳转成功页：停在匹配页展示真实「暂无匹配」状态与刷新/触发入口 */
      watchingMatch = false;
      watchMatch.exhausted = true;
      watchMatch.attempts = 0;
      render();
      return;
    }
    render();
    schedulePoll(watchMatch, watchMatch.intervalMs || 4000);
  }

  /* ---------- 匹配详情 ---------- */

  async function ensureMatchDetail(force) {
    if (!force) {
      const st = RS.status.matchDetail;
      const detail = RS.data.matchDetail;
      /* 详情还没落到 RS.data 时也算「同一目标」：否则 matchId 已设置、detail 为空会让
         same 变成 falsy，loading 守卫失效 → mount→load→render 无限循环。 */
      const same = !RS.matchId || !detail || (detail.match && detail.match.id === RS.matchId);
      if (st === 'ready' && same) return { ok: true, cached: true };
      /* loading/offline/error 时不再自动重拉，避免 mount→load→render 死循环 */
      if (st && st !== 'idle' && same) return { ok: false, cached: true, error: RS.error.matchDetail };
    }
    if (!RS.matchId) {
      const cur = await load('currentMatch', FETCHERS.currentMatch, { force: true, silent: true });
      if (!cur.ok) return cur;
      RS.matchId = cur.data && cur.data.match ? cur.data.match.id : null;
    }
    if (!RS.matchId) return { ok: false, error: { code: 'NOT_FOUND', message: '当前没有可查看的匹配' } };
    return load('matchDetail', FETCHERS.matchDetail, { force });
  }

  function matchDetailStatusBlock(id) {
    const status = RS.status.matchDetail;
    if (status === 'offline') return offlineBlock(id || 'recommendation');
    if (status === 'error') {
      const err = RS.error.matchDetail;
      if (err && err.code === 'NOT_FOUND') {
        return emptyBlock({
          icon: 'heart', title: '这次匹配暂时看不了',
          text: '可能已经被取消或过期。',
          actions: '<button class="btn btn-outline" data-go="home">返回心动</button>'
        });
      }
      return errorBlock(err, 'matchDetail');
    }
    return null;
  }

  function reasonsList(reasons) {
    const list = reasonsText(reasons);
    if (!list.length) return '<p class="tiny muted">分身还没有给出匹配理由。</p>';
    return `<section class="recommend-reasons">
      <h2 class="reason-heading">${ICON('heart', 17)}为什么值得见</h2>
      <ul class="reasons">${list.map(r => `<li><span class="reason-mark">${ICON('check', 12)}</span><span class="reason-copy">${esc(r)}</span></li>`).join('')}</ul>
    </section>`;
  }

  /* ---------- 结论三选一（verdict.recommendation / conditions） ---------- */

  const VERDICT_LABELS = { invest: '投：可以见', pass: '不投：关键处不合', conditional: '满足条件再考虑' };

  function dialogueVerdictHtml(dialogue) {
    const rec = dialogue && dialogue.recommendation;
    if (!VERDICT_LABELS[rec]) return '';
    const conditions = Array.isArray(dialogue.conditions) ? dialogue.conditions.filter(Boolean) : [];
    const condHtml = rec === 'conditional' && conditions.length
      ? `<ul class="verdict-conditions">${conditions.map(c => `<li>${esc(c)}</li>`).join('')}</ul>`
      : '';
    return `<p class="verdict-call">${esc(VERDICT_LABELS[rec])}</p>${condHtml}`;
  }

  /* ---------- 决策辅助面板（dialogue.decisionSupport，追加信息） ---------- */

  /* 归一化后的中文档位（低/中/高）→ 徽标配色用的小写档位 */
  const DS_LEVEL = { '低': 'low', '中': 'medium', '高': 'high' };
  const DS_MAX_EVIDENCE_ROWS = 2;

  /*
   * 只读展示：不参与 accept/decline、不显示分数或百分比、不把推断写成事实。
   * 无数据（null / 旧会话 / 开关关闭）时返回空串，不留空卡片。
   */
  function decisionSupportHtml(ds) {
    const view = FL.decisionSupportView(ds);
    if (!view) return '';
    if (!view.inferences.length && !view.tradeoffs.length) return '';
    const inferences = view.inferences.map(item => {
      const level = DS_LEVEL[item.confidenceLabel] || 'low';
      const quotes = item.evidence.slice(0, DS_MAX_EVIDENCE_ROWS).map(entry => `<p class="ds-quote">「${esc(entry.quote)}」${entry.round ? `<span class="ds-round">第 ${esc(entry.round)} 轮</span>` : ''}</p>`).join('');
      const needsReview = item.sensitive === true || item.decisionUseLabel === 'human_review_only';
      const warn = needsReview ? `<p class="ds-warn">${ICON('shield', 13)}<span>这条涉及敏感判断，需你本人确认，不作为决策依据</span></p>` : '';
      return `<li class="ds-item">
          <div class="ds-item-head"><strong class="ds-label">${esc(item.label)}</strong><span class="ds-confidence ${level}">置信度 ${esc(item.confidenceLabel)}</span></div>
          <p class="ds-hypothesis">${esc(item.hypothesis)}</p>
          ${quotes ? `<blockquote class="ds-evidence">${quotes}</blockquote>` : ''}
          ${warn}
        </li>`;
    }).join('');
    const tradeoffs = view.tradeoffs.map(item => {
      const level = DS_LEVEL[item.severityLabel] || 'low';
      return `<li class="ds-tradeoff">
          <div class="ds-tradeoff-head"><span class="ds-type">${esc(item.typeLabel)}</span><span class="ds-severity ${level}">程度 ${esc(item.severityLabel)}</span></div>
          <p class="ds-summary">${esc(item.summary)}</p>
        </li>`;
    }).join('');
    return `<section class="ds-panel" aria-label="AI 的额外观察">
        <header class="ds-head"><strong class="ds-title">AI 的额外观察</strong><span class="ds-sub">仅供参考，不是结论</span></header>
        <p class="ds-disclaimer">${esc(view.disclaimer)}</p>
        ${inferences ? `<ul class="ds-list">${inferences}</ul>` : ''}
        ${tradeoffs ? `<ul class="ds-list ds-tradeoffs">${tradeoffs}</ul>` : ''}
        <p class="ds-foot">AI 不做取舍，见不见由你决定</p>
      </section>`;
  }

  function decisionBlock(detail) {
    const match = detail.match || {};
    const my = (detail.me && detail.me.decision) || match.myDecision || 'pending';
    const peer = detail.peerDecision || (RS.data.decision && RS.data.decision.peerDecision) || null;
    const date = detail.date;
    const summary = FL.decisionSummary({ matchStatus: match.status, myDecision: my, peerDecision: peer });
    /* 双方状态：本人未表态前不展示对方的具体选择（契约 §9.7） */
    const statusRow = `<div class="decision-row" role="group" aria-label="双方的见面意愿">
      <span class="${my === 'accept' ? 'on' : ''}">${esc(summary.mine)}</span>
      <span class="${summary.peerVisible ? 'on' : ''}">${esc(summary.peer)}</span>
    </div>`;
    if (match.status === 'awaiting_decision' || match.status === 'dialogue_running' || match.status === 'pending_dialogue') {
      if (my === 'accept') {
        return `${statusRow}<div class="saved-decision"><strong>你已选择愿意见面</strong>等待对方回应</div>
          <button class="btn btn-outline" data-go="waiting">查看见面进展</button>`;
      }
      if (match.status !== 'awaiting_decision') {
        return `${statusRow}<div class="notice warn">分身对话还在进行中，完成后才能表态。</div>
          <button class="btn btn-outline" data-go="matching">刷新状态</button>`;
      }
      return `${statusRow}<div class="action-pair">
        <button class="btn btn-outline" id="dec-decline">暂时不见</button>
        <button class="btn btn-primary" id="dec-accept">${ICON('heart', 17)}<span>愿意见面</span></button>
      </div>
      <p class="tiny muted" style="text-align:center">对方只有在你表态后才会看到你的选择</p>`;
    }
    if (match.status === 'mutual_yes') {
      if (date && date.proposals && date.proposals.length) {
        const mine = date.proposerId === (detail.me && detail.me.userId);
        return `${statusRow}<div class="saved-decision"><strong>你们都愿意见面</strong>${date.selectedProposalId ? '方案已选定' : (mine ? '等待对方选择方案' : '对方已提供方案，去选择')}</div>
          <button class="btn btn-primary" data-go="${date.selectedProposalId ? 'date-confirmed' : (mine ? 'date-sent' : 'date-pick')}">${date.selectedProposalId ? '查看约会' : (mine ? '查看我的方案' : '选择见面方案')}</button>`;
      }
      return `${statusRow}<div class="saved-decision"><strong>你们都愿意见面</strong>接下来提供 3–5 个时间和地点</div>
        <button class="btn btn-primary" data-go="date-edit">安排约会</button>`;
    }
    return `${statusRow}<div class="notice warn">${esc(MATCH_TEXT[match.status] || '本次匹配已结束')}</div>
      <button class="btn btn-outline" data-go="records">查看匹配记录</button>`;
  }

  function recommendationHtml() {
    const blocked = matchDetailStatusBlock('recommendation');
    if (blocked) return blocked;
    const detail = RS.data.matchDetail || {};
    if (RS.status.matchDetail !== 'ready') return loadingBlock('正在读取这次匹配…');
    const peer = detail.peer || {};
    const match = detail.match || {};
    const photo = firstPhoto(peer);
    const ownerThread = detail.ownerThread || null;
    const ownerThreadCard = ownerThread
      ? `<aside class="attention">
          <div class="attention-title">${ICON('message', 15)}<strong>你的分身想问你</strong></div>
          <p>${esc((ownerThread.lastMessage && ownerThread.lastMessage.content) || '分身替你聊天时遇到了没有资料的问题，想跟你确认。')}</p>
          <button class="text-link" data-open-thread="${esc(ownerThread.id)}" data-thread-kind="match">${ownerThread.status === 'open' ? '去回复分身' : '查看记录'}</button>
        </aside>`
      : '';
    return `<div class="stack">
      <article class="recommend-card recommend-refined">
        ${photo ? `<img class="recommend-photo" src="${esc(photo)}" alt="${esc(peer.displayName || '对方')}的照片">` : `<div class="recommend-photo peer-photo-empty">${ICON('person', 42)}</div>`}
        <div class="recommend-identity">
          <div class="person-line"><h1 class="person-name">${esc(peer.displayName || '对方')}</h1><span class="person-age">${esc(peer.ageBand || '')}</span></div>
          <p class="person-meta">${esc([peer.city, peer.occupation].filter(Boolean).join(' · ') || '城市未公开')}</p>
        </div>
        <div class="recommend-body">
          ${match.score ? `<p class="tiny muted">匹配度 ${Math.round(Number(match.score) * 100)}%</p>` : ''}
          ${reasonsList(match.reasons)}
          ${ownerThreadCard}
          ${decisionSupportHtml(detail.dialogue && detail.dialogue.decisionSupport)}
          ${detail.dialogue && detail.dialogue.summary && !(detail.dialogue.agentConsent && detail.dialogue.agentConsent.mutual === false) ? `<aside class="attention"><div class="attention-title">${ICON('message', 15)}<strong>分身对话的结论</strong></div>${dialogueVerdictHtml(detail.dialogue)}<p>${esc(detail.dialogue.summary)}</p></aside>` : ''}
          ${decisionBlock(detail)}
        </div>
      </article>
      <div class="row" style="gap:10px">
        <button class="btn btn-soft btn-sm" data-go="dialogue">完整分身对话</button>
        <button class="btn btn-soft btn-sm" data-go="safety">举报 / 拉黑</button>
      </div>
    </div>`;
  }

  window.ScreenHooks.recommendation = () => {
    bindRetries(() => 'matchDetail');
    ensureMatchDetail().catch(() => {});
    document.getElementById('dec-accept')?.addEventListener('click', () => decide('accept'));
    document.getElementById('dec-decline')?.addEventListener('click', () => decide('decline'));
  };

  window.ScreenHooks['match-detail'] = window.ScreenHooks.recommendation;

  async function decide(decision) {
    if (!RS.matchId) return toast('没有可操作的匹配');
    const buttons = document.querySelectorAll('#dec-accept,#dec-decline');
    buttons.forEach(b => { b.disabled = true; });
    try {
      const result = await API.decide(RS.matchId, decision);
      toast(decision === 'accept' ? '已表达见面意愿' : '已选择暂时不见');
      RS.data.decision = result;
      RS.status.matchDetail = 'idle';
      invalidateHome();
      invalidateDates();
      if (result && (result.mutual || result.status === 'mutual_yes')) openScreen('female-ready');
      else if (decision === 'accept') openScreen('waiting');
      else openScreen('records');
    } catch (err) {
      toastError(errText(err), err);
      if (err.code === 'DECISION_CLOSED' || err.code === 'CONFLICT' || err.code === 'STATE_INVALID') {
        RS.status.matchDetail = 'idle';
        ensureMatchDetail(true);
      }
    } finally {
      buttons.forEach(b => { b.disabled = false; });
    }
  }

  /* ---------- 分身对话 ---------- */

  function dialogueHtml() {
    const blocked = matchDetailStatusBlock('dialogue');
    if (blocked) return blocked;
    if (RS.status.matchDetail !== 'ready') return loadingBlock('正在读取分身对话…');
    const detail = RS.data.matchDetail || {};
    const peer = detail.peer || {};
    const match = detail.match || {};
    const dialogue = detail.dialogue || {};
    const messages = (Array.isArray(dialogue.messages) ? dialogue.messages : [])
      .filter(m => String(m.speaker || '').toLowerCase() !== 'moderator');
    const consent = dialogue.agentConsent && typeof dialogue.agentConsent === 'object' ? dialogue.agentConsent : null;
    const thinking = Array.isArray(dialogue.thinking) ? dialogue.thinking.filter(item => item && item.text) : [];
    const summaryVisible = Boolean(dialogue.summary) && !(consent && consent.mutual === false);
    /* speaker 是 a_agent/b_agent/moderator：两侧都按用户名署名（后端 me.side + me.displayName
       给出本方是哪一边），红娘固定叫「红娘」，不再出现 A/B 代号。 */
    const myId = (detail.me && detail.me.userId) || (RS.data.me && RS.data.me.id) || null;
    const aId = match.userA || match.user_a || null;
    const bId = match.userB || match.user_b || null;
    let mySide = (detail.me && detail.me.side) || match.mySide || null;
    if (!mySide && myId && aId) mySide = myId === aId ? 'a' : (myId === bId ? 'b' : null);
    const meName = (detail.me && detail.me.displayName)
      || (RS.data.me && RS.data.me.displayName) || '我';
    const peerName = peer.displayName || '对方';
    const speakerLabel = speaker => {
      const raw = String(speaker || '').toLowerCase();
      if (raw === 'moderator') return '红娘';
      const side = raw.charAt(0);
      if (side !== 'a' && side !== 'b') return '红娘';
      if (mySide === 'a' || mySide === 'b') return side === mySide ? meName : peerName;
      return side === 'a' ? '一方' : '另一方';
    };
    const body = messages.length
      ? messages.map(m => {
        const side = String(m.speaker || '').charAt(0).toLowerCase();
        const mine = (mySide === 'a' || mySide === 'b') && side === mySide;
        return `<div class="chat-message${mine ? ' right' : ''}${String(m.speaker || '').toLowerCase() === 'moderator' ? ' moderator' : ''}">
          <p class="speaker">${speakerLabel(m.speaker)}</p>
          <div class="chat-bubble"><p>${esc(m.content || '')}</p></div>
        </div>`;
      }).join('')
      : `<div class="notice warn">分身对话还没生成${dialogue.status ? `（状态：${esc(dialogue.status)}）` : ''}，稍后再来。</div>`;
    return `<div class="dialogue-screen">
      <div class="dialogue-intro"><h1>先听听彼此的期待</h1><p class="tiny muted">${esc(peer.displayName || '对方')} · 共 ${dialogue.rounds || 0} 轮</p></div>
      <div class="dialogue-controls"><div class="dialogue-state"><i></i><span>${esc(dialogue.status === 'done' ? '对话结束' : (dialogue.status || '准备中'))}</span></div></div>
      <p class="tiny muted">两个分身先替你聊一轮。你的想法只有你自己看得到，对方看不到；只有双方分身都愿意见面时，红娘才会给出结论。</p>
      <div class="dialogue-chat" role="log" aria-label="分身对话">${body}${decisionSupportHtml(dialogue.decisionSupport)}</div>
      ${thinking.length ? `<details class="agent-thinking">
        <summary>你的分身在判断什么</summary>
        <ul>${thinking.map(item => `<li>${item.round ? `<span class="tiny muted">第 ${esc(item.round)} 轮</span> ` : ''}${esc(item.text)}</li>`).join('')}</ul>
        <p class="tiny muted">这是你的分身写给你的判断依据，对方看不到。</p>
      </details>` : ''}
      ${consent && consent.mutual ? `<div class="notice ok">双方分身都表示愿意见面，红娘已给出结论；最终是否见面仍由你们本人决定。</div>` : ''}
      ${consent && consent.mutual === false ? `<div class="notice warn">${consent.mine === false ? '你的分身这次还有顾虑，暂时没有同意见面。' : '对方的分身这次还有顾虑，暂时没有同意见面。'}红娘不做总结，也不替任何人表态。</div>` : ''}
      ${summaryVisible ? `<aside class="attention"><strong>结论</strong>${dialogueVerdictHtml(dialogue)}<p>${esc(dialogue.summary)}</p></aside>` : ''}
      <div class="dialogue-footer"><button class="btn btn-primary" data-go="recommendation">认识真实的对方</button></div>
      <button class="btn btn-ghost" data-go="safety" style="margin-top:10px">举报 / 拉黑</button>
    </div>`;
  }

  window.ScreenHooks.dialogue = () => {
    bindRetries(() => 'matchDetail');
    ensureMatchDetail().catch(() => {});
  };

  /* ---------- 我的分身（近期记忆 / 知识库 / 指令） ---------- */

  const KNOWLEDGE_STATUS_TEXT = { parsed: '已解析', received: '已接收', pending_parse: '待解析' };
  const KNOWLEDGE_KIND_TEXT = { text: '文本', image: '图片', document: '文档' };

  function agentProfileHtml() {
    if (window.DEMO_MODE) {
      return `<div class="stack">${D.head('我的分身')}
        <div class="card stack-sm"><p class="small muted">演示模式：登录后可以查看和修改你分身的近期记忆、知识库与指令。</p></div>
      </div>`;
    }
    if (KB.guestMode) {
      return `<div class="stack">${D.head('我的分身')}
        <div class="notice">登录后可以使用「我的分身」。</div>
      </div>`;
    }
    const status = RS.status.agentProfile;
    if (status === 'offline') return offlineBlock('agentProfile');
    if (status === 'error') return errorBlock(RS.error.agentProfile, 'agentProfile');
    if (status !== 'ready') return `<div class="stack">${D.head('我的分身')}${loadingBlock('正在读取分身的记忆…')}</div>`;

    const data = RS.data.agentProfile || {};
    const memories = Array.isArray(data.memories) ? data.memories : [];
    const knowledge = Array.isArray(data.knowledge) ? data.knowledge : [];
    const editId = RS.data.agentEditMemoryId || null;

    const memoryRows = memories.length ? memories.map(item => {
      if (item.id === editId) {
        return `<div class="card stack-sm">
          <textarea class="field" id="ap-mem-edit" maxlength="500" rows="3">${esc(item.text)}</textarea>
          <div class="row" style="gap:8px">
            <button class="btn btn-primary btn-sm" data-ap-save-memory="${esc(item.id)}">保存</button>
            <button class="btn btn-ghost btn-sm" data-ap-cancel-edit>取消</button>
          </div>
        </div>`;
      }
      return `<div class="card stack-sm">
        <p class="small" style="margin:0">${esc(item.text)}</p>
        <div class="row between">
          <span class="tiny muted">${esc(String(item.createdAt || '').slice(0, 10))}</span>
          <span class="row" style="gap:8px">
            <button class="text-link" data-ap-edit-memory="${esc(item.id)}">修改</button>
            <button class="text-link" data-ap-delete-memory="${esc(item.id)}">删除</button>
          </span>
        </div>
      </div>`;
    }).join('') : '<p class="small muted">还没有近期记忆。可以把「不喜欢烟味」这类事写下来，分身聊天时会参考。</p>';

    const knowledgeRows = knowledge.length ? knowledge.map(item => `<div class="card stack-sm">
      <div class="row between"><strong class="small">${esc(item.name)}</strong><span class="tag">${esc(KNOWLEDGE_KIND_TEXT[item.kind] || item.kind)} · ${esc(KNOWLEDGE_STATUS_TEXT[item.status] || item.status)}</span></div>
      ${item.excerpt ? `<p class="tiny muted" style="margin:0">${esc(item.excerpt)}</p>` : ''}
      ${item.status === 'pending_parse' ? '<p class="tiny muted" style="margin:0">文件已接收，解析能力稍后开放；暂时不会用于对话。</p>' : ''}
      ${item.status === 'received' ? '<p class="tiny muted" style="margin:0">图片已接收，内容解析稍后开放。</p>' : ''}
      <button class="text-link" data-ap-delete-knowledge="${esc(item.id)}">删除</button>
    </div>`).join('') : '<p class="small muted">还没有知识库内容。可以上传 txt / md 文本，jpg / png 图片，或 docx / pdf 文档。</p>';

    return `<div class="stack">
      ${D.head('我的分身', '记忆 · 知识库 · 指令')}
      <p class="tiny muted">分身只把你的记忆和指令用于理解你本人；对方看不到你的记忆、指令和思考。</p>

      <button class="menu-row" data-go="agent-threads" style="width:100%"><span>对话记录 · 我和分身聊过的</span>${ICON('chevron-right', 16)}</button>

      <div class="section-title">近期记忆</div>
      ${memoryRows}
      <div class="row" style="gap:8px;align-items:flex-start">
        <input class="input" id="ap-mem-input" maxlength="500" placeholder="例如：不喜欢烟味、周末想休息">
        <button class="btn btn-soft btn-sm" id="ap-mem-add">添加</button>
      </div>
      <p class="tiny muted">更早的记忆会被压缩归档，不再展示，也不需要你手动清理。</p>

      <div class="section-title">知识库</div>
      ${knowledgeRows}
      <input type="file" id="ap-kb-file" hidden accept=".txt,.md,.jpg,.jpeg,.png,.pdf,.docx">
      <button class="btn btn-soft btn-sm" id="ap-kb-upload">＋ 上传知识</button>

      <div class="section-title">指令</div>
      <textarea class="field" id="ap-instruction" maxlength="2000" rows="5" placeholder="例如：回答简短一点；遇到拿不准的直接说不确定，不要替我保证。">${esc(data.instruction || '')}</textarea>
      <button class="btn btn-primary" id="ap-instruction-save">保存指令</button>
    </div>`;
  }

  window.ScreenHooks['agent-profile'] = () => {
    bindRetries(() => 'agentProfile');
    ensure('agentProfile', FETCHERS.agentProfile);

    const reload = () => {
      RS.status.agentProfile = 'idle';
      ensure('agentProfile', FETCHERS.agentProfile);
    };

    document.getElementById('ap-mem-add')?.addEventListener('click', async () => {
      const input = document.getElementById('ap-mem-input');
      const text = (input && input.value || '').trim();
      if (!text) return toast('先写一句想记住的事');
      try {
        await API.addAgentMemory(text);
        reload();
        toast('已记住');
      } catch (err) { toastError(errText(err), err); }
    });

    document.querySelectorAll('[data-ap-edit-memory]').forEach(btn => {
      btn.addEventListener('click', () => {
        RS.data.agentEditMemoryId = btn.dataset.apEditMemory;
        render();
      });
    });
    document.querySelectorAll('[data-ap-cancel-edit]').forEach(btn => {
      btn.addEventListener('click', () => {
        RS.data.agentEditMemoryId = null;
        render();
      });
    });
    document.querySelectorAll('[data-ap-save-memory]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const field = document.getElementById('ap-mem-edit');
        const text = (field && field.value || '').trim();
        if (!text) return toast('记忆不能为空');
        try {
          await API.updateAgentMemory(btn.dataset.apSaveMemory, text);
          RS.data.agentEditMemoryId = null;
          reload();
        } catch (err) { toastError(errText(err), err); }
      });
    });
    document.querySelectorAll('[data-ap-delete-memory]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await API.deleteAgentMemory(btn.dataset.apDeleteMemory);
          reload();
          toast('已删除');
        } catch (err) { toastError(errText(err), err); }
      });
    });
    document.querySelectorAll('[data-ap-delete-knowledge]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await API.deleteAgentKnowledge(btn.dataset.apDeleteKnowledge);
          reload();
          toast('已删除');
        } catch (err) { toastError(errText(err), err); }
      });
    });

    document.getElementById('ap-instruction-save')?.addEventListener('click', async () => {
      const field = document.getElementById('ap-instruction');
      try {
        await API.putAgentInstruction((field && field.value) || '');
        reload();
        toast('指令已保存');
      } catch (err) { toastError(errText(err), err); }
    });

    document.getElementById('ap-kb-upload')?.addEventListener('click', () => {
      const input = document.getElementById('ap-kb-file');
      if (input) input.click();
    });
    document.getElementById('ap-kb-file')?.addEventListener('change', async event => {
      const file = event.target && event.target.files && event.target.files[0];
      if (!file) return;
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      const isText = ext === 'txt' || ext === 'md';
      const isImage = ext === 'jpg' || ext === 'jpeg' || ext === 'png';
      const kind = isText ? 'text' : isImage ? 'image' : 'document';
      try {
        const excerpt = isText ? String(await file.text()).slice(0, 1200) : null;
        await API.addAgentKnowledge({ name: file.name, kind, excerpt, sizeBytes: file.size });
        reload();
        toast(isText ? '已加入知识库' : '文件已接收');
      } catch (err) { toastError(errText(err), err); }
      event.target.value = '';
    });
  };

  /* ---------- 对话记录（用户 ↔ 本人分身） ---------- */

  function threadRoleLabel(role) { return role === 'owner' ? '我' : '我的分身'; }
  function threadKindLabel(kind) { return kind === 'onboarding' ? '资料收集' : '配对提问'; }

  /* 列表管理态：批量删除开关 + 勾选集合（只在本次页面停留期间保留） */
  const threadUI = { manage: false, selected: new Set() };

  function agentThreadsHtml() {
    if (window.DEMO_MODE) {
      return `<div class="stack">${D.head('对话记录')}
        <div class="card stack-sm"><p class="small muted">演示模式：登录后可以查看你和分身的每次对话。</p></div>
      </div>`;
    }
    if (KB.guestMode) {
      return `<div class="stack">${D.head('对话记录')}<div class="notice">登录后可以查看你和分身的对话。</div></div>`;
    }
    const status = RS.status.agentThreads;
    if (status === 'offline') return offlineBlock('agent-threads');
    if (status === 'error') return errorBlock(RS.error.agentThreads, 'agentThreads');
    if (status !== 'ready') return `<div class="stack">${D.head('对话记录')}${loadingBlock('正在读取对话记录…')}</div>`;

    const allItems = (RS.data.agentThreads && RS.data.agentThreads.items) || [];
    // 只点开、没回复过的不算记录：pendingReply 的配对提问只在匹配详情卡片露出。
    const items = allItems.filter(item => !item.pendingReply);
    if (!items.length) {
      return emptyBlock({
        icon: 'message',
        title: allItems.length ? '还没有回复过的对话' : '还没有对话记录',
        text: allItems.length
          ? '分身问你的问题会先出现在配对详情里，你回复之后才回到这里。'
          : '资料收集时会留档；配对中分身遇到没有资料的问题，也会在这里问你。',
        actions: '<button class="btn btn-outline" data-go="agent-profile">返回我的分身</button>'
      });
    }
    const deletableIds = items.filter(item => item.kind === 'match').map(item => item.id);
    const managing = threadUI.manage && deletableIds.length > 0;
    const allSelected = deletableIds.length > 0 && deletableIds.every(id => threadUI.selected.has(id));
    const rows = items.map(item => {
      const canDelete = item.kind === 'match';
      const selected = threadUI.selected.has(item.id);
      const last = item.lastMessage;
      return `<div class="thread-row">
        ${managing && canDelete ? `<label class="thread-check"><input type="checkbox" data-thread-select="${esc(item.id)}"${selected ? ' checked' : ''} aria-label="选择这条对话记录"></label>` : ''}
        <button type="button" class="record-card" data-open-thread="${esc(item.id)}" data-thread-kind="${esc(item.kind || 'match')}">
          <div class="record-main">
            <div class="record-identity">
              <div class="record-name-line"><strong class="record-name">${esc(item.title || '对话')}</strong></div>
              <time class="record-time">${esc(fmtWhen(item.updatedAt))}</time>
            </div>
            <span class="record-trailing">${ICON('chevron-right', 16)}</span>
          </div>
          <div class="record-summary">
            <span class="record-intent">${esc(threadKindLabel(item.kind))}</span>
            <span class="record-state">${item.status === 'open' ? '可以回复' : '已结束'}</span>
          </div>
          ${last ? `<p class="tiny muted" style="margin:0">${esc(threadRoleLabel(last.role))}：${esc(String(last.content || '').slice(0, 60))}</p>` : ''}
        </button>
        ${!managing && canDelete ? `<button type="button" class="thread-del" data-delete-thread="${esc(item.id)}" aria-label="删除这条对话记录">删除</button>` : ''}
      </div>`;
    }).join('');
    const manageBar = managing
      ? `<div class="thread-manage-bar">
          <button type="button" class="text-link" id="thread-select-all">${allSelected ? '取消全选' : '全选'}</button>
          <button type="button" class="btn btn-danger" id="thread-delete-selected"${threadUI.selected.size ? '' : ' disabled'}>删除所选（${threadUI.selected.size}）</button>
        </div>`
      : '';
    return `<div class="stack">
      ${D.head('对话记录', '资料收集 · 配对提问')}
      <div class="row between">
        <p class="tiny muted" style="margin:0">这里只留你和自己分身的对话，对方看不到。</p>
        ${deletableIds.length ? `<button type="button" class="text-link" id="thread-manage-toggle">${managing ? '完成' : '批量删除'}</button>` : ''}
      </div>
      <div class="stack-sm" aria-label="对话记录">${rows}</div>
      ${manageBar}
    </div>`;
  }

  function agentThreadHtml() {
    if (window.DEMO_MODE) {
      return `<div class="stack">${D.head('和分身的对话')}
        <div class="card stack-sm"><p class="small muted">演示模式：登录后可以查看和回复分身。</p></div>
      </div>`;
    }
    if (KB.guestMode) {
      return `<div class="stack">${D.head('和分身的对话')}<div class="notice">登录后可以查看和回复分身。</div></div>`;
    }
    const status = RS.status.agentThread;
    if (status === 'offline') return offlineBlock('agent-thread');
    if (status === 'error') return errorBlock(RS.error.agentThread, 'agentThread');
    if (status !== 'ready') return `<div class="stack">${D.head('和分身的对话')}${loadingBlock('正在读取对话…')}</div>`;

    const data = RS.data.agentThread || {};
    const thread = data.thread || {};
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const isOnboarding = thread.kind === 'onboarding';
    const canReply = !isOnboarding && thread.status === 'open';
    const body = messages.length
      ? messages.map(item => {
        const mine = item.role === 'owner';
        return `<div class="chat-message${mine ? ' right' : ''}">
          <p class="speaker">${esc(threadRoleLabel(item.role))}</p>
          <div class="chat-bubble"><p>${esc(item.content || '')}</p></div>
        </div>`;
      }).join('')
      : '<div class="notice">还没有消息。</div>';
    return `<div class="dialogue-screen">
      <div class="dialogue-intro"><h1>${esc(thread.title || '和分身的对话')}</h1><p class="tiny muted">${isOnboarding ? '资料收集时的对话，只读' : (canReply ? '你的回答会自动记进分身记忆，下次配对能参考' : '这个话题已结束')}</p></div>
      <div class="dialogue-chat" role="log" aria-label="和分身的对话">${body}</div>
      ${isOnboarding ? '<div class="notice">资料收集的对话只读；想补充资料，可以在「我的资料」里修改。</div>' : ''}
      ${canReply ? `<div class="stack-sm">
        <textarea class="field" id="at-input" maxlength="500" rows="3" placeholder="告诉分身真实情况，比如老家在哪、过去经历过什么"></textarea>
        <button class="btn btn-primary" id="at-send">回复分身</button>
        <button class="btn btn-ghost" id="at-close">这个话题聊完了</button>
      </div>` : ''}
      <button class="btn btn-ghost" data-go="agent-threads">返回对话记录</button>
    </div>`;
  }

  window.ScreenHooks['agent-threads'] = () => {
    bindRetries(() => 'agentThreads');
    bindOpeners();
    ensure('agentThreads', FETCHERS.agentThreads);

    const rerender = () => openScreen('agent-threads');
    const refresh = () => {
      threadUI.selected.clear();
      RS.status.agentThreads = 'idle';
      rerender();
    };
    const selectedBoxes = () => [...document.querySelectorAll('[data-thread-select]')];
    const syncBar = () => {
      const barBtn = document.getElementById('thread-delete-selected');
      if (!barBtn) return;
      barBtn.disabled = threadUI.selected.size === 0;
      barBtn.textContent = `删除所选（${threadUI.selected.size}）`;
      const allBtn = document.getElementById('thread-select-all');
      const boxes = selectedBoxes();
      if (allBtn) allBtn.textContent = boxes.length && boxes.every(box => box.checked) ? '取消全选' : '全选';
    };

    document.getElementById('thread-manage-toggle')?.addEventListener('click', () => {
      threadUI.manage = !threadUI.manage;
      threadUI.selected.clear();
      rerender();
    });

    document.getElementById('thread-select-all')?.addEventListener('click', () => {
      const boxes = selectedBoxes();
      const allOn = boxes.length > 0 && boxes.every(box => box.checked);
      boxes.forEach(box => { box.checked = !allOn; });
      threadUI.selected.clear();
      if (!allOn) boxes.forEach(box => threadUI.selected.add(box.dataset.threadSelect));
      syncBar();
    });

    selectedBoxes().forEach(box => {
      box.onchange = () => {
        if (box.checked) threadUI.selected.add(box.dataset.threadSelect);
        else threadUI.selected.delete(box.dataset.threadSelect);
        syncBar();
      };
    });

    document.querySelectorAll('[data-delete-thread]').forEach(btn => {
      btn.onclick = async event => {
        event.stopPropagation();
        if (!window.confirm('删除这条对话记录？删除后不可恢复。')) return;
        btn.disabled = true;
        try {
          await API.deleteAgentThread(btn.dataset.deleteThread);
          toast('已删除对话记录');
          refresh();
        } catch (err) {
          btn.disabled = false;
          toastError(errText(err), err);
        }
      };
    });

    document.getElementById('thread-delete-selected')?.addEventListener('click', async event => {
      const ids = [...threadUI.selected];
      if (!ids.length) return;
      if (!window.confirm(`删除选中的 ${ids.length} 条对话记录？删除后不可恢复。`)) return;
      const btn = event.currentTarget;
      btn.disabled = true;
      try {
        const result = await API.deleteAgentThreads(ids);
        const removed = result && Number.isFinite(result.removed) ? result.removed : ids.length;
        toast(`已删除 ${removed} 条对话记录`);
        threadUI.manage = false;
        refresh();
      } catch (err) {
        btn.disabled = false;
        toastError(errText(err), err);
      }
    });
  };

  window.ScreenHooks['agent-thread'] = () => {
    bindRetries(() => 'agentThread');
    ensure('agentThread', FETCHERS.agentThread);

    const reload = () => {
      RS.status.agentThread = 'idle';
      RS.status.agentThreads = 'idle';
      RS.status.agentProfile = 'idle';
      ensure('agentThread', FETCHERS.agentThread);
    };

    document.getElementById('at-send')?.addEventListener('click', async () => {
      const input = document.getElementById('at-input');
      const content = (input && input.value || '').trim();
      if (!content) return toast('先写一句想告诉分身的事');
      const btn = document.getElementById('at-send');
      if (btn) btn.disabled = true;
      try {
        const result = await API.replyAgentThread(RS.threadId, content);
        if (input) input.value = '';
        toast(result && result.memory ? '已记进分身记忆' : '已回复分身');
        reload();
      } catch (err) {
        toastError(errText(err), err);
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    document.getElementById('at-close')?.addEventListener('click', async () => {
      if (!window.confirm('结束后这个话题不能再回复，确定吗？')) return;
      try {
        await API.closeAgentThread(RS.threadId);
        toast('已结束这个话题');
        reload();
      } catch (err) { toastError(errText(err), err); }
    });
  };

  /* ---------- 见面进展（waiting / female-ready / male-waiting） ---------- */
  let waitingPoll = false;

  function progressState() {
    const detail = RS.data.matchDetail || {};
    const match = detail.match || {};
    const date = detail.date;
    const myId = (detail.me && detail.me.userId) || (RS.data.me && RS.data.me.id) || null;
    const myDecision = (detail.me && detail.me.decision) || match.myDecision || 'pending';
    const isProposer = !!(date && date.proposerId && myId && date.proposerId === myId);
    return { detail, match, date, myId, myDecision, isProposer };
  }

  function progressHtml() {
    const status = RS.status.matchDetail;
    if (status === 'offline') return offlineBlock('waiting');
    if (status === 'error') return errorBlock(RS.error.matchDetail, 'matchDetail');
    if (status !== 'ready') return loadingBlock('正在读取见面进展…');
    const { detail, match, date, myDecision, isProposer } = progressState();
    const peer = detail.peer || {};
    if (match.status === 'awaiting_decision' || match.status === 'dialogue_running' || match.status === 'pending_dialogue') {
      return `<section class="wait-card">
        <div class="wait-portraits">${peerAvatar(peer, 72)}</div>
        <h1>${myDecision === 'accept' ? '已表达见面意向' : '等待你表态'}</h1>
        <p>${myDecision === 'accept' ? '等待对方回应' : '对方还在考虑'}</p>
        <div class="wait-note">状态每 5 秒自动刷新，有新进展会显示在这里。</div>
        <button class="btn btn-outline" data-retry="matchDetail">立即刷新</button>
        ${D.link('查看匹配结果', 'recommendation')}
      </section>`;
    }
    if (match.status === 'mutual_yes') {
      if (!date || !date.proposals || !date.proposals.length) {
        return `<section class="wait-card">
          <div class="status-symbol">${ICON('check', 34)}</div>
          <h1>你们都愿意见面</h1>
          <p>提供 3–5 个方便的时间和地点，由对方选择一个</p>
          <button class="btn btn-primary" data-go="date-edit">安排约会</button>
          ${D.link('查看匹配结果', 'recommendation')}
        </section>`;
      }
      const selected = date.selectedProposalId;
      const proposal = (date.proposals || []).find(p => p.id === selected) || null;
      if (selected) {
        const confirmed = date.status === 'confirmed';
        return `<section class="wait-card">
          <div class="status-symbol">${ICON('calendar', 34)}</div>
          <h1>${confirmed ? '约会已确认' : (isProposer ? '等待你确认方案' : '方案已选定')}</h1>
          <p>${proposal ? `${esc(fmtDate(proposal.startAt))} ${esc(fmtClock(proposal.startAt))} · ${esc(proposal.place && proposal.place.name || '地点待定')}` : '时间地点已选定'}</p>
          <button class="btn btn-primary" data-go="${confirmed ? 'date-confirmed' : (isProposer ? 'date-confirmed' : 'date-confirmed')}">查看约会详情</button>
          ${D.link('返回心动', 'home')}
        </section>`;
      }
      return `<section class="wait-card">
        <div class="wait-portraits">${peerAvatar(peer, 72)}</div>
        <h1>${isProposer ? '等待对方选择' : '对方已提供方案'}</h1>
        <p>${isProposer ? '你提供的方案正在等待对方选择' : '从对方的方案中选一个最合适的'}</p>
        <div class="wait-note">${(date.proposals || []).length} 个可选方案</div>
        <button class="btn btn-primary" data-go="${isProposer ? 'date-sent' : 'date-pick'}">${isProposer ? '查看我的方案' : '选择方案'}</button>
      </section>`;
    }
    return emptyBlock({
      icon: 'heart', title: MATCH_TEXT[match.status] || '本次匹配已结束',
      text: '可以回到心动继续等待下一次匹配。',
      actions: '<button class="btn btn-outline" data-go="home">返回心动</button>'
    });
  }

  window.ScreenHooks.waiting = () => mountProgress();
  window.ScreenHooks['female-ready'] = () => mountProgress();
  window.ScreenHooks['male-waiting'] = () => mountProgress();

  const PROGRESS_SCREENS = ['waiting', 'female-ready', 'male-waiting'];
  function mountProgress() {
    bindRetries(() => 'matchDetail');
    if (!waitingPoll) {
      waitingPoll = true;
      schedulePoll(async () => {
        waitingPoll = false;
        if (!PROGRESS_SCREENS.includes(state.active)) return;
        if (!RS.matchId) {
          const cur = await load('currentMatch', FETCHERS.currentMatch, { force: true, silent: true });
          RS.matchId = cur.ok && cur.data && cur.data.match ? cur.data.match.id : null;
        }
        if (!RS.matchId) return;
        const res = await load('matchDetail', FETCHERS.matchDetail, { force: true, silent: true });
        render();
        if (!res.ok) return;
        const match = (RS.data.matchDetail && RS.data.matchDetail.match) || {};
        if (match.status === 'mutual_yes' && state.active === 'waiting') openScreen('female-ready');
      }, 5000);
    }
    ensureMatchDetail().catch(err => console.error('[progress]', err));
  }

  /* ---------- 约会提案 ---------- */

  function optionCard(index) {
    const tomorrow = shDate(1);
    const nextWeek = shDate(3);
    return `<section class="option-card" data-option>
      <div class="option-top"><strong>方案 ${index}</strong>${index > 1 ? '<button type="button" class="text-link" data-remove-option>移除</button>' : ''}</div>
      <div class="stack-sm">
        <div class="field-grid">
          <label class="stack-sm"><span class="form-label">日期</span><input class="input" type="date" data-f="date" value="${index === 1 ? tomorrow : nextWeek}" min="${tomorrow}"></label>
          <label class="stack-sm"><span class="form-label">开始时间</span><input class="input" type="time" data-f="time" value="${index === 1 ? '14:00' : '15:00'}"></label>
        </div>
        <div class="field-grid">
          <label class="stack-sm"><span class="form-label">时长（分钟）</span><input class="input" type="number" min="30" max="240" step="15" data-f="duration" value="90"></label>
          <label class="stack-sm"><span class="form-label">地点名称</span><input class="input" maxlength="120" data-f="place" placeholder="如：静安嘉里中心 1F 咖啡区"></label>
        </div>
        <label class="stack-sm"><span class="form-label">地点区域</span><input class="input" maxlength="120" data-f="area" placeholder="如：静安区南京西路"></label>
        <label class="stack-sm"><span class="form-label">备注（选填）</span><textarea class="textarea" rows="2" maxlength="200" data-f="note" placeholder="靠窗、好找"></textarea></label>
      </div>
    </section>`;
  }

  function dateEditHtml() {
    const status = RS.status.matchDetail;
    if (status === 'offline') return offlineBlock('date-edit');
    if (status === 'error') return errorBlock(RS.error.matchDetail, 'matchDetail');
    if (status !== 'ready') return loadingBlock('正在读取约会信息…');
    const { detail, match } = progressState();
    if (match.status !== 'mutual_yes') {
      return emptyBlock({ icon: 'calendar', title: '还不能安排约会', text: '需要双方都表达见面意愿后才能提案。', actions: '<button class="btn btn-outline" data-go="home">返回心动</button>' });
    }
    const peer = detail.peer || {};
    return `<div class="stack">
      ${D.head('你什么时候方便见面？', '提供 3–5 个时间和地点，由对方选择一个。')}
      <div class="person-line">${peerAvatar(peer, 40)}<div><strong>${esc(peer.displayName || '对方')}</strong><p class="tiny muted">${esc([peer.ageBand, peer.city].filter(Boolean).join(' · '))}</p></div></div>
      <div class="stack-sm" data-option-list>${[1, 2, 3].map(optionCard).join('')}</div>
      <button class="btn btn-outline" type="button" data-add-option data-max-options="5">${ICON('plus', 18)} 添加可选方案</button>
      <button class="btn btn-primary" id="proposal-submit">提交可选方案</button>
      <p class="tiny muted" id="proposal-hint" role="status" aria-live="polite"></p>
    </div>`;
  }

  function readProposals() {
    const cards = [...document.querySelectorAll('[data-option]')];
    return cards.map(card => {
      const get = key => card.querySelector(`[data-f="${key}"]`)?.value?.trim() || '';
      const date = get('date');
      const time = get('time');
      const duration = Number(get('duration') || 90);
      return {
        startAt: date && time ? new Date(`${date}T${time}:00+08:00`).toISOString() : null,
        endAt: date && time ? new Date(new Date(`${date}T${time}:00+08:00`).getTime() + duration * 60000).toISOString() : null,
        timezone: 'Asia/Shanghai',
        placeName: get('place'),
        placeArea: get('area'),
        placeNote: get('note') || null,
        _duration: duration
      };
    });
  }

  window.ScreenHooks['date-edit'] = () => {
    bindRetries(() => 'matchDetail');
    ensureMatchDetail().catch(() => {});
    const submit = document.getElementById('proposal-submit');
    if (!submit) return;
    submit.onclick = async () => {
      const hint = document.getElementById('proposal-hint');
      const raw = readProposals();
      const list = raw.filter(p => p.startAt && p.placeName && p.placeArea);
      if (raw.length < 3 || raw.length > 5) { if (hint) hint.textContent = '需要 3–5 个方案'; return; }
      if (list.length !== raw.length) { if (hint) hint.textContent = '每个方案都要填日期、时间、地点名称和区域'; return; }
      /* 与服务端同一套规则：30–240 分钟、结束晚于开始、至少提前 2 小时 */
      const issue = FL.proposalIssue(list, Date.now());
      if (!issue.ok) { if (hint) hint.textContent = issue.message; return; }
      submit.disabled = true;
      if (hint) hint.textContent = '正在提交…';
      try {
        const proposals = list.map(({ _duration, ...rest }) => rest);
        const result = await API.proposeDate(RS.matchId, proposals);
        RS.data.dateDetail = result && result.date ? { date: result.date } : result;
        RS.dateId = (result && result.date && result.date.id) || (result && result.id) || RS.dateId;
        RS.status.matchDetail = 'idle';
        invalidateHome();
        invalidateDates();
        toast('方案已提交');
        openScreen('date-success');
      } catch (err) {
        if (hint) hint.textContent = errText(err);
        toastError(errText(err), err);
      } finally {
        submit.disabled = false;
      }
    };
  };

  /* ---------- 约会列表 ---------- */

  function dateCardDate(date) {
    const peer = date.peer || {};
    const proposal = (date.proposals || []).find(p => p.id === date.selectedProposalId) || (date.proposals || [])[0] || null;
    const when = proposal ? `${fmtDate(proposal.startAt)} ${fmtClock(proposal.startAt)}` : fmtWhen(date.createdAt);
    return `<section class="card date-card stack" data-open-date="${esc(date.id)}" role="button" tabindex="0">
      <div><div class="between"><strong class="appointment-date">${esc(when)}</strong>${statusTag(DATE_TEXT[date.status] || date.status)}</div></div>
      <div class="person-line">${peerAvatar(peer, 40)}<div><strong>${esc(peer.displayName || '对方')}</strong><p class="tiny muted">${esc([peer.ageBand, peer.city].filter(Boolean).join(' · ') || '资料对方已隐藏')}</p></div></div>
      ${proposal && proposal.place ? `<div class="place row">${ICON('location', 20)}<p class="small muted">${esc(proposal.place.name || '')}${proposal.place.area ? ' · ' + esc(proposal.place.area) : ''}</p></div>` : ''}
      ${date.status === 'completed' ? '<p class="tiny muted">点击填写见面反馈</p>' : ''}
    </section>`;
  }

  function datesListHtml(scope) {
    const key = scope === 'completed' ? 'datesCompleted' : scope === 'cancelled' ? 'datesCancelled' : 'datesUpcoming';
    const status = RS.status[key];
    if (status === 'offline') return offlineBlock('dates');
    if (status === 'error') return errorBlock(RS.error[key], key);
    const tabs = `<nav class="list-tabs" aria-label="约会分类">
      <button class="list-tab ${key === 'datesUpcoming' ? 'active' : ''}" data-go="dates">待赴约</button>
      <button class="list-tab ${key === 'datesCompleted' ? 'active' : ''}" data-go="dates-done">已完成</button>
      <button class="list-tab ${key === 'datesCancelled' ? 'active' : ''}" data-go="dates-cancelled">已取消</button>
    </nav>`;
    if (status !== 'ready') return `<div class="stack">${D.head('我的约会')}${tabs}${loadingBlock('正在读取你的约会…')}</div>`;
    const items = (RS.data[key] && RS.data[key].items) || [];
    if (!items.length) {
      const emptyText = key === 'datesUpcoming' ? '还没有确定的约会<br>双方确认时间和地点后，约会就会出现在这里，快来约吧。'
        : key === 'datesCompleted' ? '还没有已完成的约会，快去赴约吧。' : '还没有已取消的约会。';
      return `<div class="stack dates-empty-page">${D.head('我的约会')}${tabs}
        <section class="dates-empty-state"><div class="dates-empty-art" aria-hidden="true"><div class="dates-empty-orbit"></div><div class="dates-empty-calendar">${ICON('calendar', 42)}</div><span class="dates-empty-heart">${ICON('heart', 16)}</span></div>
        <h2>${key === 'datesUpcoming' ? '还没有确定的约会' : '这里是空的'}</h2><p>${emptyText}</p>
        <div class="dates-empty-action"><button class="btn btn-outline" data-go="home">去心动看看</button></div></section>
      </div>`;
    }
    return `<div class="stack">${D.head('我的约会')}${tabs}
      <div class="stack-sm">${items.map(dateCardDate).join('')}</div>
      <button class="btn btn-ghost" data-retry="${key}">刷新</button>
    </div>`;
  }

  function mountDates(scope) {
    const key = scope === 'completed' ? 'datesCompleted' : scope === 'cancelled' ? 'datesCancelled' : 'datesUpcoming';
    bindRetries(() => key);
    bindOpeners();
    ensure(key, FETCHERS[key]);
  }

  window.ScreenHooks.dates = () => mountDates('upcoming');
  window.ScreenHooks['dates-empty'] = () => mountDates('upcoming');
  window.ScreenHooks['dates-done'] = () => mountDates('completed');
  window.ScreenHooks['dates-cancelled'] = () => mountDates('cancelled');

  /* ---------- 约会详情 ---------- */

  function dateDetail() {
    const payload = RS.data.dateDetail || {};
    return payload.date ? payload : { date: payload, me: payload.me || null };
  }

  async function ensureDateDetail(force) {
    if (!force) {
      const st = RS.status.dateDetail;
      const detail = RS.data.dateDetail;
      const same = !RS.dateId || !detail || (detail.date && detail.date.id === RS.dateId);
      if (st === 'ready' && same) return { ok: true, cached: true };
      if (st && st !== 'idle' && same) return { ok: false, cached: true, error: RS.error.dateDetail };
    }
    if (!RS.dateId) {
      /* 从匹配详情点进来时，约会 ID 只存在于 matchDetail.date 里；
         不取出来会因为「本周待赴约」不含 proposed 方案而卡在加载态。 */
      const fromMatch = RS.data.matchDetail && RS.data.matchDetail.date;
      if (fromMatch && fromMatch.id) RS.dateId = fromMatch.id;
    }
    if (!RS.dateId) {
      const key = RS.status.datesUpcoming === 'ready' ? 'datesUpcoming' : null;
      let items = [];
      if (key) items = (RS.data[key] && RS.data[key].items) || [];
      if (!items.length) {
        const res = await load('datesUpcoming', FETCHERS.datesUpcoming, { silent: true });
        if (res.ok) items = (res.data && res.data.items) || [];
      }
      const active = items.find(d => d.status === 'confirmed') || items.find(d => d.status === 'selected') || items.find(d => d.status === 'proposed') || items[0];
      RS.dateId = active ? active.id : null;
    }
    if (!RS.dateId) {
      /* 没有约会可看时落到空态，不要一直停在「正在读取…」 */
      RS.status.dateDetail = 'error';
      RS.error.dateDetail = { code: 'NOT_FOUND', message: '没有可查看的约会' };
      setTimeout(() => render(), 0);
      return { ok: false, error: RS.error.dateDetail };
    }
    return load('dateDetail', FETCHERS.dateDetail, { force });
  }

  function dateScreenHtml(mode) {
    if (mode === 'success') {
      return `<div class="stack">
        <div class="empty-panel" style="padding-top:48px">
          <div class="success-mark">${ICON('check', 28)}</div>
          <h2>方案已提交</h2>
          <p>等待对方选择时间和地点。有新安排时会显示在约会页。</p>
        </div>
        <button class="btn btn-primary" data-go="dates">查看我的约会</button>
        <button class="btn btn-ghost" data-go="home">返回心动</button>
      </div>`;
    }
    const status = RS.status.dateDetail;
    if (status === 'offline') return offlineBlock('date-confirmed');
    if (status === 'error') {
      const err = RS.error.dateDetail;
      if (err && err.code === 'NOT_FOUND') {
        return emptyBlock({ icon: 'calendar', title: '还没有可查看的约会', text: '双方确认方案后才会生成约会。', actions: '<button class="btn btn-outline" data-go="dates">查看我的约会</button>' });
      }
      return errorBlock(err, 'dateDetail');
    }
    if (status !== 'ready') return loadingBlock('正在读取约会详情…');
    const detail = dateDetail();
    const date = detail.date || {};
    const peer = date.peer || detail.peer || {};
    const selected = (date.proposals || []).find(p => p.id === date.selectedProposalId) || null;
    const firstProposal = (date.proposals || [])[0] || null;
    const startAt = selected && selected.startAt;
    /* 提案阶段还没有选中方案时，用第一个方案的时间占位，避免出现「--:--」 */
    const heroStart = startAt || (date.status === 'proposed' && firstProposal ? firstProposal.startAt : null);
    const mine = dateDetail().me || {};
    const isProposer = date.proposerId && date.proposerId === (detail.me && detail.me.userId || (RS.data.me && RS.data.me.id));
    const statusText = DATE_TEXT[date.status] || date.status || '';

    let actions = '';
    const cancelBtn = '<button class="btn btn-outline" id="date-cancel">取消约会</button>';
    if (date.status === 'proposed') {
      actions = isProposer
        ? `<p class="small muted">方案已提交，等待对方选择。</p><button class="btn btn-outline" data-go="date-sent">查看我的方案</button>${cancelBtn}`
        : `<button class="btn btn-primary" data-go="date-pick">去选择方案</button>${cancelBtn}`;
    } else if (date.status === 'selected') {
      if (isProposer) {
        actions = `<button class="btn btn-primary" id="date-confirm">确认这个安排</button>${cancelBtn}`;
      } else if (date.proposerId) {
        actions = `<p class="small muted">已选择方案，等待对方确认。</p><button class="btn btn-outline" data-retry="dateDetail">刷新状态</button>${cancelBtn}`;
      } else {
        /* 契约暂未回传 proposerId（约会行只存在提案行上）：不能判定谁提案，
           给提案方留确认入口，非提案方会收到「只有提案方可确认」的明确错误。 */
        actions = `<p class="small muted">已选择方案，需要提出方案的一方确认。如果方案是你提出的，点下面确认。</p>
          <button class="btn btn-primary" id="date-confirm">确认这个安排</button>
          <button class="btn btn-outline" data-retry="dateDetail">刷新状态</button>${cancelBtn}`;
      }
    } else if (date.status === 'confirmed') {
      const started = startAt && new Date(startAt).getTime() <= Date.now();
      actions = `${started ? `<button class="btn btn-primary" id="date-complete">标记已完成</button>` : ''}
        <button class="btn btn-soft btn-sm" id="checkin-safe">我已安全到达</button>
        <button class="btn btn-soft btn-sm" id="checkin-help">我需要帮助</button>
        ${cancelBtn}
        <button class="btn btn-ghost" data-go="safety">举报 / 拉黑</button>`;
    } else if (date.status === 'completed' || date.status === 'no_show') {
      actions = `<button class="btn btn-primary" data-go="feedback-list">填写见面反馈</button>
        <button class="btn btn-outline" data-go="safety">举报 / 拉黑</button>`;
    } else {
      actions = `<button class="btn btn-outline" data-go="dates">查看我的约会</button>`;
    }

    return `<div class="stack">
      <div class="date-hero stack-sm">
        <span class="tag">${esc(statusText)}</span>
        <strong class="appointment-date">${esc(heroStart ? fmtDate(heroStart) : fmtDate(date.createdAt))}</strong>
        <div class="page-title">${esc(heroStart ? fmtClock(heroStart) : '--:--')}</div>
        ${date.status === 'proposed' && !startAt ? '<p class="tiny muted">首个方案（待对方选择）</p>' : ''}
      </div>
      <div class="person-line">${peerAvatar(peer, 44)}<div><strong>${esc(peer.displayName || '对方')}</strong><p class="tiny muted">与你见面的人</p></div></div>
      ${selected && selected.place ? `<section class="card">${`<div class="place row">${ICON('location', 20)}<p class="small muted">${esc(selected.place.name || '')}${selected.place.area ? '<br>' + esc(selected.place.area) : ''}${selected.place.note ? '<br>' + esc(selected.place.note) : ''}</p></div>`}</section>` : ''}
      ${date.status === 'confirmed' && startAt ? `<p class="tiny muted">开始前 24 小时内可以安全签到；遇到问题请优先联系身边可信任的人。</p>` : ''}
      ${actions}
      ${date.status === 'proposed' && (date.proposals || []).length ? `<div class="stack-sm"><p class="form-label">可选方案</p>${date.proposals.map((p, i) => `<div class="readonly-option stack-sm"><div class="between"><span class="small muted">方案 ${i + 1}</span>${ICON('calendar', 18)}</div><strong>${esc(fmtDate(p.startAt))} · ${esc(fmtClock(p.startAt))}</strong><p class="small muted">${esc(p.place && p.place.name || '')}</p></div>`).join('')}</div>` : ''}
    </div>`;
  }

  function mountDateScreen(mode) {
    if (mode === 'success') return;
    bindRetries(() => 'dateDetail');
    ensureDateDetail().catch(() => {});
    const done = (msg) => { toast(msg); RS.status.dateDetail = 'idle'; RS.status.matchDetail = 'idle'; invalidateHome(); invalidateDates(); ensureDateDetail(); };
    document.getElementById('date-confirm')?.addEventListener('click', async event => {
      event.target.disabled = true;
      try { await API.confirmDate(RS.dateId, true); done('约会已确认'); }
      catch (err) { toastError(errText(err), err); }
      finally { event.target.disabled = false; }
    });
    document.getElementById('date-complete')?.addEventListener('click', async event => {
      event.target.disabled = true;
      try {
        const note = prompt('补充一句（选填，最多 500 字）') || null;
        await API.completeDate(RS.dateId, true, note);
        invalidateHome();
        invalidateDates();
        toast('已标记完成，可以填写反馈');
        openScreen('feedback-list');
      } catch (err) { toastError(errText(err), err); }
      finally { event.target.disabled = false; }
    });
    const checkin = async status => {
      try {
        const result = await API.checkin({ dateId: RS.dateId, status, note: null });
        toast((result && result.guidance) || (status === 'safe' ? '已记录安全签到' : status === 'need_help' ? '已通知平台运营，请优先联系可信任的人' : '约会已取消'));
        RS.status.dateDetail = 'idle';
        invalidateHome();
        invalidateDates();
        if (status === 'need_help') openScreen('safety');
        else ensureDateDetail();
      } catch (err) { toastError(errText(err), err); }
    };
    document.getElementById('checkin-safe')?.addEventListener('click', () => checkin('safe'));
    document.getElementById('checkin-help')?.addEventListener('click', () => checkin('need_help'));
    document.getElementById('date-cancel')?.addEventListener('click', async event => {
      if (!window.confirm('确定取消这次约会吗？取消后可以重新提案。')) return;
      event.target.disabled = true;
      try { await API.cancelDate(RS.dateId); done('约会已取消'); }
      catch (err) { toastError(errText(err), err); }
      finally { event.target.disabled = false; }
    });
  }

  window.ScreenHooks['date-confirmed'] = () => mountDateScreen('detail');
  window.ScreenHooks['date-today'] = () => mountDateScreen('detail');
  window.ScreenHooks['date-attending'] = () => mountDateScreen('detail');
  window.ScreenHooks['date-history'] = () => mountDateScreen('detail');
  window.ScreenHooks['date-success'] = () => mountDateScreen('success');

  /* ---------- 选择方案 ---------- */

  function datePickHtml() {
    const status = RS.status.dateDetail;
    if (status === 'offline') return offlineBlock('date-pick');
    if (status === 'error') return errorBlock(RS.error.dateDetail, 'dateDetail');
    if (status !== 'ready') return loadingBlock('正在读取可选方案…');
    const detail = dateDetail();
    const date = detail.date || {};
    const peer = date.peer || detail.peer || {};
    const proposals = date.proposals || [];
    if (!proposals.length) return emptyBlock({ icon: 'calendar', title: '对方还没提供方案', text: '等待对方提供时间和地点。', actions: '<button class="btn btn-outline" data-retry="dateDetail">刷新</button>' });
    return `<div class="stack">
      ${D.head('哪个安排适合你？', '从对方提供的方案中，选择一个。')}
      <div class="person-line">${peerAvatar(peer, 40)}<div><strong>${esc(peer.displayName || '对方')}</strong><p class="tiny muted">为你提供了 ${proposals.length} 个方案</p></div></div>
      <div class="stack-sm" data-choice-group role="group" aria-label="选择见面方案">
        ${proposals.map((p, index) => `<button type="button" class="option-card choice-row${index === 0 ? ' selected' : ''}" data-choice="proposal" data-proposal-id="${esc(p.id)}" aria-pressed="${index === 0}">
          <span class="radio-circle" aria-hidden="true"></span>
          <span class="stack-sm"><strong>${esc(fmtDate(p.startAt))} · ${esc(fmtClock(p.startAt))}</strong><span class="small muted">${esc(p.place && p.place.name || '')}${p.place && p.place.area ? ' · ' + esc(p.place.area) : ''}</span></span>
        </button>`).join('')}
      </div>
      <p class="small muted">确认后，时间和地点不可修改。</p>
      <button class="btn btn-primary" id="proposal-select">确认这个方案</button>
    </div>`;
  }

  window.ScreenHooks['date-pick'] = () => {
    bindRetries(() => 'dateDetail');
    ensureDateDetail().catch(() => {});
    document.getElementById('proposal-select')?.addEventListener('click', async event => {
      const chosen = document.querySelector('[data-choice="proposal"].selected');
      const proposalId = chosen && chosen.dataset.proposalId;
      if (!proposalId) return toast('请先选择一个方案');
      event.target.disabled = true;
      try {
        await API.selectProposal(RS.dateId, proposalId);
        toast('已选择方案，等待对方确认');
        RS.status.dateDetail = 'idle';
        RS.status.matchDetail = 'idle';
        invalidateHome();
        invalidateDates();
        openScreen('date-confirmed');
      } catch (err) { toastError(errText(err), err); }
      finally { event.target.disabled = false; }
    });
  };

  /* ---------- 已提交方案（提案方视角） ---------- */

  function dateSentHtml() {
    const status = RS.status.dateDetail;
    if (status === 'offline') return offlineBlock('date-sent');
    if (status === 'error') return errorBlock(RS.error.dateDetail, 'dateDetail');
    if (status !== 'ready') return loadingBlock('正在读取你提交的方案…');
    const detail = dateDetail();
    const date = detail.date || {};
    const proposals = date.proposals || [];
    const mine = date.proposerId && detail.me && date.proposerId === detail.me.userId;
    return `<div class="stack">
      ${D.head('方案已提交', mine ? '等待对方选择时间和地点。' : '这些是对方提供的方案。')}
      <div class="stack-sm">${proposals.map((p, index) => `<div class="readonly-option stack-sm">
        <div class="between"><span class="small muted">方案 ${index + 1}</span>${ICON('calendar', 18)}</div>
        <strong>${esc(fmtDate(p.startAt))} · ${esc(fmtClock(p.startAt))}</strong>
        <p class="small muted">${esc(p.place && p.place.name || '')}${p.place && p.place.area ? ' · ' + esc(p.place.area) : ''}</p>
      </div>`).join('') || '<p class="small muted">还没有方案。</p>'}</div>
      <p class="small muted">等待期间，可以继续匹配。</p>
      <button class="btn btn-outline" data-retry="dateDetail">刷新状态</button>
      <button class="btn btn-ghost" data-go="home">返回心动</button>
    </div>`;
  }

  window.ScreenHooks['date-sent'] = () => {
    bindRetries(() => 'dateDetail');
    ensureDateDetail().catch(() => {});
  };

  /* ---------- 匹配记录 ---------- */

  function recordCard(match) {
    const inProgress = match.inProgress || match.status === 'pending_dialogue' || match.status === 'dialogue_running';
    if (inProgress) {
      // 进行中不露对方身份；等本人补充资料时直接显示分身问题并点进对话。
      const waiting = match.closeReason === 'dialogue_waiting_owner';
      const ownerThread = waiting && match.ownerThread && match.ownerThread.id ? match.ownerThread : null;
      const title = ownerThread ? '和分身的对话' : waiting ? '分身想请你补充资料' : '分身正在沟通';
      const intent = ownerThread
        ? '分身遇到没把握的问题，先来问你'
        : waiting ? '回复后继续配对' : (MATCH_TEXT[match.status] || '分身对话进行中');
      const state = ownerThread
        ? `「${String(ownerThread.question || '').slice(0, 40)}」`
        : waiting ? '去「我的分身 → 对话记录」回话' : '完成后会显示对方资料';
      const inner = `<div class="record-main">
        ${peerAvatar(null, 48)}
        <div class="record-identity">
          <div class="record-name-line"><strong class="record-name">${esc(title)}</strong></div>
          <time class="record-time">${esc(fmtWhen(match.createdAt))}</time>
        </div>
        ${waiting ? `<span class="record-trailing">${ICON('chevron-right', 16)}</span>` : ''}
      </div>
      <div class="record-summary">
        <span class="record-intent">${esc(intent)}</span>
        <span class="record-state">${esc(state)}</span>
      </div>`;
      if (ownerThread) {
        return `<button type="button" class="record-card" data-open-thread="${esc(ownerThread.id)}" data-thread-kind="match">${inner}</button>`;
      }
      return waiting
        ? `<button type="button" class="record-card" data-go="agent-threads">${inner}</button>`
        : `<div class="record-card record-card-progress">${inner}</div>`;
    }
    const peer = match.peer || {};
    return `<button type="button" class="record-card" data-open-match="${esc(match.id)}" data-open-match-target="match-detail">
      <div class="record-main">
        ${peerAvatar(peer, 48)}
        <div class="record-identity">
          <div class="record-name-line"><strong class="record-name">${esc(peer.displayName || '对方')}</strong></div>
          <time class="record-time">${esc(fmtWhen(match.publishedAt || match.createdAt))}</time>
        </div>
        <span class="record-trailing">${ICON('chevron-right', 16)}</span>
      </div>
      <div class="record-summary">
        <span class="record-intent">${esc(MATCH_TEXT[match.status] || match.status)}</span>
        <span class="record-state">${esc(peer.ageBand || '')}${peer.city ? ' · ' + esc(peer.city) : ''}</span>
      </div>
    </button>`;
  }

  function recordsHtml() {
    const status = RS.status.matches;
    if (status === 'offline') return offlineBlock('records');
    if (status === 'error') return errorBlock(RS.error.matches, 'matches');
    if (status !== 'ready') return `<section class="records-refined"><header class="records-heading"><h1>记录</h1></header>${loadingBlock('正在读取匹配记录…')}</section>`;
    const items = (RS.data.matches && RS.data.matches.items) || [];
    if (!items.length) {
      return `<section class="records-refined records-is-empty">
        <header class="records-heading"><h1>记录</h1></header>
        <div class="records-empty-state"><div class="records-empty-mark">${ICON('message', 30)}</div>
        <h2>还没有匹配记录</h2><p>匹配后的见面意向和安排进度，<br>会在这里记录，快来匹配吧。</p>
        <button class="btn btn-outline" data-go="home">返回心动</button></div>
      </section>`;
    }
    return `<section class="records-refined">
      <header class="records-heading"><h1>记录</h1></header>
      <div class="records-list" aria-label="匹配记录">${items.map(recordCard).join('')}</div>
      <button class="btn btn-ghost" data-retry="matches">刷新</button>
    </section>`;
  }

  function mountRecords() {
    bindRetries(() => 'matches');
    bindOpeners();
    ensure('matches', FETCHERS.matches);
  }

  window.ScreenHooks.records = mountRecords;
  window.ScreenHooks['records-empty'] = mountRecords;
  window.ScreenHooks['declined-detail'] = () => {
    bindRetries(() => 'matchDetail');
    ensureMatchDetail().catch(() => {});
  };

  /* ---------- 反馈 ---------- */

  /* 字段按后端 /api/home 契约读：{dateId, matchId, status, peerDisplayName} */
  function feedbackTarget() {
    const pending = (RS.data.home && RS.data.home.dates && RS.data.home.dates.pendingFeedback) || [];
    if (RS.dateId) {
      const hit = pending.find(d => d.dateId === RS.dateId);
      return { id: RS.dateId, peer: hit && hit.peerDisplayName };
    }
    const first = pending[0];
    if (first) { RS.dateId = first.dateId; return { id: first.dateId, peer: first.peerDisplayName }; }
    return null;
  }

  function feedbackFormHtml(met) {
    const target = feedbackTarget();
    if (RS.status.feedbackList === 'offline') return offlineBlock('feedback');
    if (!target) {
      return emptyBlock({
        icon: 'message', title: '还没有待反馈的约会',
        text: '约会完成后，这里会出现反馈入口。',
        actions: '<button class="btn btn-outline" data-go="feedback-list">我的反馈</button>'
      });
    }
    /* target.peer 是 peerDisplayName 字符串（后端契约），这里包成 peer 形状复用头像/文案 */
    const peer = { displayName: target.peer || null };
    return `<div class="stack">
      ${D.head('这次见面，感觉如何？')}
      <div class="person-line soft-card">${peerAvatar(peer, 40)}<div class="stack-sm" style="gap:4px"><strong>与${esc(peer.displayName || '对方')}的见面</strong><span class="small muted">${esc(fmtDate(new Date().toISOString()))}</span></div></div>
      <div class="feedback-question stack-sm" style="margin:0">
        <div class="form-label">这次实际见面了吗？</div>
        <div class="choice-row">
          <button type="button" class="choice-button${met ? ' selected' : ''}" data-met="true" aria-pressed="${met}">见面了</button>
          <button type="button" class="choice-button${met ? '' : ' selected'}" data-met="false" aria-pressed="${!met}">没有见面</button>
        </div>
      </div>
      <div class="feedback-question stack-sm" style="margin:0">
        <div class="form-label">见面过程安全吗？</div>
        <div class="choice-row">
          <button type="button" class="choice-button" data-safety="safe">安全</button>
          <button type="button" class="choice-button" data-safety="unsafe">让我不安</button>
        </div>
      </div>
      ${met ? `<div class="feedback-question stack-sm" style="margin:0">
        <div class="form-label">愿意继续认识对方吗？</div>
        <div class="choice-row">
          <button type="button" class="choice-button" data-again="yes">愿意</button>
          <button type="button" class="choice-button" data-again="maybe">看情况</button>
          <button type="button" class="choice-button" data-again="no">不愿意</button>
        </div>
      </div>
      <div class="feedback-question stack-sm" style="margin:0">
        <div class="form-label">评分（选填）</div>
        <div class="choice-row">
          ${[1, 2, 3, 4, 5].map(n => `<button type="button" class="choice-button" data-rating="${n}">${n}</button>`).join('')}
        </div>
      </div>` : ''}
      <label class="stack-sm"><span class="form-label">想补充的话（选填）</span><textarea class="textarea" id="feedback-note" maxlength="2000" rows="3" placeholder="分享这次见面的感受……"></textarea></label>
      <button class="btn btn-primary" id="feedback-submit">提交反馈</button>
      <p class="small muted row" style="justify-content:center;gap:6px">${ICON('shield', 15)}你的反馈不会展示给对方</p>
    </div>`;
  }

  function mountFeedback(met) {
    /* 待反馈的约会来自首页聚合；直接打开本页时补一次 */
    if (!RS.data.home) ensure('home', FETCHERS.home);
    const detail = feedbackTarget();
    if (!detail) return;
    const pick = (group, value) => {
      const nodes = document.querySelectorAll(`[data-${group}]`);
      nodes.forEach(node => { node.classList.toggle('selected', node.dataset[group] === value); node.setAttribute('aria-pressed', node.dataset[group] === value); });
    };
    document.querySelectorAll('[data-met]').forEach(node => {
      node.onclick = () => { openScreen(node.dataset.met === 'true' ? 'feedback' : 'feedback-no'); };
    });
    document.querySelectorAll('[data-safety]').forEach(node => { node.onclick = () => pick('safety', node.dataset.safety); });
    document.querySelectorAll('[data-again]').forEach(node => { node.onclick = () => pick('again', node.dataset.again); });
    document.querySelectorAll('[data-rating]').forEach(node => { node.onclick = () => pick('rating', node.dataset.rating); });
    document.getElementById('feedback-submit')?.addEventListener('click', async event => {
      const safety = document.querySelector('[data-safety].selected')?.dataset.safety;
      const again = document.querySelector('[data-again].selected')?.dataset.again || null;
      const rating = Number(document.querySelector('[data-rating].selected')?.dataset.rating || 0) || null;
      const note = document.getElementById('feedback-note')?.value?.trim() || null;
      if (!safety) return toast('请选择「见面过程安全吗」');
      if (met && !again) return toast('请选择是否愿意继续认识');
      event.target.disabled = true;
      try {
        const result = await API.submitFeedback({ dateId: detail.id, met, safety, wouldMeetAgain: met ? again : null, rating, note });
        RS.data.feedbackSaved = { payload: { met, safety, again, rating, note }, result, peer: detail.peer };
        RS.status.feedbackList = 'idle';
        invalidateHome();
        toast('反馈已提交');
        openScreen('feedback-saved');
      } catch (err) { toastError(errText(err), err); }
      finally { event.target.disabled = false; }
    });
  }

  function feedbackSavedHtml() {
    const saved = RS.data.feedbackSaved;
    if (!saved) {
      return emptyBlock({
        icon: 'check', title: '没有可展示的反馈',
        text: '先完成一次约会反馈。',
        actions: '<button class="btn btn-outline" data-go="feedback-list">我的反馈</button>'
      });
    }
    const p = saved.payload;
    return `<div class="stack">
      ${D.head('我的反馈', '仅本人和授权平台人员可见')}
      <div class="soft-card row" style="gap:10px">${ICON('check', 20)}<strong class="small">反馈已保存</strong></div>
      <div class="card stack">
        <div class="row between"><span class="muted">实际见面</span><strong>${p.met ? '已见面' : '未见面'}</strong></div>
        <div class="divider" style="margin:0"></div>
        <div class="row between"><span class="muted">安全感受</span><strong>${p.safety === 'unsafe' ? '让我不安（已提交审核）' : '安全'}</strong></div>
        ${p.met ? `<div class="divider" style="margin:0"></div><div class="row between"><span class="muted">是否愿意继续认识</span><strong>${p.again === 'yes' ? '愿意' : p.again === 'maybe' ? '看情况' : '不愿意'}</strong></div>` : ''}
        ${p.rating ? `<div class="divider" style="margin:0"></div><div class="row between"><span class="muted">评分</span><strong>${p.rating} / 5</strong></div>` : ''}
        ${p.note ? `<div class="divider" style="margin:0"></div><div class="row between"><span class="muted">我的补充</span></div><p class="small muted">${esc(p.note)}</p>` : ''}
      </div>
      <button class="btn btn-outline" data-go="feedback-list">返回我的反馈</button>
    </div>`;
  }

  function feedbackListHtml() {
    const status = RS.status.feedbackList;
    if (status === 'offline') return offlineBlock('feedback-list');
    if (status === 'error') return errorBlock(RS.error.feedbackList, 'feedbackList');
    if (status !== 'ready') return `<div class="stack">${D.head('我的反馈')}${loadingBlock('正在读取反馈…')}</div>`;
    const items = (RS.data.feedbackList && RS.data.feedbackList.items) || [];
    const pending = feedbackTarget();
    return `<div class="stack">
      ${D.head('我的反馈')}
      ${pending ? `<button class="btn btn-primary" data-go="feedback">填写这次见面的反馈</button>` : ''}
      ${items.length ? items.map(item => {
        const feedback = item.feedback || {};
        return `<div class="card stack-sm" style="text-align:left">
          <div class="row between"><strong>${esc(item.peerDisplayName || '对方')}</strong><span class="tag">${feedback.met ? '已见面' : '未见面'}</span></div>
          <p class="small muted">${esc(fmtWhen(feedback.createdAt))} · ${feedback.safety === 'unsafe' ? '反馈让我不安' : '过程安全'}${feedback.rating ? ` · 评分 ${feedback.rating}/5` : ''}</p>
          ${feedback.note ? `<p class="small muted">${esc(feedback.note)}</p>` : ''}
        </div>`;
      }).join('') : '<p class="small muted">还没有提交过反馈，约会完成后快来填吧。</p>'}
      <button class="btn btn-ghost" data-retry="feedbackList">刷新</button>
    </div>`;
  }

  function mountFeedbackList() {
    bindRetries(() => 'feedbackList');
    ensure('feedbackList', FETCHERS.feedbackList);
    if (!RS.data.home) ensure('home', FETCHERS.home);
  }

  window.ScreenHooks.feedback = () => mountFeedback(true);
  window.ScreenHooks['feedback-no'] = () => mountFeedback(false);
  window.ScreenHooks['feedback-saved'] = () => {};
  window.ScreenHooks['feedback-list'] = mountFeedbackList;

  /* ---------- 通知 ---------- */

  function notificationsHtml() {
    if (window.DEMO_MODE) {
      return `<div class="stack">
        ${D.head('通知', '2 条未读')}
        <div class="card stack-sm">
          <div class="row between"><strong class="small">有新的人想认识你</strong><span class="tag">演示</span></div>
          <p class="small muted">演示数据：接入产品 API 后，这里会显示真实的通知内容。</p>
        </div>
        <div class="card stack-sm">
          <div class="row between"><strong class="small">约会方案待确认</strong><span class="tag">演示</span></div>
          <p class="small muted">演示数据：真实账号的通知仅在登录后从 /api/notifications 读取。</p>
        </div>
        <p class="tiny muted">演示模式不会写入任何数据，也不需要登录。</p>
      </div>`;
    }
    const status = RS.status.notifications;
    if (status === 'offline') return offlineBlock('notifications');
    if (status === 'error') return errorBlock(RS.error.notifications, 'notifications');
    if (status !== 'ready') return `<div class="stack">${D.head('通知')}${loadingBlock('正在读取通知…')}</div>`;
    const items = (RS.data.notifications && RS.data.notifications.items) || [];
    const unread = RS.data.notifications && RS.data.notifications.unreadCount || 0;
    return `<div class="stack">
      ${D.head('通知', unread ? `${unread} 条未读` : '全部已读')}
      ${items.length ? items.map(n => `<button class="card stack-sm" style="text-align:left;width:100%" data-notif-id="${esc(n.id)}">
        <div class="row between"><strong class="small">${esc(n.title || n.type)}</strong><span class="tag">${n.readAt ? '已读' : '未读'}</span></div>
        <p class="small muted">${esc(n.body || '')}</p>
        <p class="tiny muted">${esc(fmtWhen(n.createdAt))}</p>
      </button>`).join('') : '<p class="small muted">还没有通知，稍后再来看看吧。</p>'}
      <div class="action-pair">
        <button class="btn btn-outline" id="notif-read-all" ${unread ? '' : 'disabled'}>全部标为已读</button>
        <button class="btn btn-soft" data-retry="notifications">刷新</button>
      </div>
    </div>`;
  }

  window.ScreenHooks.notifications = () => {
    bindRetries(() => 'notifications');
    ensure('notifications', FETCHERS.notifications);
    document.querySelectorAll('[data-notif-id]').forEach(node => {
      node.onclick = async () => {
        const item = ((RS.data.notifications && RS.data.notifications.items) || []).find(n => n.id === node.dataset.notifId);
        try {
          await API.markNotifications([node.dataset.notifId], false);
          RS.status.notifications = 'idle';
          ensure('notifications', FETCHERS.notifications);
          /* payload 只带 ID；能定位到匹配时直接跳过去，避免用户自己找 */
          const matchId = item && item.payload && (item.payload.matchId || item.payload.match_id);
          if (matchId) {
            RS.matchId = matchId;
            RS.status.matchDetail = 'idle';
            openScreen('match-detail');
          }
        } catch (err) { toastError(errText(err), err); }
      };
    });
    document.getElementById('notif-read-all')?.addEventListener('click', async () => {
      try {
        await API.markNotifications([], true);
        RS.status.notifications = 'idle';
        ensure('notifications', FETCHERS.notifications);
        toast('已全部标为已读');
      } catch (err) { toastError(errText(err), err); }
    });
  };

  /* ---------- 安全（举报 / 拉黑 / 紧急联系人） ---------- */

  const EMERGENCY_KEY = 'match.emergency_contact';
  function readEmergency() {
    try { return JSON.parse(window.localStorage.getItem(EMERGENCY_KEY) || 'null') || {}; } catch (_) { return {}; }
  }

  function safetyHtml() {
    const emergency = readEmergency();
    return `<div class="stack">
      ${D.head('安全中心', '遇到问题先离开现场，联系可信任的人；平台会跟进处理。')}
      <div class="notice">举报不会立刻告知对方；拉黑会结束未完成的匹配与约会。</div>
      <div class="card stack-sm">
        <strong class="small">举报对方</strong>
        <label class="stack-sm"><span class="form-label">原因</span>
          <select class="input" id="report-reason">
            <option value="">请选择</option>
            ${Object.keys(REPORT_TEXT).map(key => `<option value="${key}">${REPORT_TEXT[key]}</option>`).join('')}
          </select>
        </label>
        <label class="stack-sm"><span class="form-label">补充说明（选填）</span><textarea class="textarea" id="report-detail" maxlength="2000" rows="3"></textarea></label>
        <button class="btn btn-primary" id="report-submit">提交举报</button>
        <p class="tiny muted" id="report-hint" role="status" aria-live="polite"></p>
      </div>
      <div class="card stack-sm">
        <strong class="small">拉黑对方</strong>
        <p class="tiny muted">拉黑后双方不会再匹配，未完成的匹配会结束。</p>
        <button class="btn btn-outline" id="block-submit">拉黑</button>
      </div>
      <div class="card stack-sm">
        <strong class="small">约会安全签到</strong>
        <p class="tiny muted">约会开始前 24 小时内可签到；遇到危险先联系身边可信任的人。</p>
        <button class="btn btn-soft btn-sm" data-go="dates">去我的约会签到</button>
      </div>
      <div class="card stack-sm">
        <strong class="small">紧急联系人</strong>
        <p class="tiny muted">只保存在本机浏览器，不会上传给平台或对方。遇到危险请优先拨打 110。</p>
        <input class="input" id="emergency-name" maxlength="40" placeholder="联系人称呼" value="${esc(emergency.name || '')}">
        <input class="input" id="emergency-phone" maxlength="30" placeholder="手机号" inputmode="tel" value="${esc(emergency.phone || '')}">
        <div class="row" style="gap:8px">
          <button class="btn btn-outline btn-sm" id="emergency-save">保存</button>
          ${emergency.phone ? `<a class="btn btn-soft btn-sm" href="tel:${esc(emergency.phone)}">拨打 ${esc(emergency.name || '紧急联系人')}</a>` : ''}
          <a class="btn btn-ghost btn-sm" href="tel:110">拨打 110</a>
        </div>
        <p class="tiny muted" id="emergency-hint" role="status" aria-live="polite"></p>
      </div>
    </div>`;
  }

  window.ScreenHooks.safety = () => {
    const target = async () => {
      if (!RS.matchId) {
        const res = await ensureMatchDetail();
        if (!res.ok) return null;
      }
      const detail = RS.data.matchDetail || {};
      return (detail.peer && detail.peer.userId) || null;
    };
    document.getElementById('report-submit')?.addEventListener('click', async event => {
      const reason = document.getElementById('report-reason')?.value;
      const detail = document.getElementById('report-detail')?.value?.trim() || null;
      const hint = document.getElementById('report-hint');
      if (!reason) { if (hint) hint.textContent = '请选择举报原因'; return; }
      event.target.disabled = true;
      try {
        const peerId = await target();
        if (!peerId) { if (hint) hint.textContent = '当前没有可举报的对象（需要先有一次匹配）'; return; }
        await API.report({ targetUserId: peerId, matchId: RS.matchId || null, dateId: RS.dateId || null, reason, detail, evidence: [] });
        if (hint) hint.textContent = '已提交，平台会尽快处理。';
        toast('举报已提交');
      } catch (err) {
        if (hint) hint.textContent = errText(err);
        toastError(errText(err), err);
      } finally { event.target.disabled = false; }
    });
    document.getElementById('block-submit')?.addEventListener('click', async event => {
      if (!confirm('确定拉黑对方？未完成的匹配会结束。')) return;
      event.target.disabled = true;
      try {
        const peerId = await target();
        if (!peerId) return toast('当前没有可拉黑的对象（需要先有一次匹配）');
        await API.block({ targetUserId: peerId, matchId: RS.matchId || null, reason: null });
        toast('已拉黑');
        RS.status.matches = 'idle';
        RS.status.matchDetail = 'idle';
        invalidateHome();
        invalidateDates();
        openScreen('records');
      } catch (err) { toastError(errText(err), err); }
      finally { event.target.disabled = false; }
    });
    document.getElementById('emergency-save')?.addEventListener('click', () => {
      const name = document.getElementById('emergency-name')?.value?.trim() || '';
      const phone = document.getElementById('emergency-phone')?.value?.trim() || '';
      const hint = document.getElementById('emergency-hint');
      if (phone && !/^[0-9+\-\s]{5,30}$/.test(phone)) {
        if (hint) hint.textContent = '手机号格式不正确';
        return;
      }
      try {
        window.localStorage.setItem(EMERGENCY_KEY, JSON.stringify({ name: name.slice(0, 40), phone: phone.slice(0, 30) }));
        if (hint) hint.textContent = '已保存在本机';
        toast('紧急联系人已保存（仅本机）');
      } catch (_) {
        if (hint) hint.textContent = '浏览器禁止本地存储，未能保存';
      }
    });
  };

  /* ---------- 对话页（AI 分身）通用：错误只进 console，用户侧只留一行不打断对话的提示 ----------
     AI 分身对话页永远渲染对话外壳，任何失败（断网 / 超时 / 401 / 服务端错误）都不换成整页错误界面，
     也不把用户弹到别的界面；跳登录必须由用户自己点。 */

  const CHAT_COPY = {
    network: 'AI 分身暂时没接上，正在重试…',
    server: 'AI 分身刚刚没回复，消息已保留，可以重试',
    auth: '登录状态需要确认，点「重新登录」再继续，对话内容不会丢。',
    consent: '需要先同意 AI 对话授权，分身才能继续。',
    rate: '消息发得有点快，稍等几秒再试。'
  };
  function isAuthError(err) {
    return !!err && (err.status === 401 || err.code === 'AUTH_REQUIRED' || err.code === 'AUTH_INVALID');
  }
  function chatErrorCopy(err) {
    if (!err) return '';
    if (isAuthError(err)) return CHAT_COPY.auth;
    if (err.network || err.code === 'NETWORK') return CHAT_COPY.network;
    if (err.code === 'CONSENT_REQUIRED') return CHAT_COPY.consent;
    if (err.code === 'RATE_LIMITED') return CHAT_COPY.rate;
    return CHAT_COPY.server;
  }
  /* code / status / requestId 只出现在 console，不给用户看 */
  function logChatError(tag, err, note) {
    const error = err || {};
    try {
      console.warn('[' + tag + '] ' + (note || '请求失败'), {
        code: error.code || null,
        status: error.status || null,
        requestId: error.requestId || null,
        message: error.message || ''
      });
    } catch (_) { /* console 不可用不影响主流程 */ }
  }
  function chatInline(text, action, kind, detail) {
    if (!text) return '';
    const feedback = detail && window.OpsFeedback ? ' ' + window.OpsFeedback.link('反馈给运维', detail) : '';
    return `<div class="notice ${kind || 'warn'} chat-inline" role="status" aria-live="polite">${esc(text)}${action ? ' ' + action : ''}${feedback}</div>`;
  }
  /* 401 时只给按钮，沿用 app.js 已有的 data-auth-return，不重做登录逻辑 */
  function chatAuthAction() {
    return '<button class="btn btn-outline btn-sm" data-auth-return type="button">重新登录</button>';
  }

  /* ---------- 对话式 AI 分身建档 ---------- */

  function onboardState() {
    if (!RS.onboard) {
      RS.onboard = {
        session: null,
        messages: [],
        fields: {},
        openQuestions: [],
        progress: null,
        admission: null,
        draftVersion: null,
        draft: '',
        sending: false,
        starting: false,
        consented: false,
        error: null,
        loaded: false,
        confirmResult: null,
        lastContent: null,
        lastClientMessageId: null,
        pendingClientId: null
      };
    }
    return RS.onboard;
  }

  /* 建立会话失败后的自动重试：2s → 4s → 8s → 15s 封顶，最多 6 次。
     重试期间对话外壳始终在，用户看得见「正在重试…」，不需要自己点按钮。 */
  const ONBOARD_RETRY_STEPS = [2000, 4000, 8000, 15000, 15000, 15000];
  let onboardRetryTimer = null;
  let onboardRetryCount = 0;

  function clearOnboardRetry() {
    if (onboardRetryTimer) { clearTimeout(onboardRetryTimer); onboardRetryTimer = null; }
  }
  function scheduleOnboardRetry() {
    const ob = onboardState();
    if (onboardRetryTimer || ob.session || onboardRetryCount >= ONBOARD_RETRY_STEPS.length) return;
    const delay = ONBOARD_RETRY_STEPS[onboardRetryCount];
    onboardRetryCount += 1;
    onboardRetryTimer = setTimeout(() => {
      onboardRetryTimer = null;
      /* 用户已经离开这一页就不再自动请求，回来后由 hook 重新排 */
      if (state.active !== 'onboard-chat') return;
      startOnboarding(false).catch(err => logChatError('onboard', err, '自动重试失败'));
    }, delay);
  }

  function onboardInlineStatus(ob) {
    if (ob.session && ob.session.id) return '';
    if (ob.error) {
      if (isAuthError(ob.error)) return chatInline(CHAT_COPY.auth, chatAuthAction(), 'warn', errDetail(ob.error));
      const retrying = !!onboardRetryTimer;
      const text = retrying
        ? (ob.error.network || ob.error.code === 'NETWORK' ? CHAT_COPY.network : 'AI 分身刚刚没回复，正在重试…')
        : chatErrorCopy(ob.error);
      return chatInline(text, '<button class="btn btn-outline btn-sm" id="onboard-inline-retry" type="button">重试</button>', 'warn', errDetail(ob.error));
    }
    if (ob.starting) return chatInline('正在连接 AI 分身…', '', '');
    return chatInline('正在准备你的 AI 分身对话…', '', '');
  }

  /* 入池最低标准（与后端 ENTRY_FIELDS 一致）：缺这几项时进度里标红，其余缺项标灰。 */
  const ENTRY_FIELD_KEYS = new Set(['display_name', 'gender', 'birth_date', 'city', 'occupation']);
  function onboardFieldAnswered(field) {
    return !!field && field.status === 'answered' && field.value !== undefined && field.value !== null && String(field.value).trim() !== '';
  }
  function missingEntryFields(fields) {
    return Array.from(ENTRY_FIELD_KEYS).filter(key => !onboardFieldAnswered(fields[key]));
  }
  function onboardIssue(ob) {
    if (ob.error) {
      if (ob.error.timeout) return '等待回复超时，内容已保留，可以重试。';
      if (ob.error.network || ob.error.code === 'NETWORK') return '暂时连接不上，内容已保留，可以重试。';
      if (isAuthError(ob.error)) return CHAT_COPY.auth;
      if (['VALIDATION_ERROR', 'PROFILE_INCOMPLETE', 'ADMISSION_BLOCKED'].includes(ob.error.code)) return FL.admissionText(ob.error.code, ob.error.message, ob.error.details);
      return chatErrorCopy(ob.error);
    }
    return '';
  }
  function fieldChip(key, field) {
    const label = FIELD_LABELS[key] || key;
    const answered = onboardFieldAnswered(field);
    /* 这里只做进度指示：填了变绿；入池必需的缺项标红、其余缺项灰色。 */
    const cls = answered ? 'on' : (ENTRY_FIELD_KEYS.has(key) ? 'miss' : '');
    return `<span class="field-chip ${cls}">${esc(label)}</span>`;
  }

  function onboardHtml() {
    const ob = onboardState();
    const session = ob.session || {};
    const fields = ob.fields || {};
    const answered = Object.keys(FIELD_LABELS).filter(key => onboardFieldAnswered(fields[key])).length;
    const missingEntry = missingEntryFields(fields);
    const canConfirm = !!session.id && !missingEntry.length;
    const messages = ob.messages || [];
    const chat = messages.map(m => {
      const mine = m.role === 'user';
      return `<div class="chat-message${mine ? ' right' : ''}">
        <p class="speaker">${mine ? '我' : 'AI 分身'}</p>
        <div class="chat-bubble"><p>${esc(m.content || '')}</p></div>
      </div>`;
    }).join('');
    const missing = Object.keys(FIELD_LABELS).filter(key => !onboardFieldAnswered(fields[key]));
    return `<div class="onboard-messenger">
      <div class="onboard-head" style="display:flex;flex-direction:column;gap:2px;padding:12px 16px;background:#fff;border-bottom:1px solid #e5ebf3">
        <strong>AI 分身</strong>
        <span class="tiny muted">像聊天一样回答，分身会帮你整理 · 断线会自动重试，不会把你带到别的页面</span>
      </div>
      ${onboardInlineStatus(ob)}
      <details class="onboard-details">
        <summary>资料进度 · ${answered}/12</summary>
        <div class="soft-card stack-sm">
        <div class="row between"><span class="small">已填 ${answered}/12</span><span class="tiny muted">5 项基础信息必填，其余 7 项选填</span></div>
        <div class="completeness-bar"><i style="width:${Math.round(answered / 12 * 100)}%"></i></div>
        <div class="field-chips">${Object.keys(FIELD_LABELS).map(key => fieldChip(key, fields[key])).join('')}</div>
        <p class="tiny muted">称呼、性别、出生日期、常住城市、职业为必填；其余信息可以以后再聊。</p>
        ${missing.length ? '' : '<p class="tiny muted">12 项都齐了，可以确认。</p>'}
        </div>
        <div class="onboard-actions stack-sm">
          <button class="btn ${canConfirm ? 'btn-primary' : 'btn-outline'}" id="onboard-confirm" ${canConfirm && !ob.sending ? '' : 'disabled'}>确认资料并进入匹配池</button>
          ${missingEntry.length ? `<p class="tiny muted">${esc(missingEntry.map(key => FIELD_LABELS[key] + '还没有填写').join('；'))}。直接在下面聊天补充就好。</p>` : ''}
          <label class="row" style="gap:8px;align-items:flex-start;text-align:left">
            <input type="checkbox" id="onboard-consent" ${ob.consented ? 'checked' : ''} ${ob.sending ? 'disabled' : ''} style="margin-top:3px">
            <span class="tiny muted">我已阅读并同意 <a href="#policy" data-go="policy" class="text-link">用户协议与隐私政策</a>，并同意由 AI 分身代表我参与双分身对话。</span>
          </label>
          <button class="btn btn-ghost" id="onboard-restart" ${ob.sending ? 'disabled' : ''}>重新来过（旧草稿会作废）</button>
        </div>
      </details>
      ${ob.confirmResult ? `<div class="notice ${ob.confirmResult.admitted ? 'ok' : 'warn'}">${ob.confirmResult.admitted ? '已入池，可以去心动看看匹配。' : `还不能入池：${esc(FL.admissionText(ob.confirmResult.admissionReason, ob.confirmResult.message, ob.confirmResult))}`}</div>` : ''}
      <div class="onboard-chat" role="log" aria-label="AI 分身对话">${chat || '<p class="small muted">开始聊聊你自己吧。</p>'}</div>
      ${ob.error && ob.session ? chatInline(onboardIssue(ob), isAuthError(ob.error) ? chatAuthAction() : '', 'warn', errDetail(ob.error)) : ''}
      <div class="onboard-composer">
        <textarea class="textarea" id="onboard-input" maxlength="2000" rows="1" aria-label="输入消息" placeholder="${canConfirm ? '还可以继续聊天，补充或更正资料…' : '输入消息…'}" ${ob.sending ? 'disabled' : ''}>${esc(ob.draft || '')}</textarea>
        <div class="row" style="gap:10px">
          <button class="btn btn-primary" id="onboard-send" ${ob.sending ? 'disabled' : ''}>${ob.sending ? '正在整理…' : '发送'}</button>
          ${ob.lastClientMessageId ? '<button class="btn btn-outline" id="onboard-retry" ' + (ob.sending ? 'disabled' : '') + '>重试上一条</button>' : ''}
        </div>
      </div>
    </div>`;
  }

  function applyOnboardStart(data) {
    const ob = onboardState();
    ob.session = (data && data.session) || null;
    ob.messages = Array.isArray(data && data.messages) ? data.messages : ob.messages;
    if (data && data.nextQuestion !== undefined) ob.nextQuestion = data.nextQuestion;
    ob.loaded = true;
  }

  async function startOnboarding(forceNew) {
    const ob = onboardState();
    if (ob.starting) return;
    ob.starting = true;
    ob.error = null;
    ob.loaded = false;
    render();
    try {
      const data = await API.startOnboarding(!!forceNew);
      applyOnboardStart(data);
      if (ob.session && ob.session.id) {
        const detail = await API.getOnboarding(ob.session.id);
        applyOnboardDetail(detail);
      }
      onboardRetryCount = 0;
      clearOnboardRetry();
      flushOnboardPending();
    } catch (err) {
      ob.error = err;
      ob.loaded = true;
      logChatError('onboard', err, ob.session ? '读取会话详情失败' : '建立会话失败');
      /* 401 不自动重试（会打成死循环），改为行内提示 + 用户主动重新登录 */
      if (!ob.session && !isAuthError(err)) scheduleOnboardRetry();
    } finally {
      ob.starting = false;
    }
    render();
  }

  /* 没会话时先把用户这条消息留住，会话建立后自动补发（clientMessageId 保证幂等） */
  function flushOnboardPending() {
    const ob = onboardState();
    if (!ob.pendingClientId || !ob.session || ob.sending) return;
    const clientMessageId = ob.pendingClientId;
    ob.pendingClientId = null;
    sendOnboardMessage(clientMessageId).catch(err => logChatError('onboard', err, '补发待发消息失败'));
  }

  async function ensureOnboardSession() {
    const ob = onboardState();
    if (ob.session && ob.session.id) return ob.session;
    if (ob.starting) return null;
    ob.starting = true;
    try {
      const data = await API.startOnboarding(false);
      applyOnboardStart(data);
      if (ob.session && ob.session.id) {
        const detail = await API.getOnboarding(ob.session.id);
        applyOnboardDetail(detail);
      }
      onboardRetryCount = 0;
      clearOnboardRetry();
      return ob.session;
    } finally {
      ob.starting = false;
    }
  }

  function applyOnboardDetail(detail) {
    const ob = onboardState();
    if (!detail) return;
    if (detail.session) ob.session = detail.session;
    if (Array.isArray(detail.messages) && detail.messages.length) {
      /* GET 的 messages 是增量；首次进入时没有本地消息就整体替换 */
      const known = new Set(ob.messages.map(m => m.id));
      detail.messages.forEach(m => { if (!known.has(m.id)) ob.messages.push(m); });
    }
    if (detail.fields) ob.fields = Object.assign({}, ob.fields, detail.fields);
    if (Array.isArray(detail.openQuestions)) ob.openQuestions = detail.openQuestions;
    if (detail.progress) ob.progress = detail.progress;
    if (detail.admission) ob.admission = detail.admission;
    if (typeof detail.draftVersion === 'number') ob.draftVersion = detail.draftVersion;
  }

  async function sendOnboardMessage(retryId) {
    const ob = onboardState();
    if (ob.sending) return;
    const input = document.getElementById('onboard-input');
    const content = retryId ? ob.lastContent : (input ? input.value.trim() : '');
    if (!content) return toast('先写点内容再发送');
    const clientMessageId = retryId || (content === ob.lastContent && ob.lastClientMessageId) || newUuid();
    ob.confirmRequest = null;
    ob.confirmResult = null;
    ob.lastContent = content;
    ob.lastClientMessageId = clientMessageId;
    ob.draft = content;
    ob.sending = true;
    ob.error = null;
    render();
    try {
      /* 会话还没建立（首次进入失败 / 断线后重进）：先建会话，再用同一个
         clientMessageId 把这条补发出去，用户不用重打一遍 */
      let session = ob.session;
      if (!session || !session.id) {
        session = await ensureOnboardSession();
        if (!session || !session.id) {
          ob.pendingClientId = clientMessageId;
          ob.error = { code: 'NETWORK', network: true, message: '会话尚未建立' };
          logChatError('onboard', ob.error, '会话未建立，消息先留在输入框');
          scheduleOnboardRetry();
          return;
        }
      }
      const result = await API.sendMessage(session.id, content, { clientMessageId });
      if (!ob.messages.some(m => m.id === 'local-' + clientMessageId || m.clientMessageId === clientMessageId)) {
        ob.messages.push({ id: 'local-' + clientMessageId, clientMessageId, role: 'user', content });
      }
      if (result && result.message && !ob.messages.some(m => m.id === result.message.id)) ob.messages.push(result.message);
      if (result && result.extracted) ob.fields = Object.assign({}, ob.fields, result.extracted);
      if (result && result.session) ob.session = result.session;
      if (result && result.nextQuestion !== undefined) ob.nextQuestion = result.nextQuestion;
      if (result && Array.isArray(result.openQuestions)) ob.openQuestions = result.openQuestions;
      if (result && result.progress) ob.progress = result.progress;
      if (typeof result?.draftVersion === 'number') ob.draftVersion = result.draftVersion;
      ob.pendingClientId = null;
      ob.lastClientMessageId = null;
      ob.lastContent = null;
      ob.draft = '';
      ob.error = null;
    } catch (err) {
      ob.error = err;
      logChatError('onboard', err, '发送消息失败');
      if (!ob.session && !isAuthError(err)) {
        /* 会话没建立起来：这条先挂起，等自动重试建好会话后补发 */
        ob.pendingClientId = clientMessageId;
        scheduleOnboardRetry();
      }
      if (err.code === 'UPSTREAM_LLM') toastError('AI 分身暂时没回复，消息已保留，可以重试', err);
    } finally {
      ob.sending = false;
      render();
    }
  }

  async function confirmOnboarding() {
    const ob = onboardState();
    if (ob.sending || ob.starting) return;
    if (!ob.session) return toast('还没有可确认的会话');
    const missing = missingEntryFields(ob.fields);
    if (missing.length) return toast(missing.map(key => FIELD_LABELS[key] + '还没有填写').join('；') + '，可以继续聊天补充。');
    if (!ob.consented) return toast('请先勾选同意用户协议、隐私政策与 AI 分身对话');
    if (ob.lastClientMessageId) return toast('上一条消息还没有收到回复，请先重试或继续聊天补充。');
    ob.sending = true;
    ob.error = null;
    ob.confirmResult = null;
    render();
    try {
      if (!ob.confirmRequest) {
        const fields = {};
        Object.keys(FIELD_LABELS).forEach(key => {
          const field = ob.fields[key];
          if (onboardFieldAnswered(field)) {
            fields[key] = { status: 'answered', value: field.value, confidence: field.confidence ?? 1, type: field.type || 'fact', source: 'user_edit' };
          }
        });
        ob.confirmRequest = {
          confirmIdempotencyKey: newUuid(),
          draftVersion: ob.draftVersion ?? (ob.session.draftVersion ?? 0),
          fields,
          openQuestions: (ob.openQuestions || []).slice(),
          termsVersion: CONSENT_VERSION
        };
      }
      if (!ob.consentSaved) {
        await API.consents(CONSENT_TYPES);
        ob.consentSaved = true;
      }
      const result = await API.confirmOnboarding(ob.session.id, ob.confirmRequest);
      ob.confirmRequest = null;
      ob.confirmResult = result;
      ob.session = Object.assign({}, ob.session, { state: result.state || ob.session.state });
      if (typeof result.draftVersion === 'number') ob.draftVersion = result.draftVersion;
      if (Array.isArray(result.openQuestions)) ob.openQuestions = result.openQuestions;
      ob.error = null;
      toast(result.admitted ? '资料已确认，已进入匹配池' : FL.admissionText(result.admissionReason, result.message, result));
      RS.status.home = 'idle';
      if (result.admitted) openScreen('home');
    } catch (err) {
      ob.error = err;
      logChatError('onboard', err, '确认资料失败');
      toastError(onboardIssue(ob), err);
      if (err.code === 'CONFLICT') {
        ob.confirmRequest = null;
        ob.draftVersion = null;
        await startOnboarding(false);
      }
    } finally {
      ob.sending = false;
      render();
    }
  }

  window.ScreenHooks['onboard-chat'] = () => {
    const ob = onboardState();
    const hasSession = !!(ob.session && ob.session.id);
    if (!hasSession) {
      if (ob.error) {
        /* 断网/超时/服务端错误都自动重试；401 等用户主动点「重新登录」 */
        if (!isAuthError(ob.error)) scheduleOnboardRetry();
      } else if (!ob.starting) {
        if (!ob.loaded) startOnboarding(false).catch(err => logChatError('onboard', err, '首次建立会话失败'));
        else scheduleOnboardRetry();
      }
    }
    document.getElementById('onboard-inline-retry')?.addEventListener('click', () => {
      onboardRetryCount = 0;
      clearOnboardRetry();
      startOnboarding(false).catch(err => logChatError('onboard', err, '手动重试失败'));
    });
    const input = document.getElementById('onboard-input');
    if (input) {
      input.oninput = () => { ob.draft = input.value; };
      input.onkeydown = event => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); sendOnboardMessage(); }
      };
    }
    document.getElementById('onboard-send')?.addEventListener('click', () => sendOnboardMessage());
    document.getElementById('onboard-retry')?.addEventListener('click', () => sendOnboardMessage(ob.lastClientMessageId));
    document.getElementById('onboard-confirm')?.addEventListener('click', confirmOnboarding);
    document.getElementById('onboard-consent')?.addEventListener('change', event => { ob.consented = !!event.target.checked; });
    document.getElementById('onboard-restart')?.addEventListener('click', async () => {
      if (ob.sending || ob.starting) return;
      if (!confirm('重新开始会作废当前草稿，确定吗？')) return;
      ob.messages = []; ob.fields = {}; ob.draftVersion = null; ob.confirmResult = null;
      ob.confirmRequest = null; ob.consentSaved = false; ob.consented = false;
      ob.lastContent = null; ob.lastClientMessageId = null; ob.pendingClientId = null;
      onboardRetryCount = 0;
      clearOnboardRetry();
      await startOnboarding(true);
    });
    const chat = document.querySelector('.onboard-chat');
    if (chat) chat.scrollTop = chat.scrollHeight;
  };

  /* ---------- 注册引导：性别 → 关于我/我想认识的人 → 头像 ----------
   * 产品决策：注册后的基础步骤由用户手动完成（不交给 AI 分身），也不强制 12 项资料：
   * 三步都能跳过，资料随时可以在「我的资料」继续补。
   * 引导只需完成一次（做过就不再弹）：完成标记写 localStorage `dating.onboarded`；
   * 资料里已有 gender 也视为完成（启动时补写标记）。
   * 写资料优先 PUT /api/profile（乐观锁，patch 语义：只更新传入的白名单字段）；
   * 产品 API 不可达时退回 Supabase 直写 p1_profiles（与「我的资料」同一张表）；
   * 头像复用「我的照片库」的 KB 上传链路。 */

  /* 「引导已完成」只存浏览器 localStorage，不占用后端字段：
     p1_profiles.onboarding_completed 的语义是「12 项资料已确认入池」，不能滥用。 */
  const ONBOARDED_KEY = 'dating.onboarded';
  function isOnboarded() {
    try { return window.localStorage.getItem(ONBOARDED_KEY) === '1'; } catch (_) { return false; }
  }
  function markOnboarded() {
    try { window.localStorage.setItem(ONBOARDED_KEY, '1'); } catch (_) { /* 禁用本地存储时靠 gender 判定兜底 */ }
  }

  const OB = {
    genderDraft: null,      // null = 没选过；'male' / 'female'
    birthDraft: undefined,  // undefined = 没改过；'YYYY-MM-DD'
    bioDraft: undefined,
    expectDraft: undefined,
    saving: false,
    photos: [],
    photosLoaded: false,
    photosLoading: false,
    photoUploading: false
  };
  function resetOnboardingState() {
    OB.genderDraft = null;
    OB.birthDraft = undefined;
    OB.bioDraft = undefined;
    OB.expectDraft = undefined;
    OB.saving = false;
    OB.photos = [];
    OB.photosLoaded = false;
    OB.photosLoading = false;
    OB.photoUploading = false;
  }

  function currentGender() {
    const legacy = state.profile || {};
    if (legacy.gender) return legacy.gender;
    const fields = RS.data.profile && RS.data.profile.fields;
    const field = fields && fields.gender;
    return field && field.status === 'answered' ? field.value : null;
  }
  function hasAnsweredGender() { return !!currentGender(); }
  /* 性别确认后不可改是后端规则，这里把具体原因告诉用户，而不是「没有权限」 */
  function onboardErrText(err) {
    if (!err) return '请重试';
    if (err.code === 'FORBIDDEN' || err.code === 'VALIDATION_ERROR') return err.message || errText(err);
    return errText(err);
  }

  /* 写 onboarding 字段：产品 API 优先，网络不可用（或没有版本号）时退回 Supabase 直写 */
  async function persistOnboardingProfile(patch) {
    const fields = legacyToFields(patch);
    if (!Object.keys(fields).length) return state.profile;
    let lastError = null;
    if (typeof API.putProfile === 'function' && !KB.guestMode) {
      try {
        if (!state.profile || state.profile._version === undefined || state.profile._version === null) {
          applyProfile(await API.getProfile());
        }
        const version = state.profile && state.profile._version;
        if (version !== null && version !== undefined) {
          try {
            applyProfile(await API.putProfile(version, fields, null));
            return state.profile;
          } catch (err) {
            if (err && err.code === 'CONFLICT') {
              applyProfile(await API.getProfile());
              applyProfile(await API.putProfile(state.profile._version, fields, null));
              return state.profile;
            }
            throw err;
          }
        }
      } catch (err) {
        lastError = err;
        if (!err || !err.network) throw err;
      }
    }
    if (KB.session && typeof KB.saveProfile === 'function') {
      const cloudPatch = {};
      if (patch.gender !== undefined) cloudPatch.gender = patch.gender;
      if (patch.bio_text !== undefined) cloudPatch.intro = patch.bio_text;
      if (patch.expect_text !== undefined) cloudPatch.expect = patch.expect_text;
      await KB.saveProfile(cloudPatch);
      const next = Object.assign({}, state.profile || {});
      if (patch.gender !== undefined) next.gender = patch.gender;
      if (patch.bio_text !== undefined) next.intro = patch.bio_text;
      if (patch.expect_text !== undefined) next.expect = patch.expect_text;
      state.profile = next;
      return next;
    }
    throw lastError || Object.assign(new Error('资料服务暂时不可用'), { network: true });
  }

  /* ---------- 性别 ---------- */

  function currentBirth() {
    const legacy = state.profile || {};
    if (legacy.birth_date) return legacy.birth_date;
    const fields = RS.data.profile && RS.data.profile.fields;
    const field = fields && fields.birth_date;
    return field && field.status === 'answered' ? field.value : null;
  }

  function genderHtml() {
    const picked = OB.genderDraft === null ? (currentGender() || '') : OB.genderDraft;
    const birth = OB.birthDraft === undefined ? (currentBirth() || '') : OB.birthDraft;
    const option = (value, label) => `<button class="gender-option ${picked === value ? 'selected' : ''}" data-choice="gender" data-ob-gender="${value}" aria-pressed="${picked === value ? 'true' : 'false'}">${D.icon(value, 54)}<span>${label}</span></button>`;
    return `<section class="onboard-page">
      ${D.head('我是', '确认后无法修改，也可以先跳过')}
      <div class="gender-options" data-choice-group>${option('male', '男生')}${option('female', '女生')}</div>
      <div class="form-section" style="margin-top:34px">
        <label class="form-label" for="ob-birth">出生日期</label>
        <input class="input" type="date" id="ob-birth" value="${esc(birth)}" max="2012-12-31" min="1940-01-01" style="width:100%">
        <p class="tiny muted" style="margin-top:8px">只用于计算年龄段，不会展示具体生日。</p>
      </div>
      <div style="margin-top:30px" class="stack-sm">
        <button class="btn btn-primary" id="ob-gender-continue" ${OB.saving ? 'disabled' : ''}>${OB.saving ? '正在保存…' : '确认并继续'}</button>
        <button class="text-link" id="ob-gender-skip" style="width:100%">先跳过</button>
      </div>
    </section>`;
  }

  /* 保存期间页面可能被重渲染（鉴权刷新、loadData 等），旧按钮已从 DOM 移除；
     按 id 找当前挂载的那个，避免 finally 改到脱落节点、界面永远停在「正在保存…」。 */
  function syncSaveButton(id, saving, idleText) {
    const el = document.getElementById(id);
    if (!el) return;
    el.disabled = !!saving;
    el.textContent = saving ? '正在保存…' : idleText;
  }

  async function saveGenderAndContinue(btn) {
    if (OB.saving) return;
    /* 没点过选项时沿用回显的已存性别，避免「看到已选中却提示请选择」 */
    const chosen = OB.genderDraft === null ? (currentGender() || '') : OB.genderDraft;
    if (!chosen) return toast('请先选择性别，或点「先跳过」稍后再填');
    const birthEl = document.getElementById('ob-birth');
    const birth = birthEl ? birthEl.value.trim() : (OB.birthDraft === undefined ? (currentBirth() || '') : OB.birthDraft);
    if (birth && !/^\d{4}-\d{2}-\d{2}$/.test(birth)) return toast('出生日期格式不对，请重新选择');
    const patch = {};
    if (chosen !== currentGender()) patch.gender = chosen;
    if (birth && birth !== (currentBirth() || '')) patch.birth_date = birth;
    if (!Object.keys(patch).length) { openScreen('profile-input'); return; }
    OB.saving = true;
    syncSaveButton('ob-gender-continue', true, '确认并继续');
    try {
      await persistOnboardingProfile(patch);
      toast(patch.birth_date ? '已保存性别和出生日期' : '已保存性别');
      openScreen('profile-input');
    } catch (err) {
      /* 保存成功才进入下一步；失败留在本页重试，或点「先跳过」稍后再填 */
      toastError('保存失败：' + onboardErrText(err), err);
    } finally {
      OB.saving = false;
      syncSaveButton('ob-gender-continue', false, '确认并继续');
    }
  }

  window.ScreenHooks.gender = () => {
    document.querySelectorAll('[data-ob-gender]').forEach(btn => {
      btn.addEventListener('click', () => {
        OB.genderDraft = btn.dataset.obGender;
        document.querySelectorAll('[data-ob-gender]').forEach(other => {
          const on = other === btn;
          if (other.classList && typeof other.classList.toggle === 'function') other.classList.toggle('selected', on);
          if (typeof other.setAttribute === 'function') other.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
      });
    });
    const birthEl = document.getElementById('ob-birth');
    if (birthEl) {
      if (OB.birthDraft !== undefined) birthEl.value = OB.birthDraft;
      birthEl.oninput = () => { OB.birthDraft = birthEl.value; };
    }
    const cont = document.getElementById('ob-gender-continue');
    if (cont) cont.addEventListener('click', () => saveGenderAndContinue(cont));
    document.getElementById('ob-gender-skip')?.addEventListener('click', () => openScreen('profile-input'));
  };

  /* ---------- 关于我 / 我想认识的人（都可留空） ---------- */

  function profileInputHtml() {
    const profile = state.profile || {};
    const bio = OB.bioDraft === undefined ? (profile.intro || '') : OB.bioDraft;
    const expect = OB.expectDraft === undefined ? (profile.expect || '') : OB.expectDraft;
    return `<section style="padding-top:13px">
      <div class="form-section">
        <h1 class="section-title">我想认识的人</h1>
        <textarea class="textarea profile-text" id="ob-expect" maxlength="2000" aria-label="我想认识的人" placeholder="比如：希望遇到愿意沟通、认真对待感情的人（可留空）">${esc(expect)}</textarea>
        <p class="field-count">${expect.length}/2000</p>
      </div>
      <div class="form-section">
        <h2 class="section-title">关于我</h2>
        <textarea class="textarea profile-text" id="ob-bio" maxlength="2000" aria-label="关于我" placeholder="简单介绍一下自己（可留空）">${esc(bio)}</textarea>
        <p class="field-count">${bio.length}/2000</p>
      </div>
      <p class="tiny muted">两项都可以留空，之后在「我的资料」随时补充。</p>
      <div class="profile-footer stack-sm">
        <button class="btn btn-primary" id="ob-profile-continue" ${OB.saving ? 'disabled' : ''}>${OB.saving ? '正在保存…' : '下一步'}</button>
        <button class="text-link" id="ob-profile-skip" style="width:100%">先跳过</button>
      </div>
    </section>`;
  }

  async function saveProfileInputAndContinue(btn) {
    if (OB.saving) return;
    const bioEl = document.getElementById('ob-bio');
    const expectEl = document.getElementById('ob-expect');
    const bio = bioEl ? bioEl.value.trim() : (OB.bioDraft === undefined ? ((state.profile || {}).intro || '') : OB.bioDraft);
    const expect = expectEl ? expectEl.value.trim() : (OB.expectDraft === undefined ? ((state.profile || {}).expect || '') : OB.expectDraft);
    const profile = state.profile || {};
    const patch = {};
    if (bio !== (profile.intro || '')) patch.bio_text = bio;
    if (expect !== (profile.expect || '')) patch.expect_text = expect;
    if (!Object.keys(patch).length) { openScreen('photos'); return; }
    OB.saving = true;
    syncSaveButton('ob-profile-continue', true, '下一步');
    try {
      await persistOnboardingProfile(patch);
      OB.bioDraft = bio;
      OB.expectDraft = expect;
      toast('已保存');
      openScreen('photos');
    } catch (err) {
      /* 保存成功才进入下一步；失败时内容仍在输入框，可重试或点「先跳过」 */
      toastError('保存失败：' + onboardErrText(err), err);
    } finally {
      OB.saving = false;
      syncSaveButton('ob-profile-continue', false, '下一步');
    }
  }

  window.ScreenHooks['profile-input'] = () => {
    const bioEl = document.getElementById('ob-bio');
    const expectEl = document.getElementById('ob-expect');
    if (bioEl) bioEl.oninput = () => { OB.bioDraft = bioEl.value; };
    if (expectEl) expectEl.oninput = () => { OB.expectDraft = expectEl.value; };
    const cont = document.getElementById('ob-profile-continue');
    if (cont) cont.addEventListener('click', () => saveProfileInputAndContinue(cont));
    document.getElementById('ob-profile-skip')?.addEventListener('click', () => openScreen('photos'));
  };

  /* ---------- 头像（复用「我的照片库」的 KB 上传链路） ---------- */

  async function loadOnboardPhotos(force) {
    if (!KB.session || typeof KB.listFiles !== 'function') { OB.photosLoaded = true; return; }
    if (OB.photosLoading || (OB.photosLoaded && !force)) return;
    OB.photosLoading = true;
    try {
      const rows = await KB.listFiles();
      const files = Array.isArray(rows) ? rows : [];
      for (const file of files) {
        try { file._url = await KB.signedUrl(file); } catch (_) { file._url = null; }
      }
      OB.photos = files;
    } catch (err) {
      console.warn('[onboarding photos]', err.message || err);
    } finally {
      OB.photosLoading = false;
      OB.photosLoaded = true;
      if (state.active === 'photos') render();
    }
  }

  function photosHtml() {
    const photos = (OB.photos || []).slice(0, 3);
    const tiles = photos.map((file, index) => `<div class="photo-tile">
        ${file._url ? `<img src="${esc(file._url)}" alt="${esc(file.display_name || '我的照片')}">` : '<span class="tiny muted">已上传</span>'}
        <button class="photo-close" aria-label="删除照片" data-ob-remove-photo="${esc(file.id)}">${D.icon('close', 13)}</button>
        ${index === 0 ? '<span class="photo-caption">首图</span>' : ''}
      </div>`).join('');
    const addTile = `<button class="photo-tile" data-ob-add-photo aria-label="添加照片">${D.icon('plus', 24)}</button>`;
    const placeholders = Array.from({ length: Math.max(0, 3 - photos.length) }, () => addTile).join('');
    const noSession = !KB.session;
    return `${D.head('让相遇更真实', '上传 1–3 张清晰的本人照片（可跳过）')}
      <div class="photo-strip">${tiles}${placeholders}</div>
      <input type="file" id="ob-photo-file" accept="image/jpeg,image/png,image/webp,image/gif" multiple hidden>
      <p class="muted tiny">匹配后，对方可查看你的照片；照片只存在你的云端空间。</p>
      ${noSession ? '<p class="muted tiny">当前登录状态不可用，暂时不能上传，可以稍后在「我的 → 我的照片库」补充。</p>' : ''}
      <div class="photo-ready">${D.icon('check', 16)}${photos.length ? `已上传 ${photos.length} 张照片` : '照片可以稍后补充'}</div>
      <div style="margin-top:35px" class="stack-sm">
        <button class="btn btn-primary" id="ob-photos-continue" ${OB.photoUploading ? 'disabled' : ''}>${OB.photoUploading ? '正在上传…' : (photos.length ? '保存并返回心动' : '先跳过，去心动看看')}</button>
        <button class="text-link" id="ob-photos-skip" style="width:100%">跳过，稍后再传</button>
      </div>`;
  }

  async function uploadOnboardPhotos(event) {
    const input = event && event.target;
    const files = input && input.files ? Array.from(input.files) : [];
    if (input) input.value = '';
    if (!files.length) return;
    if (!KB.session) return toast('请先登录后再上传照片');
    const room = Math.max(0, 3 - (OB.photos || []).length);
    if (!room) return toast('已经有 3 张了，更多照片请在「我的照片库」管理');
    OB.photoUploading = true;
    render();
    try {
      const results = await KB.uploadFiles(files.slice(0, room));
      const uploaded = results.filter(result => result.ok).length;
      const failed = results.find(result => result.error);
      OB.photosLoaded = false;
      await loadOnboardPhotos(true);
      if (uploaded) toast(`已上传 ${uploaded} 张`);
      if (failed) toastError(failed.name + '：' + failed.error);
    } catch (err) {
      toastError('上传失败：' + (err.message || '请重试'), err);
    } finally {
      OB.photoUploading = false;
      if (state.active === 'photos') render();
    }
  }

  async function removeOnboardPhoto(id) {
    const target = (OB.photos || []).find(file => String(file.id) === String(id));
    if (!target) return;
    if (typeof confirm === 'function' && !confirm('确定删除这张照片？')) return;
    try {
      await KB.deleteFile(target);
      OB.photos = (OB.photos || []).filter(file => String(file.id) !== String(id));
      OB.photosLoaded = false;
      await loadOnboardPhotos(true);
      toast('已删除');
    } catch (err) {
      toastError('删除失败：' + (err.message || '请重试'), err);
    }
  }

  function finishOnboarding() {
    /* 走到头像步的「完成/跳过」都算引导做过一次：写标记，之后登录不再弹 */
    markOnboarded();
    RS.status.home = 'idle';
    RS.error.home = null;
    openScreen('home');
  }

  window.ScreenHooks.photos = () => {
    if (!OB.photosLoaded) loadOnboardPhotos(false).catch(err => console.warn('[onboarding photos]', err.message || err));
    const input = document.getElementById('ob-photo-file');
    if (input) input.addEventListener('change', uploadOnboardPhotos);
    document.querySelectorAll('[data-ob-add-photo]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!KB.session) return toast('请先登录后再上传照片');
        const picker = document.getElementById('ob-photo-file');
        if (picker) picker.click();
      });
    });
    document.querySelectorAll('[data-ob-remove-photo]').forEach(btn => {
      btn.addEventListener('click', () => removeOnboardPhoto(btn.dataset.obRemovePhoto));
    });
    document.getElementById('ob-photos-continue')?.addEventListener('click', finishOnboarding);
    document.getElementById('ob-photos-skip')?.addEventListener('click', finishOnboarding);
  };

  /* ---------- 我的：真实资料 + 账号操作 ---------- */

  function toLegacyProfile(profile) {
    const fields = (profile && profile.fields) || {};
    const value = key => {
      const field = fields[key];
      return field && field.status === 'answered' && field.value !== undefined ? field.value : null;
    };
    return {
      display_name: value('display_name'),
      gender: value('gender'),
      birth_date: value('birth_date'),
      city: value('city'),
      height_cm: value('height_cm'),
      education_level: value('education_level'),
      occupation: value('occupation'),
      relationship_status: value('relationship_status') || [],
      wants_kids: value('wants_kids'),
      gender_preference: value('gender_preference') || [],
      tags: (profile && profile.tags) || [],
      intro: value('bio_text') || '',
      expect: value('expect_text') || '',
      onboarding_completed: !!(profile && profile.onboardingCompleted),
      _version: profile ? profile.version : null,
      _admission: (profile && profile.admission) || null,
      _derived: (profile && profile.derived) || {},
      _raw: profile || null
    };
  }

  function applyProfile(profile) {
    RS.data.profile = profile;
    state.profile = toLegacyProfile(profile);
  }

  function legacyToFields(patch) {
    const fields = {};
    const put = (key, value) => {
      if (value === undefined) return;
      if (value === null || value === '' || (Array.isArray(value) && !value.length)) {
        /* 文本与标签类字段允许清空；其余字段不传，避免误清 */
        if (key === 'bio_text' || key === 'expect_text') fields[key] = { status: 'unknown' };
        return;
      }
      fields[key] = { status: 'answered', value };
    };
    if ('display_name' in patch) put('display_name', patch.display_name);
    if ('gender' in patch) put('gender', patch.gender);
    if ('birth_date' in patch) put('birth_date', patch.birth_date);
    if ('city' in patch) put('city', patch.city);
    if ('height_cm' in patch) put('height_cm', patch.height_cm);
    if ('education_level' in patch) put('education_level', patch.education_level);
    if ('occupation' in patch) put('occupation', patch.occupation);
    if ('relationship_status' in patch) put('relationship_status', patch.relationship_status);
    if ('wants_kids' in patch) put('wants_kids', patch.wants_kids);
    if ('gender_preference' in patch) put('gender_preference', patch.gender_preference);
    if ('bio_text' in patch) put('bio_text', patch.bio_text);
    if ('expect_text' in patch) put('expect_text', patch.expect_text);
    if ('intro' in patch) put('bio_text', patch.intro);
    if ('expect' in patch) put('expect_text', patch.expect);
    return fields;
  }

  async function saveProfile(patch) {
    const current = state.profile || {};
    const version = current._version;
    if (version === null || version === undefined) throw new Error('资料版本未知，请先刷新页面');
    const tags = 'tags' in patch ? patch.tags : current.tags;
    try {
      const profile = await API.putProfile(version, legacyToFields(patch), tags);
      applyProfile(profile);
      return state.profile;
    } catch (err) {
      if (err.code === 'CONFLICT') {
        toast('资料已在别处更新，正在刷新…');
        const fresh = await API.getProfile();
        applyProfile(fresh);
        throw new Error('资料已在别处更新，请确认最新内容后重新保存');
      }
      throw new Error(errText(err));
    }
  }

  window.ProfileSaver = { save: saveProfile };

  window.ProfileExtrasHtml = () => {
    const profile = RS.data.profile;
    const admission = profile && profile.admission;
    const version = profile ? profile.version : (state.profile && state.profile._version);
    return `<div class="soft-card stack-sm" style="margin-bottom:4px">
      <div class="row between"><strong class="small">资料状态</strong><span class="tag">${profile && profile.onboardingCompleted ? '已收集' : '收集中'}</span></div>
      <p class="tiny muted">版本 v${esc(version ?? '-')}${admission ? ` · ${admission.eligible ? '可入池' : esc(FL.admissionText(admission.reason, admission.message, admission))}` : ''}</p>
      <button class="btn btn-soft btn-sm" data-go="onboard-chat">对话式补充资料</button>
      <button class="btn btn-soft btn-sm" data-go="notifications">我的通知</button>
      <button class="btn btn-soft btn-sm" data-go="safety">安全中心</button>
    </div>`;
  };

  window.ProfileExtrasMount = () => {
    const side = document.querySelector('.profile-col-side');
    if (!side) return;
    const existing = document.getElementById('me-delete-account');
    const btn = existing || document.createElement('button');
    if (!existing) {
      btn.className = 'btn btn-ghost';
      btn.id = 'me-delete-account';
      btn.style.marginTop = '10px';
      btn.textContent = '删除账号';
      side.appendChild(btn);
    }
    btn.onclick = async () => {
      const answer = prompt('删除账号会进入 30 天待清理状态。请输入 DELETE 确认：');
      if (answer === null) return;
      if (answer !== 'DELETE') return toast('未确认，已取消');
      btn.disabled = true;
      try {
        const result = await API.deleteMe('用户在前端发起删除');
        toast(`已提交删除申请，${result && result.purgeAfter ? fmtDate(result.purgeAfter) : '30 天后'}清理`);
        try { await KB.signOut(); } catch (_) {}
        RS.data = {};
        window.renderAuth();
      } catch (err) {
        toastError('删除失败：' + errText(err), err);
        btn.disabled = false;
      }
    };
  };

  /* ---------- 启动 ---------- */

  async function bootstrap() {
    /* 每次登录/启动都清掉上一位用户留下的引导草稿与照片缓存 */
    resetOnboardingState();
    let me;
    try {
      me = await API.me();
    } catch (err) {
      if (err.status === 401) return { error: err };
      if (err.network) {
        console.warn('[real-flow] 网络不可用，进入离线态', err.message);
        state.banner = null;
        RS.status.home = 'offline';
        RS.status.profile = 'offline';
        state.profile = state.profile || {};
        return { entry: 'home', offline: true, error: err };
      }
      console.warn('[real-flow] 无法读取账号信息', err.message);
      state.banner = null;
      RS.status.home = 'error';
      RS.error.home = err;
      return { entry: 'home', error: err };
    }
    RS.data.me = me;
    /* 授权不在启动时静默代签：资料确认页有显式勾选，缺授权时页面给「同意并继续」 */
    try {
      const profile = await API.getProfile();
      applyProfile(profile);
    } catch (err) {
      if (err.status === 401) return { error: err };
      console.warn('[profile]', err.code || err.message);
      RS.error.profile = err;
      RS.status.profile = err.network ? 'offline' : 'error';
    }
    RS.status.home = 'idle';
    /* 登录/注册后的落点：引导只需完成一次，做过就不再弹。
       完成判定 = localStorage 有 dating.onboarded 标记，或资料里已有 gender
       （视为已完成，顺手补写标记）；两者都没有才进「我是」开始引导。 */
    const onboarded = isOnboarded() || hasAnsweredGender();
    if (onboarded) markOnboarded();
    return { entry: onboarded ? 'home' : 'gender' };
  }

  /* ---------- 注册页面与挂载 ---------- */

  const SCREEN_HTML = {
    home: homeHtml,
    matching: matchingHtml,
    recommendation: recommendationHtml,
    'match-detail': recommendationHtml,
    dialogue: dialogueHtml,
    waiting: progressHtml,
    'female-ready': progressHtml,
    'male-waiting': progressHtml,
    'date-edit': dateEditHtml,
    'date-success': () => dateScreenHtml('success'),
    'date-sent': dateSentHtml,
    'date-pick': datePickHtml,
    'date-confirmed': () => dateScreenHtml('detail'),
    'date-today': () => dateScreenHtml('detail'),
    'date-attending': () => dateScreenHtml('detail'),
    'date-history': () => dateScreenHtml('detail'),
    dates: () => datesListHtml('upcoming'),
    'dates-empty': () => datesListHtml('upcoming'),
    'dates-done': () => datesListHtml('completed'),
    'dates-cancelled': () => datesListHtml('cancelled'),
    records: recordsHtml,
    'records-empty': recordsHtml,
    'declined-detail': recommendationHtml,
    feedback: () => feedbackFormHtml(true),
    'feedback-no': () => feedbackFormHtml(false),
    'feedback-saved': feedbackSavedHtml,
    'feedback-list': feedbackListHtml,
    notifications: notificationsHtml,
    'agent-profile': agentProfileHtml,
    'agent-threads': agentThreadsHtml,
    'agent-thread': agentThreadHtml,
    safety: safetyHtml,
    'onboard-chat': onboardHtml,
    gender: genderHtml,
    'profile-input': profileInputHtml,
    photos: photosHtml
  };

  Object.keys(SCREEN_HTML).forEach(id => {
    const screen = (window.SCREENS || []).find(s => s.id === id);
    if (screen) screen.html = SCREEN_HTML[id];
  });

  /* 新增页面：通知、安全中心、对话式 AI 分身建档 */
  if (!(window.SCREENS || []).some(s => s.id === 'notifications')) {
    window.SCREENS.push({ id: 'notifications', group: 'account', title: '通知', route: 'notifications', nav: '通知', back: true, tab: null, html: notificationsHtml });
  }
  if (!(window.SCREENS || []).some(s => s.id === 'safety')) {
    window.SCREENS.push({ id: 'safety', group: 'account', title: '安全中心', route: 'safety', nav: '安全中心', back: true, tab: null, html: safetyHtml });
  }
  if (!(window.SCREENS || []).some(s => s.id === 'agent-profile')) {
    window.SCREENS.push({ id: 'agent-profile', group: 'account', title: '我的分身', route: 'agent-profile', nav: '我的分身', back: true, tab: null, html: agentProfileHtml });
  }
  if (!(window.SCREENS || []).some(s => s.id === 'agent-threads')) {
    window.SCREENS.push({ id: 'agent-threads', group: 'account', title: '对话记录', route: 'agent-threads', nav: '对话记录', back: true, tab: null, html: agentThreadsHtml });
  }
  if (!(window.SCREENS || []).some(s => s.id === 'agent-thread')) {
    window.SCREENS.push({ id: 'agent-thread', group: 'account', title: '和分身的对话', route: 'agent-thread', nav: '和分身的对话', back: true, tab: null, html: agentThreadHtml });
  }
  if (!(window.SCREENS || []).some(s => s.id === 'onboard-chat')) {
    window.SCREENS.push({ id: 'onboard-chat', group: 'onboarding', title: 'AI 分身', route: 'onboard-chat', nav: 'AI 分身', back: true, tab: null, html: onboardHtml });
  }
  /* 已在产品 API 上有真实实现的页面，去掉「演示数据」角标 */
  Object.keys(SCREEN_HTML).forEach(id => window.REAL_SCREENS.add(id));
  MOCK_ONLY.forEach(id => window.REAL_SCREENS.delete(id));

  /* 资料保存改走 PUT /api/profile（乐观锁），不再直写 p1_profiles */
  if (window.ProfileForm) {
    window.ProfileForm.submit = async () => {
      const form = window.ProfileForm.readForm();
      return saveProfile(form);
    };
  }

  /* 401：游客态弹登录（用户主动触发），已登录过期先清会话再弹登录。
     例外：AI 分身对话页内不自动跳登录，否则用户正聊着就被弹走；
     这一页把 401 显示成行内提示，跳转由用户点击「重新登录」决定。 */
  window.onApiUnauthorized = async error => {
    if (state.active === 'onboard-chat') {
      const reason = error || { code: 'AUTH_REQUIRED', status: 401, message: '业务服务暂时无法验证登录状态' };
      logChatError('onboard', reason, '401 未自动跳转，改为行内提示');
      onboardState().error = reason;
      render();
      return;
    }
    const guest = KB.guestMode;
    toast(guest ? '请先登录或注册' : '登录已过期，请重新登录');
    if (!guest) { try { await KB.signOut(); } catch (_) {} }
    try { window.renderAuth(guest ? '' : '登录已过期，请重新登录。'); } catch (_) {}
  };
  window.addEventListener('api:unauthorized', () => window.onApiUnauthorized());

  /* 横幅动作：重新连接 */
  window.RealFlow = {
    bootstrap,
    /* 游客态启动：不调任何 API，直接把各页设为 idle，让页面渲染空态占位 */
    bootstrapGuest() {
      RS.status.home = 'idle';
      RS.status.profile = 'idle';
      RS.status.matching = 'idle';
      RS.status.datesUpcoming = 'idle';
      RS.status.feedbackList = 'idle';
    },
    /* 横幅上的「重新连接」：清掉缓存状态后重试当前页对应的数据 */
    onBannerAction: async () => {
      setBanner(null);
      RS.status = {};
      RS.error = {};
      if (state.active === 'login') return;
      const res = await load('home', FETCHERS.home, { force: true });
      if (res && !res.ok && res.error && res.error.network) {
        setBanner(res.error.timeout ? '请求超时：已切换到演示数据' : '仍然连接不上服务：已切换到演示数据', 'warn', '重新连接');
        if (state.banner) state.banner.sticky = true;
        RS.status.home = 'offline';
        render();
      } else if (res && res.ok) {
        toast('已重新连接');
      }
    }
  };

  /* 供调试查看 */
  window.RealFlow.state = RS;
  window.RealFlow.api = API;
})();
