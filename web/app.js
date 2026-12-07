/* 独立 APP：演示钥匙/真实登录 + 完整「千寻」页面 + 我的知识库 + AI 知识边界 demo */
const ICON = window.D.icon.bind(window.D);

/* ---------- 运行模式 ----------
 * cloud（默认）：Supabase 会话 + 产品 API；
 * dev：?dev=1 或 window.DEV_USER_ID，走 x-dev-user-id（仅本地回环），不需要 Supabase；
 * demo：?demo=1，或没配 Supabase 时手动进入，只渲染原型演示页面，不发任何请求。
 * 目的：Supabase CDN 卡住 / API 未启动 / 未配置时仍能看到完整页面与明确提示，不白屏。 */
const APP_PARAMS = (() => { try { return new URLSearchParams(location.search); } catch (_) { return new URLSearchParams(''); } })();
function resolveDevUserId() {
  if (window.DEV_USER_ID) return String(window.DEV_USER_ID);
  if (APP_PARAMS.get('dev') !== '1') return null;
  let id = null;
  try { id = localStorage.getItem('match.devUserId'); } catch (_) { id = null; }
  if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    /* 裸 HTTP 下 crypto.randomUUID 不存在，优先用 KB 里带 getRandomValues 兜底的实现 */
    try {
      id = window.KB && typeof window.KB.uniqueId === 'function' ? window.KB.uniqueId() : crypto.randomUUID();
    } catch (_) { id = '11111111-1111-4111-8111-111111111111'; }
    try { localStorage.setItem('match.devUserId', id); } catch (_) {}
  }
  return id;
}
const DEV_ID = resolveDevUserId();
if (DEV_ID) window.DEV_USER_ID = DEV_ID;
window.APP_MODE = DEV_ID ? 'dev' : (APP_PARAMS.get('demo') === '1' ? 'demo' : 'cloud');

/* 登录/注册请求超时保护：Supabase 地址不可达时不能把按钮永久卡在「登录中」 */
function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message || '请求超时，请检查网络后重试')), ms))
  ]);
}

const state = {
  profile: null,
  files: [],
  qa: [],
  search: '',
  demo: { step: 0 },
  active: 'home',
  history: [],
  /* 真实接口层的页面级提示（离线/错误），由 real-flow.js 写入 */
  banner: null
};

window.PREVIEW_FEEDBACK_MET = true;
window.PREVIEW_VIEWER_ROLE = 'female';
window.PREVIEW_FEEDBACK_DATE = '';

/* 对方 AI 的问题库。每道题带一组关键词，检索真的在资料 + 补充问答里做 */
const DEMO_QUESTIONS = [
  { q: '你平时周末一般喜欢做什么？', keys: ['散步', '展览', '探店', '周末'] },
  { q: '你希望对方是什么状态？', keys: ['上海', '沟通', '认真'] },
  { q: '你能接受对方养宠物吗？', keys: ['宠物', '养猫', '养狗', '猫', '狗'] }
];
function searchKnowledge(question) {
  const item = DEMO_QUESTIONS.find(x => x.q === question);
  if (!item) return { hit: false, matched: [] };
  const corpus = [
    state.profile?.intro || '',
    state.profile?.expect || '',
    ...state.qa.map(x => x.answer)
  ].join('\n');
  const matched = item.keys.filter(k => corpus.includes(k));
  return { hit: matched.length > 0, matched };
}

const appEl = document.getElementById('app');
ProfileForm.toast = toast;
KB.onIdentityChange = () => {
  /* 登录/退出不再整页刷新：刷新会中断登录请求、闪回登录页。
     交给 boot()/renderAuth() 平滑切换；登录表单提交期间由表单自己 boot()。 */
  if (window.__authSubmitting) return;
  if (document.querySelector('.auth-shell')) return;
  if (window.KB && window.KB.session) boot();
  else if (!window.DEMO_MODE) renderAuth();
};
/* 邮件「重置密码」链接：SDK 从 hash 换出 recovery 会话后触发，
   显示「设置新密码」落地页，而不是当成普通登录直接进应用。 */
KB.onRecovery = () => {
  renderRecovery();
};
const navTabs = [
  ['home', '心动', 'heart'], ['dates', '约会', 'calendar'],
  ['records', '记录', 'message'], ['me', '我的', 'person']
];

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtSize(n) {
  if (!n) return '0 B';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}
/* detail 传入时视为「错误提示」：右侧带“反馈给运维”，停留时间也拉长，方便用户点。 */
function toast(text, detail) {
  document.querySelector('.toast')?.remove();
  const node = document.createElement('div');
  node.className = 'toast';
  node.textContent = text;
  if (detail && window.OpsFeedback) {
    node.insertAdjacentHTML('beforeend', ' ' + window.OpsFeedback.link('反馈给运维', Object.assign({ errorText: text }, detail)));
  }
  document.body.appendChild(node);
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => node.remove(), detail ? 8000 : 2400);
}
function toastError(text, detail) { toast(text, Object.assign({}, detail || {})); }
window.toastError = toastError;
/* 错误对象 → 反馈上下文（带上 requestId/code，运维接单后能直接定位） */
function errDetail(err) {
  const e = err || {};
  return { errorText: e.message || String(e), requestId: e.requestId || null, code: e.code || null, status: e.status || null };
}
/* 表单/页面内联报错：文案旁挂「反馈给运维」，和 toast 行为保持一致 */
function setStatus(node, text, detail) {
  if (!node) return;
  node.textContent = text;
  if (detail && window.OpsFeedback) {
    node.insertAdjacentHTML('beforeend', ' ' + window.OpsFeedback.link('反馈给运维', Object.assign({ errorText: text }, detail)));
  }
}

/* 站点骨架：手机端 = 吸顶标题栏 + 整页滚动 + 固定底部标签栏；桌面端 = 左侧导航 + 右侧内容。
 * 保留 .phone / .phone-content / .phone-tabs 这些类名，是为了让各页面已有的
 * `.phone[data-screen="x"] > .phone-content` 样式继续生效；真正的布局由 layout.css 覆盖。 */
function shell(s) {
  const tabs = navTabs.map(([id, label, icon]) =>
    `<button class="tab-item ${s.tab === id ? 'active' : ''}" data-go="${id}">${ICON(icon, 23)}<span>${label}</span></button>`
  ).join('');
  const title = s.nav || s.title || '';
  const demoTag = isMockScreen(s.id) ? `<span class="demo-flag" title="此页为设计稿复刻，人物与对话均为样例数据，未接入后端">演示数据</span>` : '';
  const banner = state.banner
    ? `<div class="real-banner ${esc(state.banner.kind || '')}" role="status">${esc(state.banner.text)}${state.banner.action ? ` <button class="text-link" data-banner-action>${esc(state.banner.action)}</button>` : ''}</div>`
    : '';
  const KB = window.KB || {};
  return `<div class="phone site-shell ${s.tab ? 'has-tab' : 'no-tab'}" data-screen="${s.id}">
    <aside class="site-side">
      <div class="side-brand">千寻</div>
      <nav class="phone-tabs" aria-label="主导航">${tabs}</nav>
      <div class="side-foot">${esc(KB.displayName())}</div>
    </aside>
    <div class="site-main">
      <header class="site-topbar">${s.back ? `<button class="back-button" data-back aria-label="返回">${ICON('back', 21)}</button>` : ''}<span class="nav-title">${esc(title)}</span>${demoTag}</header>
      <main class="phone-content ${s.id === 'login' ? 'login-content' : ''}">${banner}${s.html()}</main>
    </div>
  </div>`;
}

/* ---------- 登录页：登录/注册 × 手机号/邮箱 ---------- */

/* 邮件「重置密码」落地页：用户点链接进来，SDK 已换出 recovery 会话，
   这里让用户设置一次新密码（supabase.auth.updateUser({password})）。 */
function renderRecovery() {
  appEl.innerHTML = `<div class="phone site-shell auth-shell no-tab" data-screen="auth">
    <div class="site-main">
    <main class="phone-content auth-content"><div class="auth-wrap">
      <div class="auth-brand">千寻</div><h2 class="auth-title" id="auth-heading">设置新密码</h2>
      <p class="auth-sub">这是重置密码邮件里的安全链接，请为账号设置一个新密码。</p>
      <div id="auth-recovery-status" class="auth-notice" role="status" aria-live="polite"></div>
      <form id="auth-recovery-form" class="stack">
        <div><label class="field-label" for="auth-recovery-pass">新密码</label><input class="field" id="auth-recovery-pass" type="password" autocomplete="new-password" minlength="8" required></div>
        <div><label class="field-label" for="auth-recovery-pass2">再输入一次</label><input class="field" id="auth-recovery-pass2" type="password" autocomplete="new-password" minlength="8" required></div>
        <button class="btn btn-primary" id="auth-recovery-submit" type="submit">更新密码</button>
      </form>
      <p class="auth-note" id="auth-recovery-status2" role="status" aria-live="polite"></p>
    </div></main>
    </div>
  </div>`;
  const status = document.getElementById('auth-recovery-status');
  const submit = document.getElementById('auth-recovery-submit');
  const pass1 = document.getElementById('auth-recovery-pass');
  const pass2 = document.getElementById('auth-recovery-pass2');
  document.getElementById('auth-recovery-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (pass1.value.length < 8) {
      status.textContent = '新密码至少 8 位。';
      return;
    }
    if (pass1.value !== pass2.value) {
      status.textContent = '两次输入的密码不一致。';
      return;
    }
    submit.disabled = true;
    status.textContent = '正在更新…';
    try {
      const result = await withTimeout(KB.updatePassword(pass1.value), 15000, '更新超时，请重试');
      if (result && result.error) {
        setStatus(status, result.error.message || '更新失败，请重试', errDetail(result.error));
        submit.disabled = false;
        return;
      }
      /* 改密成功后 recovery 会话会落地为正常登录会话，正常进应用。 */
      window.KB.handlingRecovery = false;
      status.textContent = '密码已更新';
      boot();
    } catch (error) {
      setStatus(status, (error && error.message) || '更新失败，请重试', errDetail(error));
      submit.disabled = false;
    }
  });
}

/* 邮件「重置密码」链接失效落地（token 过期/已用过）：给出重新发送入口，不再静默进首页。 */
function renderRecoveryError() {
  /* 清掉 URL 上的 error hash，避免 SDK 初始化时再处理一次。 */
  try { history.replaceState(null, '', location.pathname + location.search); } catch (_) {}
  appEl.innerHTML = `<div class="phone site-shell auth-shell no-tab" data-screen="auth">
    <div class="site-main">
    <main class="phone-content auth-content"><div class="auth-wrap">
      <div class="auth-brand">千寻</div><h2 class="auth-title" id="auth-heading">重置链接已失效</h2>
      <p class="auth-sub">邮件里的重置链接已过期或已被使用（每个链接只能用一次）。重新发送一封新邮件即可。</p>
      <div id="auth-recovery-err-status" class="auth-notice" role="status" aria-live="polite"></div>
      <form id="auth-recovery-err-form" class="stack">
        <div><label class="field-label" for="auth-recovery-err-email">注册邮箱</label><input class="field" id="auth-recovery-err-email" type="email" autocomplete="email" required></div>
        <button class="btn btn-primary" id="auth-recovery-err-submit" type="submit">重新发送重置邮件</button>
        <p class="auth-forgot-status muted">如无邮件，请查看垃圾邮件箱。</p>
      </form>
      <p class="auth-note" id="auth-recovery-err-note" role="status" aria-live="polite"></p>
      <p class="auth-forgot-row"><button class="text-link" id="auth-recovery-err-back" type="button">返回</button></p>
    </div></main>
    </div>
  </div>`;
  const status = document.getElementById('auth-recovery-err-status');
  const submit = document.getElementById('auth-recovery-err-submit');
  document.getElementById('auth-recovery-err-form').addEventListener('submit', async event => {
    event.preventDefault();
    const email = String(document.getElementById('auth-recovery-err-email').value || '').trim();
    if (!email) { status.textContent = '请输入邮箱地址。'; return; }
    submit.disabled = true;
    status.textContent = '正在发送…';
    try {
      const result = await withTimeout(KB.resetPassword(email), 15000, '发送超时，请检查网络后重试');
      if (result && result.error) { setStatus(status, result.error.message || '发送失败，请稍后重试。', errDetail(result.error)); return; }
      status.textContent = '如果这个邮箱注册过，新邮件已发送，请查收（注意垃圾箱）。';
    } catch (error) {
      setStatus(status, (error && error.message) || '发送失败，请稍后重试。', errDetail(error));
    } finally {
      submit.disabled = false;
    }
  });
  document.getElementById('auth-recovery-err-back').addEventListener('click', () => boot());
}

function renderAuth(initialStatus) {
  /* 登录页封禁：已登录（有 session）时不允许再回到登录页，直接进应用。
     退出登录会先清空 session 再调用本函数，因此不会误伤。 */
  if (window.KB && window.KB.session) {
    console.info('[auth] 已登录，跳过登录页');
    boot();
    return;
  }
  let mode = 'login';
  appEl.innerHTML = `<div class="phone site-shell auth-shell no-tab" data-screen="auth">
    <div class="site-main">
    <main class="phone-content auth-content"><div class="auth-wrap">
      <div class="auth-brand">千寻</div><h2 class="auth-title" id="auth-heading">登录后使用你的分身</h2>
      <p class="auth-sub">使用邮箱和密码登录</p>
      <div id="auth-notice" class="auth-notice" role="status" aria-live="polite"></div>
      <div class="auth-switch" id="auth-switch"><button class="auth-tab active" id="auth-mode-login" type="button">登录</button><button class="auth-tab" id="auth-mode-register" type="button">注册</button></div>
      <form id="auth-form" class="stack">
        <div><label class="field-label" for="auth-account">邮箱</label><input class="field" id="auth-account" type="email" autocomplete="email" required></div>
        <div><label class="field-label" for="auth-pass">密码</label><input class="field" id="auth-pass" type="password" autocomplete="current-password" minlength="6" required></div>
        <button class="btn btn-primary" id="auth-submit" type="submit">登录</button>
      </form>
      <p class="auth-forgot-row" id="auth-forgot-row"><button class="text-link" id="auth-forgot" type="button">忘记密码？</button></p>
      <form id="auth-forgot-form" class="stack" hidden>
        <div><label class="field-label" for="auth-forgot-email">注册邮箱</label><input class="field" id="auth-forgot-email" type="email" autocomplete="email" required></div>
        <button class="btn btn-primary" id="auth-forgot-submit" type="submit">发送重置邮件</button>
        <p class="auth-forgot-status muted">如无邮件，请查看垃圾邮件箱。</p>
        <p class="auth-forgot-status" id="auth-forgot-status" role="status" aria-live="polite"></p>
        <button class="text-link" id="auth-forgot-back" type="button">返回登录</button>
      </form>
      <p class="auth-note" id="auth-status" role="status" aria-live="polite"></p>
      <p class="auth-note" style="margin-top:14px"><button class="text-link" id="auth-demo" type="button">浏览演示页面（user@example.com / 123456）</button></p>
    </div></main>
    </div>
  </div>`;
  const login = document.getElementById('auth-mode-login');
  const register = document.getElementById('auth-mode-register');
  const submit = document.getElementById('auth-submit');
  const status = document.getElementById('auth-status');
  const notice = document.getElementById('auth-notice');
  const demoButton = '<button class="btn btn-outline btn-sm" id="auth-demo" type="button">浏览演示页面</button>';
  const retryButton = '<button class="btn btn-soft btn-sm" id="auth-sdk-retry" type="button">重试加载登录服务</button>';
  window.__i18n?.applyLanguage?.();
  function showNotice(kind, text, actions) {
    if (!notice) return;
    notice.className = 'auth-notice notice ' + (kind || 'warn');
    notice.innerHTML = `<p>${esc(text)}</p>${actions ? `<div class="auth-notice-actions">${actions}</div>` : ''}`;
    document.getElementById('auth-demo')?.addEventListener('click', () => enterDemoMode());
    document.getElementById('auth-sdk-retry')?.addEventListener('click', async event => {
      event.target.disabled = true;
      event.target.textContent = '正在重试…';
      await KB.reloadSdk();
      renderAuth();
    });
  }
  function authNotice() {
    if (!KB.configured) {
      showNotice('warn', '登录服务未配置，暂时无法登录。可以先浏览演示页面。', demoButton);
      console.warn('[auth] Supabase 未配置');
      return;
    }
    const state = KB.sdkState ? KB.sdkState() : 'unknown';
    if (state === 'failed') {
      showNotice('warn', '登录服务加载失败，登录暂时不可用。可重试，或先浏览演示页面。', retryButton + demoButton);
      console.warn('[auth] Supabase SDK 加载失败');
      return;
    }
    /* loading / idle / ready / unknown：前台不显示任何横幅，只有失败才提示
       SDK 加载中时按钮会短暂 disabled（submit.disabled=true），用户自己能感知到 loading */
  }
  function selectMode(next) {
    mode = next;
    login.classList.toggle('active', mode === 'login');
    register.classList.toggle('active', mode === 'register');
    document.getElementById('auth-heading').textContent = mode === 'login' ? '登录后使用你的分身' : '创建账号';
    document.getElementById('auth-pass').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
    submit.textContent = mode === 'login' ? '登录' : '注册';
    status.textContent = '';
  }
  login.onclick = () => selectMode('login');
  register.onclick = () => selectMode('register');
  /* 注册后需要邮箱确认：明确告知 + 给一个可操作的重发按钮（不自动轮询）。 */
  function showConfirmNotice(email, text) {
    status.innerHTML = `<span>${esc(text)}</span> <button class="text-link" id="auth-resend" type="button">重新发送确认邮件</button> <span class="tiny muted">如无邮件，请查看垃圾邮件箱。</span>`;
    const resend = document.getElementById('auth-resend');
    if (!resend) return;
    resend.addEventListener('click', async event => {
      const button = event && event.target ? event.target : resend;
      if (button) button.disabled = true;
      try {
        const sent = await KB.resendConfirmation(email);
        if (sent && sent.error) toastError(sent.error.message || '发送失败，请稍后重试', errDetail(sent.error));
        else toast('已重新发送');
      } catch (resendErr) {
        toastError('发送失败，请稍后重试', errDetail(resendErr));
      } finally {
        if (button) button.disabled = false;
      }
    });
  }
  /* 模式 B：读一次公开配置，决定注册成功后是否由后端自动确认邮箱。 */
  async function authAutoConfirmEnabled() {
    try {
      if (!window.API || typeof window.API.config !== 'function') return false;
      const config = await withTimeout(window.API.config(), 8000, '读取配置超时');
      return Boolean(config && config.auth && config.auth.autoConfirm === true);
    } catch (_) {
      return false;
    }
  }
  /* 注册邮箱域名预检：策略来自 /api/auth/email-policy（数据库白名单）；取不到时不拦，交给服务端兜底。 */
  let emailPolicyPromise = null;
  function loadEmailPolicy() {
    if (!emailPolicyPromise) {
      emailPolicyPromise = (async () => {
        try {
          var base = (window.API && window.API.base) || window.DATING_API_BASE || '';
          var res = await fetch(String(base).replace(/\/+$/, '') + '/api/auth/email-policy', { headers: { Accept: 'application/json' } });
          if (!res.ok) return null;
          var body = await res.json();
          var domains = body && body.data && body.data.domains;
          return Array.isArray(domains) && domains.length ? domains : null;
        } catch (_) {
          return null;
        }
      })();
    }
    return emailPolicyPromise;
  }
  async function emailAllowed(raw) {
    var match = /^[^s@]+@([^s@]+)$/.exec(String(raw || '').trim());
    if (!match) return true; /* 格式问题交给 input[type=email] 与后端 */
    var domains = await loadEmailPolicy();
    if (!domains) return true;
    return domains.indexOf(match[1].toLowerCase()) !== -1;
  }
  document.getElementById('auth-form').onsubmit = async event => {
    event.preventDefault();
    if (!KB.configured) {
      status.textContent = '未配置 Supabase，无法登录；可以点上方「浏览演示页面」。';
      return;
    }
    submit.disabled = true;
    window.__authSubmitting = true;
    status.textContent = '正在连接登录服务…';
    try {
      const ready = await withTimeout(KB.ready(), 8000, '登录服务加载超时');
      if (!ready) {
        setStatus(status, '登录服务加载失败，请检查网络后点「重试加载登录服务」。', { code: 'SDK_LOAD_FAILED' });
        authNotice();
        return;
      }
      const email = document.getElementById('auth-account').value.trim();
      const password = document.getElementById('auth-pass').value;
      if (mode === 'register' && !(await emailAllowed(email))) {
        setStatus(status, '暂时只支持主流邮箱注册（如 QQ、163、Gmail、Outlook、iCloud）。请更换邮箱后再试。', { code: 'EMAIL_DOMAIN_BLOCKED' });
        submit.disabled = false;
        window.__authSubmitting = false;
        return;
      }
      let result = await withTimeout(
        mode === 'login' ? KB.signInWithPassword(email, password) : KB.signUp(email, password),
        15000,
        '登录请求超时，请检查 Supabase 地址和网络'
      );
      if (result.error) {
        if (result.needsConfirmation) {
          showConfirmNotice(email, '这个邮箱还没完成确认，请查收确认邮件');
          return;
        }
        setStatus(status, result.error.message || '请求失败，请重试', errDetail(result.error));
        return;
      }
      if (result.needsConfirmation) {
        if (mode === 'register' && await authAutoConfirmEnabled()) {
          /* 模式 B：注册拿不到 session，先让后端标记已确认，再自动登录。 */
          const userId = (result.user && result.user.id)
            || (result.data && result.data.user && result.data.user.id)
            || null;
          if (!userId) {
            setStatus(status, '注册成功，但账号确认失败，请稍后直接登录。', { code: 'SIGNUP_CONFIRM_FAILED' });
            return;
          }
          try {
            await withTimeout(window.API.confirmSignup(userId), 15000, '账号确认超时，请稍后重试');
          } catch (_) {
            setStatus(status, '注册成功，但账号确认失败，请稍后直接登录。', { code: 'SIGNUP_CONFIRM_FAILED' });
            return;
          }
          result = await withTimeout(
            KB.signInWithPassword(email, password),
            15000,
            '登录请求超时，请稍后重试'
          );
          if (result.error) {
            if (result.needsConfirmation) showConfirmNotice(email, '邮箱还没完成确认，请查收确认邮件');
            else setStatus(status, result.error.message || '登录失败，请重试', errDetail(result.error));
            return;
          }
        } else {
          showConfirmNotice(email, `确认邮件已发送到 ${email}，请点邮件里的链接完成注册`);
          return;
        }
      }
      status.textContent = mode === 'login' ? '登录成功，正在进入…' : '注册成功，正在进入…';
      toast(mode === 'login' ? '登录成功' : '注册成功');
      await boot();
    } catch (err) { setStatus(status, err.message || '请求失败，请检查网络并重试。', errDetail(err)); }
    finally { window.__authSubmitting = false; submit.disabled = false; }
  };
  /* 忘记密码：切到邮箱输入 → 调 Supabase 发重置链接。
     没配 SMTP 时 Supabase 依然返回成功（只是不投递），所以前端不报失败，
     统一提示「如果这个邮箱注册过…」，也不暴露邮箱是否真的存在。 */
  const authForm = document.getElementById('auth-form');
  const authSwitchEl = document.getElementById('auth-switch');
  const forgotForm = document.getElementById('auth-forgot-form');
  const forgotRow = document.getElementById('auth-forgot-row');
  const forgotStatus = document.getElementById('auth-forgot-status');
  const authHeading = document.getElementById('auth-heading');
  function toggleForgot(open) {
    if (authForm) authForm.hidden = open;
    if (authSwitchEl) authSwitchEl.hidden = open;
    if (forgotForm) forgotForm.hidden = !open;
    if (forgotRow) forgotRow.hidden = open;
    if (authHeading) authHeading.textContent = open ? '找回密码' : (mode === 'login' ? '登录后使用你的分身' : '创建账号');
    if (forgotStatus) forgotStatus.textContent = '';
    status.textContent = '';
  }
  document.getElementById('auth-forgot')?.addEventListener('click', () => {
    const email = document.getElementById('auth-forgot-email');
    const account = document.getElementById('auth-account');
    if (email && account && account.value.trim()) email.value = account.value.trim();
    toggleForgot(true);
  });
  document.getElementById('auth-forgot-back')?.addEventListener('click', () => toggleForgot(false));
  forgotForm?.addEventListener('submit', async event => {
    event.preventDefault();
    const email = String(document.getElementById('auth-forgot-email')?.value || '').trim();
    const emailOk = typeof KB.isEmailAccount === 'function' ? KB.isEmailAccount(email) : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    if (!emailOk) {
      if (forgotStatus) forgotStatus.textContent = '请输入有效的邮箱地址。';
      return;
    }
    const btn = document.getElementById('auth-forgot-submit');
    if (btn) { btn.disabled = true; btn.textContent = '正在发送…'; }
    if (forgotStatus) forgotStatus.textContent = '正在发送…';
    try {
      if (typeof KB.resetPassword !== 'function') {
        setStatus(forgotStatus, '登录服务未就绪，请刷新页面后重试。', { code: 'SDK_NOT_READY' });
        return;
      }
      const result = await withTimeout(KB.resetPassword(email), 15000, '发送超时，请检查网络后重试');
      if (result && result.error) {
        setStatus(forgotStatus, result.error.message || '发送失败，请稍后重试。', errDetail(result.error));
        return;
      }
      if (forgotStatus) forgotStatus.textContent = '如果这个邮箱注册过，重置链接已发送，请查收邮件（收件箱没有时请看垃圾箱）。';
    } catch (err) {
      setStatus(forgotStatus, err.message || '发送失败，请稍后重试。', errDetail(err));
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '发送重置邮件'; }
    }
  });
  authNotice();
  document.getElementById('auth-demo')?.addEventListener('click', () => enterDemoMode('login-page-link'));
  if (initialStatus) setStatus(status, initialStatus, { errorText: initialStatus });
  /* SDK 懒加载完成后刷新提示（加载中 → 成功/失败），登录页不会一直转圈 */
  KB.onSdkChange = () => { if (document.querySelector('.auth-shell')) renderAuth(); };
}

/* ---------- 演示/游客入口 ----------
 * "浏览演示页面" 按钮 → 进入演示登录态（user@example.com/123456），所有读方法返回假数据、写方法静默。
 * boot() 里未登录也能进 home（游客态），不再强制跳登录页。
 * 需要身份的操作点 toast 提示 → renderAuth()。 */

/* 离线演示：原型页面 + 演示账号登录态。不请求 Supabase/API。 */
function enterDemoMode(reason) {
  /* 先切模式，再装演示身份：避免 boot 用假 token 打真实 API 闪一下登录页 */
  window.DEMO_MODE = true;
  window.APP_MODE = 'demo';
  window.enterDemoLogin?.();
  window.SCREENS.forEach(s => { if (window.DemoHtml && window.DemoHtml[s.id]) s.html = window.DemoHtml[s.id]; });
  window.REAL_SCREENS.clear();
  state.active = 'home';
  state.history = [];
  state.banner = null;
  openScreen('home', false);
  render();
  console.info('[demo] 进入离线演示模式', reason || '');
}

/* ---------- 我的资料：上两段文本，下照片库 ---------- */

function filteredFiles() {
  const q = state.search.trim().toLowerCase();
  return state.files.filter(f => !q || f.display_name.toLowerCase().includes(q));
}
function kbGridHtml(list) {
  const cards = list.map(f => {
    const isImg = (f.content_type || '').startsWith('image/');
    return `<div class="kb-item${f.is_primary ? ' is-primary' : ''}" data-file-id="${f.id}">
      <div class="kb-ops">
        ${f.is_primary ? '' : `<button class="kb-op" data-op="primary" data-id="${f.id}" title="设为首图">★</button>`}
        <button class="kb-op" data-op="download" data-id="${f.id}" title="查看原图">↓</button>
        <button class="kb-op" data-op="rename" data-id="${f.id}" title="重命名">✎</button>
        <button class="kb-op" data-op="delete" data-id="${f.id}" title="删除">✕</button>
      </div>
      ${isImg ? `<div class="kb-thumb" data-thumb="${f.id}" style="background:#f2f6fb"></div>` : `<div class="kb-fileicon">${esc((f.content_type || '文件').split('/').pop().slice(0, 10))}</div>`}
      ${f.is_primary ? '<span class="kb-primary-flag">首图</span>' : ''}
      <div class="kb-name" title="${esc(f.display_name)}">${esc(f.display_name)}</div>
      <div class="kb-size">${fmtSize(f.size_bytes)}</div>
    </div>`;
  }).join('');
  return cards || `<div class="kb-empty" style="grid-column:1/-1">照片库还是空的<br>点「上传」放几张照片进去</div>`;
}
function profileContent() {
  const p = state.profile || {};
  const comp = KB.profileCompleteness(p);
  const primary = state.files.find(f => f.is_primary);
  const avatar = primary?._url || 'assets/zhixia.png';
  const name = p.display_name?.trim() || KB.displayName();
  const chips = (p.tags || []).map(t => `<span class="tag-chip static">${esc(t)}</span>`).join('');
  /* 人类可读平台 ID（LP-######），来自 /api/me；演示/游客模式没有则不显示 */
  const platformId = window.RealFlow?.state?.data?.me?.platformId || null;
  return `
    <div class="profile-grid">
      <div class="profile-col-main">
        <div class="profile-head">
          <img class="profile-avatar" src="${esc(avatar)}" alt="">
          <div>
            <h2 class="profile-name">${esc(name)}</h2>
            <div class="profile-sub">${p.city ? esc(p.city) + ' · ' : ''}${esc(p.occupation || '未填职业')}</div>
            ${platformId ? `<div class="tiny muted" style="margin-top:2px">平台 ID：${esc(platformId)}</div>` : ''}
          </div>
          <button class="btn btn-soft btn-sm" id="pf-edit">编辑资料</button>
        </div>

        <div class="completeness" role="group" aria-label="资料完整度">
          <div class="completeness-head"><span>资料完整度</span><strong>${comp.percent}%</strong></div>
          <div class="completeness-bar"><i style="width:${comp.percent}%"></i></div>
          ${comp.missing.length ? '<p class="tiny muted">有些资料可以补充，方便推荐更合适的人。<button class="text-link" id="pf-edit-inline">去补充</button></p>' : '<p class="tiny muted">资料已完整，可以开始匹配了。</p>'}
        </div>

        ${chips ? `<div class="section-title">兴趣标签</div><div class="tag-list static">${chips}</div>` : ''}

        <div class="section-title">关于我</div>
        <div class="text-block readonly">${p.intro?.trim() ? esc(p.intro) : '<span class="muted">还没有写关于我，快来补充吧</span>'}</div>
        <div class="section-title">我想认识的人</div>
        <div class="text-block readonly">${p.expect?.trim() ? esc(p.expect) : '<span class="muted">还没有写择偶偏好，快来补充吧</span>'}</div>

        <div class="kb-head"><h2>我的照片库</h2><button class="btn btn-soft btn-sm" id="kb-upload-btn">＋ 上传</button></div>
        <input type="file" id="kb-file" multiple hidden accept="image/jpeg,image/png,image/webp,image/gif">
        <input class="input kb-search" id="kb-search" placeholder="搜索文件名" value="${esc(state.search)}">
        <div class="kb-grid">${kbGridHtml(filteredFiles())}</div>
        <p class="tiny muted" style="margin-top:10px">照片保存在你的云端空间，仅你可见；匹配后对方才能看到。</p>
      </div>
      <aside class="profile-col-side">
        ${window.ProfileExtrasHtml ? window.ProfileExtrasHtml() : ''}
        <div class="divider"></div>
        <div class="stack-sm">
          <button class="menu-row" data-go="agent-profile"><span>我的分身</span>${ICON('chevron-right', 16)}</button>
          <button class="menu-row" data-go="records"><span>匹配记录</span>${ICON('chevron-right', 16)}</button>
          <button class="menu-row" data-go="dates"><span>我的约会</span>${ICON('chevron-right', 16)}</button>
          <button class="menu-row" data-go="feedback-list"><span>我的反馈</span>${ICON('chevron-right', 16)}</button>
          <button class="menu-row" data-go="policy"><span>规则与隐私</span>${ICON('chevron-right', 16)}</button>
        </div>
        <div class="divider"></div>
        <div class="acct-security">
          <div class="section-title" style="margin:0 0 8px">账号与安全</div>
          <p class="tiny muted" style="margin:0 0 10px">通过邮件重置需要管理员先配置发信服务；已登录可直接在下方修改密码。</p>
          <button class="menu-row" id="me-change-pw" type="button"><span>修改密码</span>${ICON('chevron-right', 16)}</button>
          <form id="me-pw-form" class="stack-sm" hidden>
            <div><label class="field-label" for="me-pw-new">新密码</label><input class="input" id="me-pw-new" type="password" autocomplete="new-password" minlength="8" placeholder="至少 8 位"></div>
            <div><label class="field-label" for="me-pw-confirm">确认新密码</label><input class="input" id="me-pw-confirm" type="password" autocomplete="new-password" minlength="8" placeholder="再输入一次"></div>
            <div class="row" style="gap:10px">
              <button class="btn btn-primary btn-sm" id="me-pw-submit" type="submit">保存新密码</button>
              <button class="btn btn-ghost btn-sm" id="me-pw-cancel" type="button">取消</button>
            </div>
          </form>
        </div>
        <div class="stack-sm" style="margin-top:24px">
          <label class="field-label" for="me-lang">语言</label>
          <select id="me-lang" class="input">
            <option value="zh">中文</option>
            <option value="en">English</option>
          </select>
        </div>
        <button class="btn btn-outline" id="me-logout" style="margin-top:24px">退出登录</button>
      </aside>
    </div>
  `;
}
/* 资料编辑页照片区上下文：演示模式/未登录时展示但禁用上传，并给出可读说明 */
function photoEditContext() {
  const demo = KB.mode === 'demo' || window.DEMO_MODE;
  const signedIn = !!KB.session;
  return {
    photos: (state.files || []).filter(f => (f.content_type || 'image/').startsWith('image/')),
    canUpload: !demo && signedIn,
    disabledReason: demo ? '演示模式不能上传照片，登录后即可管理头像与照片' : (signedIn ? '' : '登录后可上传和管理照片')
  };
}
function editContent() {
  return `<section class="stack" style="padding-top:13px">${D.head('编辑资料', '修改后立即生效')}${ProfileForm.fullForm(state.profile || {}, '保存修改', photoEditContext())}</section>`;
}
function bindKbItems() {
  document.querySelectorAll('[data-thumb]').forEach(async el => {
    const f = state.files.find(x => x.id === el.dataset.thumb);
    if (!f) return;
    if (f._url) { el.style.backgroundImage = `url(${f._url})`; el.style.backgroundSize = 'cover'; el.style.backgroundPosition = 'center'; return; }
    try {
      const url = await KB.signedUrl(f);
      if (url) { f._url = url; el.style.backgroundImage = `url(${url})`; el.style.backgroundSize = 'cover'; el.style.backgroundPosition = 'center'; }
    } catch (_) {}
  });
  document.querySelectorAll('[data-op]').forEach(btn => btn.onclick = async () => {
    const f = state.files.find(x => x.id === btn.dataset.id);
    if (!f) return;
    if (btn.dataset.op === 'download') {
      try { const url = f._url || await KB.signedUrl(f); if (url) window.open(url, '_blank'); else toastError('没有拿到查看链接'); }
      catch (err) { toastError('打开失败：' + err.message, err); }
    } else if (btn.dataset.op === 'primary') {
      try { await KB.setPrimaryPhoto(f); await loadData(); render(); toast('已设为首图'); }
      catch (err) { toastError('设置失败：' + err.message, err); }
    } else if (btn.dataset.op === 'rename') {
      const name = prompt('新的文件名', f.display_name);
      if (!name) return;
      try { await KB.renameFile(f, name); await loadData(); render(); toast('已重命名'); }
      catch (err) { toastError('重命名失败：' + err.message, err); }
    } else if (btn.dataset.op === 'delete') {
      if (!confirm(`确定删除「${f.display_name}」？此操作不可恢复。`)) return;
      try { await KB.deleteFile(f); await loadData(); render(); toast('已删除'); }
      catch (err) { toastError('删除失败：' + err.message, err); }
    }
  });
}
function mountProfile() {
  const devOnly = !!window.DEV_USER_ID && !KB.session;
  if (devOnly) {
    const host = document.querySelector('.profile-col-main');
    if (host && !host.querySelector('.dev-note')) {
      host.insertAdjacentHTML('afterbegin',
        '<div class="notice info dev-note">开发者模式：资料与业务数据来自产品 API（x-dev-user-id）；照片库需要 Supabase 登录，当前不可用。</div>');
    }
    const upload = document.getElementById('kb-upload-btn');
    if (upload) { upload.disabled = true; upload.title = '开发者模式没有 Supabase Storage'; }
  }
  document.getElementById('pf-edit')?.addEventListener('click', () => openScreen('profile-edit'));
  document.getElementById('pf-edit-inline')?.addEventListener('click', () => openScreen('profile-edit'));
  document.getElementById('kb-upload-btn')?.addEventListener('click', () => {
    if (devOnly) return toast('开发者模式没有 Supabase Storage，照片库不可用');
    document.getElementById('kb-file').click();
  });
  document.getElementById('kb-file')?.addEventListener('change', async e => {
    const files = [...e.target.files];
    if (!files.length) return;
    toast(`正在上传 ${files.length} 张照片…`);
    try {
      const rs = await KB.uploadFiles(files);
      const ok = rs.filter(r => r.ok).length;
      const bad = rs.filter(r => r.error);
      await loadData();
      if (state.active === 'me') render();
      if (ok) toast(`已上传 ${ok} 张`);
      if (bad.length) toastError(bad[0].name + '：' + bad[0].error);
    } catch (err) { toastError('上传失败：' + err.message, err); }
    e.target.value = '';
  });
  document.getElementById('kb-search')?.addEventListener('input', e => {
    state.search = e.target.value;
    const grid = document.querySelector('.kb-grid');
    if (grid) { grid.innerHTML = kbGridHtml(filteredFiles()); bindKbItems(); }
  });
  /* 账号与安全：改密不依赖邮件。校验不通过只 toast，不发请求。 */
  const pwForm = document.getElementById('me-pw-form');
  const pwToggle = document.getElementById('me-change-pw');
  const clearPwInputs = () => ['me-pw-new', 'me-pw-confirm'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const togglePwForm = open => {
    if (pwForm) pwForm.hidden = !open;
    if (pwToggle) pwToggle.hidden = open;
  };
  pwToggle?.addEventListener('click', () => togglePwForm(true));
  document.getElementById('me-pw-cancel')?.addEventListener('click', () => { clearPwInputs(); togglePwForm(false); });
  pwForm?.addEventListener('submit', async event => {
    event.preventDefault();
    const password = String(document.getElementById('me-pw-new')?.value || '');
    const confirm = String(document.getElementById('me-pw-confirm')?.value || '');
    if (password.length < 8) return toast('新密码至少 8 位');
    if (password !== confirm) return toast('两次输入的新密码不一致');
    const btn = document.getElementById('me-pw-submit');
    if (btn) btn.disabled = true;
    try {
      if (typeof KB.updatePassword !== 'function') return toastError('登录服务未就绪，请刷新页面后重试', { code: 'SDK_NOT_READY' });
      const result = await KB.updatePassword(password);
      if (result && result.error) return toastError(result.error.message || '修改失败，请稍后重试', errDetail(result.error));
      clearPwInputs();
      togglePwForm(false);
      toast('密码已更新');
    } catch (err) {
      toastError('修改失败：' + (err.message || '请稍后重试'), err);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  const meLang = document.getElementById('me-lang');
  if (meLang) {
    meLang.value = window.__i18n?.currentLang?.() || 'zh';
    meLang.addEventListener('change', () => {
      window.__i18n?.switchLang(meLang.value);
      window.__i18n?.applyLanguage?.();
      meLang.value = window.__i18n?.currentLang?.() || 'zh';
    });
  }
  document.getElementById('me-logout')?.addEventListener('click', async () => {
    if (devOnly) {
      /* 开发身份没有 Supabase 会话：清掉本地 dev id 后回到普通登录页 */
      try { localStorage.removeItem('match.devUserId'); } catch (_) {}
      const url = new URL(location.href);
      url.searchParams.delete('dev');
      location.href = url.toString();
      return;
    }
    try { await KB.signOut(); } catch (err) { return toastError('退出失败：' + err.message, err); }
    state.profile = null; state.files = []; state.qa = []; state.search = ''; state.history = [];
    window.RealState && (window.RealState.data = {});
    renderAuth();
  });
  bindKbItems();
  window.ProfileExtrasMount?.();
}
function mountProfileEdit() {
  ProfileForm.initTags(state.profile?.tags || []);
  ProfileForm.bind();
  /* 照片区：列表加载、压缩上传、设为首图、删除（复用 KB 的 Storage 链路） */
  ProfileForm.mountPhotos?.(photoEditContext(), { KB, toast, confirm: msg => confirm(msg) });
  document.getElementById('pf-save')?.addEventListener('click', async () => {
    const btn = document.getElementById('pf-save');
    btn.disabled = true;
    try {
      state.profile = await ProfileForm.submit();
      toast('资料已保存');
      openScreen('me', false);
    } catch (e) { toastError('保存失败：' + (e.message || '未知错误'), e); }
    finally { btn.disabled = false; }
  });
  document.getElementById('pf-cancel')?.addEventListener('click', () => openScreen('me', false));
}

/* ---------- 分身知识边界 demo ---------- */

function demoContent() {
  const d = state.demo;
  const q = DEMO_QUESTIONS[d.step];
  let flow = '';
  if (d.step < DEMO_QUESTIONS.length) {
    const found = searchKnowledge(q.q);
    flow += `<div class="demo-step peer"><div class="demo-role">对方的 AI 分身 · 提问 ${d.step + 1}/${DEMO_QUESTIONS.length}</div><div class="demo-bubble">${esc(q.q)}</div></div>`;
    flow += `<div class="demo-step self"><div class="demo-role">我的 AI 分身 · 检索知识库</div><div class="demo-bubble">检索范围：两段资料 + ${state.qa.length} 条真人补充${found.matched.length ? ` · 命中「${esc(found.matched.join('」「'))}」` : ' · 未命中'}</div></div>`;
    if (found.hit) {
      const src = state.qa.find(x => x.question === q.q);
      const ans = src?.answer || state.profile?.intro || '';
      flow += `<div class="demo-answer"><strong>分身回答：</strong><br>${esc(ans)}</div>`;
      flow += `<div class="notice ok">${src ? '这条来自你之前补充进知识库的内容 —— 回灌生效了。' : '这条来自你的资料文本 —— 分身直接答上。'}</div>`;
      flow += `<button class="btn btn-primary" id="demo-next" style="margin-top:16px">下一个问题 →</button>`;
    } else {
      flow += `<div class="demo-gap">知识库里没有这个问题。分身不会编造，现在把话筒交给你本人。</div>`;
      flow += `<div class="demo-step human"><div class="demo-role">请真人补充</div>
        <textarea class="textarea" id="demo-answer" placeholder="用你自己的话回答对方，例如：我可以接受，但我自己没有养…"></textarea>
        <button class="btn btn-primary" id="demo-submit" style="margin-top:10px">补充并回灌知识库</button>
      </div>`;
    }
  } else {
    flow += `<div class="notice ok" style="margin-top:18px">演示结束。前两题分身直接答上，第三题由你补充后答上。</div>
      <button class="btn btn-ghost" id="demo-restart" style="margin-top:16px">重新演示</button>`;
  }
  return `<div class="demo-progress">${DEMO_QUESTIONS.map((_, i) => `<i class="${i <= d.step ? 'on' : ''}"></i>`).join('')}</div>
    ${flow}
    <p class="tiny muted" style="margin-top:26px;text-align:center">补充内容只进入你自己的知识库，不会发给对方</p>`;
}
function mountDemo() {
  const q = DEMO_QUESTIONS[state.demo.step];
  document.getElementById('demo-submit')?.addEventListener('click', async () => {
    const text = document.getElementById('demo-answer').value.trim();
    if (!text) return toast('先写点内容再提交');
    try {
      await KB.addQA(q.q, text);
      state.qa = await KB.listQA();
      render();
      toast(KB.mode === 'preview' ? '已回灌（本页演示）' : '已回灌知识库');
    } catch (e) { toastError('保存失败：' + e.message, e); }
  });
  document.getElementById('demo-next')?.addEventListener('click', () => { state.demo.step += 1; render(); });
  document.getElementById('demo-restart')?.addEventListener('click', () => { state.demo = { step: 0 }; render(); });
}

/* ---------- 导航与渲染 ---------- */

/* 游客态路由守卫：底部 4 个 tab + login + policy 允许游客直接访问，
   其余（匹配/约会流程/我的子页/通知/安全中心/反馈/资料编辑等）一律弹登录。 */
const GUEST_ALLOWED = new Set([
  'home', 'dates', 'dates-done', 'dates-cancelled', 'dates-empty',
  'records', 'records-empty',
  'me',
  'login', 'policy'
]);
function checkGuestRoute(screenId) {
  const KB = window.KB;
  if (!KB || !KB.guestMode) return true;         // 已登录（含开发者身份）或 demo 模式，放行
  if (GUEST_ALLOWED.has(screenId)) return true;  // 白名单页面，放行
  toast('请先登录');
  renderAuth();
  return false;
}

/* 真正接了后端的页面：登录、我的资料、编辑资料、注册引导、规则与隐私。
 * 其余页面都是设计稿复刻的演示界面（写死的样例人物/对话/约会），
 * 打开时会在标题栏挂「演示数据」角标，避免被误当成真实功能。
 * real-flow.js 会在启动时把已接通产品 API 的页面加进这个集合。 */
const REAL_SCREENS = window.REAL_SCREENS = new Set(['login', 'me', 'profile-edit', 'policy']);
function isMockScreen(id) { return !REAL_SCREENS.has(id); }

function findScreen(id) { return window.SCREENS.find(s => s.id === id); }
/* 每个页面渲染后要绑定的交互。real-flow.js 通过 window.ScreenHooks 注册真实数据页的 mount。 */
const builtinMounts = {
  me: () => mountProfile(),
  'profile-edit': () => mountProfileEdit(),
  demo: () => mountDemo()
};
function mountScreen(id) {
  /* 离线演示模式下页面全是原型样例数据，不挂任何真实数据/API 逻辑 */
  if (window.DEMO_MODE) return;
  const mount = (window.ScreenHooks && window.ScreenHooks[id]) || builtinMounts[id];
  if (!mount) return;
  try { mount(); } catch (err) { console.error('[mount]', id, err); toastError('页面加载出错：' + (err.message || '未知错误'), err); }
}
function openScreen(id, push = true) {
  if (!findScreen(id)) return;
  if (!checkGuestRoute(id)) return;
  window.ScreenRuntime?.leave?.(id);
  if (push && state.active !== id) state.history.push(state.active);
  if (id === 'feedback-no') window.PREVIEW_FEEDBACK_MET = false;
  if (id === 'feedback') window.PREVIEW_FEEDBACK_MET = true;
  if (['date-pick', 'male-waiting'].includes(id)) window.PREVIEW_VIEWER_ROLE = 'male';
  if (['home', 'me', 'records', 'date-edit', 'date-sent', 'female-ready'].includes(id)) window.PREVIEW_VIEWER_ROLE = 'female';
  state.active = id;
  try { history.replaceState(null, '', `#${id}`); } catch (_) {}
  render();
}
function render() {
  const s = findScreen(state.active) || findScreen('home');
  appEl.innerHTML = shell(s);
  mountScreen(s.id);
  window.__i18n?.applyLanguage?.();
}

document.addEventListener('click', e => {
  if (e.target.closest('[data-banner-action]')) {
    if (state.banner && state.banner.action === '去登录') {
      renderAuth();
      return;
    }
    if (state.banner && state.banner.action === '回到登录') {
      try { window.KB?.signOut?.(); } catch (_) {}
      window.DEMO_MODE = false;
      window.APP_MODE = 'cloud';
      window.SCREENS.forEach(s => { window.DemoHtml && window.DemoHtml[s.id] && (s.html = window.DemoHtml[s.id]); });
      renderAuth();
      return;
    }
    if (state.banner && state.banner.reload) { location.reload(); return; }
    window.RealFlow?.onBannerAction?.();
    return;
  }
  const go = e.target.closest('[data-go]');
  if (go) {
    e.preventDefault();
    if (!checkGuestRoute(go.dataset.go)) return;
    openScreen(go.dataset.go);
    return;
  }
  if (e.target.closest('[data-back]')) {
    const target = state.history[state.history.length - 1] || 'home';
    if (!checkGuestRoute(target)) { state.history = state.history.filter(x => x !== target); return; }
    openScreen(state.history.pop() || 'home', false);
    return;
  }
  if (e.target.closest('[data-login]')) {
    if (document.querySelector('.consent input')?.checked) openScreen('gender');
    else toast('请先同意用户协议和隐私政策');
    return;
  }
  /* 真实登录入口只有 renderAuth()；mock 的 login 屏仅用于离线演示。 */
  if (e.target.closest('[data-auth-return]')) {
    e.preventDefault();
    if (window.DEMO_MODE) { openScreen('login'); return; }
    if (typeof window.renderAuth === 'function') window.renderAuth();
    else openScreen('login');
    return;
  }
  const choice = e.target.closest('[data-choice]');
  if (choice) {
    const scope = choice.closest('[data-choice-group]') || choice.parentElement;
    scope.querySelectorAll('[data-choice]').forEach(n => { n.classList.remove('selected'); n.setAttribute('aria-pressed', 'false'); });
    choice.classList.add('selected'); choice.setAttribute('aria-pressed', 'true');
    return;
  }
  if (e.target.closest('[data-add-option]')) {
    const host = e.target.closest('.phone-content');
    const options = host.querySelectorAll('.option-card');
    if (options.length >= 5) { toast('最多添加5个方案'); return; }
    const node = options[0]?.cloneNode(true);
    if (node) {
      const top = node.querySelector('.option-top');
      if (top) top.innerHTML = `<span>方案 ${options.length + 1}</span><button class="text-link" data-remove-option>移除</button>`;
      node.querySelectorAll('textarea,input').forEach(n => n.value = '');
      options[options.length - 1].after(node);
    }
    return;
  }
  if (e.target.closest('[data-remove-option]')) { e.target.closest('.option-card')?.remove(); return; }
  if (e.target.closest('[data-add-photo]')) { toast('照片上传请用「我的 → 我的照片库」'); return; }
  if (e.target.closest('[data-remove-photo]')) { toast('照片删除请用「我的 → 我的照片库」'); return; }
});
document.addEventListener('input', e => {
  if (e.target.matches('.profile-text')) {
    const count = e.target.parentElement.querySelector('.field-count');
    if (count) count.textContent = `${e.target.value.length}/2000`;
  }
});

async function loadData() {
  state.profile = await KB.loadProfile();
  state.files = await KB.listFiles();
  state.qa = await KB.listQA();
  /* 预取签名 URL：避免每次渲染都重新签，也避免列表里图片闪一下 */
  await Promise.all(state.files.map(async f => {
    try { f._url = await KB.signedUrl(f); } catch (_) { f._url = null; }
  }));
}
async function bootOnce() {
  /* 1) 强制演示（?demo=1）：不发任何请求 */
  if (window.APP_MODE === 'demo') {
    enterDemoMode('离线演示模式（?demo=1）：未连接 Supabase / 产品 API，页面为样例数据。');
    return;
  }
  /* 邮件「重置密码」链接会以 #type=recovery 落地（SDK 处理 hash 前先记下，防事件迟到）。
     优先于任何 boot 分支，立即进「设置新密码」页。 */
  const urlTail = `${location.hash}${location.search}`;
  const isRecoveryUrl = /[#?&]type=recovery([&#]|$)/.test(urlTail);
  /* 失效链接回跳（GoTrue：#error=access_denied&error_code=otp_expired…）：给明确出口，不静默进首页。 */
  const isRecoveryError = !isRecoveryUrl && /[#?&]error(_code)?=/.test(urlTail);
  /* 2) 开发模式（?dev=1 或 window.DEV_USER_ID）：不需要 Supabase，用 x-dev-user-id 直连本地 API */
  if (window.APP_MODE === 'dev') {
    state.banner = { text: `开发者模式：x-dev-user-id=${DEV_ID}（仅本地回环 API 有效）`, kind: 'info', action: null, sticky: true };
    const result = await window.RealFlow.bootstrap().catch(err => ({ error: err }));
    if (result && result.error && result.error.status === 401) {
      state.banner = null;
      enterDemoMode('dev-auth-rejected');
      return;
    }
    if (result && result.error && result.error.network) {
      /* bootstrap 已把横幅换成「网络不可用」；这里停在各页的离线态，不回登录页 */
      openScreen(result.entry || 'home', false);
      return;
    }
    openScreen((result && result.entry) || 'home', false);
    return;
  }
  /* 3) 正常云端模式：Supabase 会话 + 产品 API；无会话时游客态进 home */
  /* 邮件链接失效（过期/已用过）回跳：#error=access_denied&error_code=otp_expired…
     给「重新发送」出口，而不是静默落到首页。 */
  if (isRecoveryError) {
    renderRecoveryError();
    return;
  }
  let session;
  try { session = await KB.restore(); }
  catch (_) { /* SDK 彻底不可用，进演示模式 */ enterDemoMode('登录服务加载失败，已进入离线演示模式。'); return; }

  /* 邮件「重置密码」落地：会话恢复后仍是 recovery（或 URL 带 #type=recovery 但事件未到），
     显示设置新密码而不是进应用。（两者取一即够，防 SDK 事件时序竞态。） */
  if (session && (window.KB.handlingRecovery || isRecoveryUrl)) {
    renderRecovery();
    return;
  }
  if (isRecoveryUrl) {
    /* URL 明确是 recovery 但 Restore 还没换出会话（极端时序）：等 SDK 事件补齐后再试 */
    window.KB.handlingRecovery = true;
    setTimeout(() => { if (window.KB.handlingRecovery) boot(); }, 1200);
    renderRecovery();
    return;
  }

  if (!session) {
    /* 游客态：不再强制 renderAuth，让用户先浏览。需要身份时才弹登录。 */
    window.RealFlow?.bootstrapGuest?.();
    console.info('[boot] 游客模式，KB.guestMode=true');
    openScreen('home', false);
    return;
  }

  let entry = 'home';
  if (window.RealFlow && typeof window.RealFlow.bootstrap === 'function') {
    /* 真实接口启动：GET /api/me → 补授权 → GET /api/profile，并决定落点页面 */
    const result = await window.RealFlow.bootstrap().catch(err => ({ error: err }));
    if (result && result.error && result.error.status === 401) {
      /* 会话已失效：先清掉本地会话，再回登录页（否则会被登录页封禁逻辑挡回） */
      try { await KB.signOut(); } catch (_) {}
      renderAuth('登录已过期，请重新登录。');
      return;
    }
    if (result && result.entry) entry = result.entry;
  } else {
    try { await loadData(); }
    catch (_) { renderAuth('资料加载失败，请检查配置和网络。'); return; }
    entry = 'home';
  }
  openScreen(entry, false);
  /* 照片库仍走 Supabase Storage：登录态存在时后台补一次，不阻塞首屏 */
  if (KB.session) refreshFiles();
}

/* 单飞：登录表单、身份变化、手动重试可能同时触发 boot，
   复用同一个进行中的启动流程，避免重复请求与状态互相覆盖。 */
let bootPromise = null;
function boot() {
  if (bootPromise) return bootPromise;
  bootPromise = bootOnce().finally(() => { bootPromise = null; });
  return bootPromise;
}

/* 照片库（Storage）后台刷新：只在「我的」页停留时重绘，避免打断其它页面 */
let filesLoading = false;
async function refreshFiles() {
  if (filesLoading) return;
  filesLoading = true;
  try {
    state.files = await KB.listFiles();
    await Promise.all(state.files.map(async f => {
      try { f._url = await KB.signedUrl(f); } catch (_) { f._url = null; }
    }));
    if (state.active === 'me' && !window.DEMO_MODE) render();
  } catch (err) {
    console.warn('[photos]', err.message || err);
  } finally {
    filesLoading = false;
  }
}

/* 用自定义资料页替换原「我的」，并给首页加一个 demo 入口 */
(function initScreens() {
  if (!window.SCREENS) window.SCREENS = [];
  /* 快照原始（设计稿复刻）渲染函数：真实接口不可用时回退到它们，并保留「演示数据」角标 */
  window.DemoHtml = {};
  window.SCREENS.forEach(s => { window.DemoHtml[s.id] = s.html; });
  const home = findScreen('home');
  if (home) home.html = () => `<section class="home-start home-refined">
    <div class="home-visual" aria-hidden="true"><div class="home-glow"></div><div class="home-orbit"></div><div class="home-card-back"></div><div class="home-card-front"><div class="home-card-heart">${ICON('heart', 68)}</div></div></div>
    <h1>用更少的时间，<br><span>遇见合适的人</span></h1>
    <p class="home-caption">从一次认真相遇开始</p>
    <div class="home-action">
      <button class="btn btn-primary" data-go="matching">开始匹配${ICON('chevron-right', 18)}</button>
      <button class="btn btn-outline" data-go="me" style="margin-top:10px">完善我的资料</button>
    </div>
  </section>`;
  const dates = findScreen('dates');
  if (dates) dates.html = () => `<section class="records-refined"><header class="records-heading"><h1>约会</h1></header><div class="records-empty-state"><div class="records-empty-mark">${ICON('calendar', 30)}</div><h2>还没有确定的约会</h2><p class="muted">匹配成功后，双方确认方案就会出现在这里，快来看看吧。</p><button class="btn btn-outline" data-go="home">返回心动</button></div></section>`;
  const records = findScreen('records');
  if (records) records.html = () => `<section class="records-refined"><header class="records-heading"><h1>记录</h1></header><div class="records-empty-state"><div class="records-empty-mark">${ICON('message', 30)}</div><h2>还没有匹配记录</h2><p class="muted">首次匹配后，聊天记录和见面意向就会出现在这里，快来匹配吧。</p><button class="btn btn-outline" data-go="home">返回心动</button></div></section>`;
  const me = findScreen('me');
  if (me) { me.html = profileContent; me.title = '我的资料'; me.nav = '我的资料'; }
  window.SCREENS.push({ id: 'profile-edit', group: 'account', title: '编辑资料', route: 'profile-edit', nav: '编辑资料', back: true, tab: 'me', html: editContent });
  window.SCREENS.push({ id: 'demo', group: 'support', title: '分身 · 知识边界', route: 'demo', nav: '分身演示', back: true, tab: null, html: demoContent });
})();

window.addEventListener('DOMContentLoaded', boot);

/* 供 real-flow.js（真实接口层）复用：不复制业务逻辑，只暴露入口 */
Object.assign(window, {
  state, esc, toast, openScreen, render, findScreen, loadData, syncToast: toast,
  kbGridHtml, bindKbItems, renderAuth, boot, mountProfile
});
window.BuiltinMounts = builtinMounts;
window.ScreenHooks = window.ScreenHooks || {};

/* 任何漏网的异步错误都要看得见，不能白屏或静默失败 */
window.addEventListener('unhandledrejection', event => {
  console.error('[unhandled]', event.reason);
  try { toastError('操作失败：' + (event.reason?.message || '未知错误'), event.reason); } catch (_) {}
  if (event.preventDefault) event.preventDefault();
});
