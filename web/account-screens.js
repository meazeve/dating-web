(() => {
  const record = ({name, photo, time, intent, state, unread = false, target = 'match-detail', ended = false}) => `
    <button type="button" class="record-card${ended ? ' record-ended' : ''}" data-go="${target}" aria-label="查看与${name}已保存的匹配结果">
      <div class="record-main">
        <img class="record-avatar" src="assets/${photo}.png" alt="${name}的示例照片">
        <div class="record-identity">
          <div class="record-name-line"><strong class="record-name">${name}</strong><span class="record-gender" aria-label="男生">${D.icon('male', 15)}</span></div>
          <time class="record-time" aria-label="匹配时间">${time}</time>
        </div>
        <span class="record-trailing">${unread ? '<span class="record-unread" aria-label="有新内容"></span>' : ''}${D.icon('chevron-right', 16)}</span>
      </div>
      <div class="record-summary">
        <span class="record-intent">${intent}</span>
        <span class="record-state">${state}</span>
      </div>
    </button>`;

  const feedbackContext = (date = '10月28日 周三 14:00') => `
    <div class="person-line soft-card">
      ${D.avatar('yichen')}
      <div class="stack-sm" style="gap:4px"><strong>与亦辰的见面</strong><span class="small muted">${date}</span></div>
    </div>`;

  const metChoice = (met) => `
    <div class="feedback-question stack-sm" style="margin:0">
      <div class="form-label">这次实际见面了吗？</div>
      <div class="choice-row">
        <button type="button" class="choice-button ${met ? 'selected' : ''}" aria-pressed="${met}" data-go="feedback">见面了</button>
        <button type="button" class="choice-button ${met ? '' : 'selected'}" aria-pressed="${!met}" data-go="feedback-no">没有见面</button>
      </div>
    </div>`;

  const feedbackNote = () => `
    <div class="stack-sm">
      <label class="form-label" for="meeting-note">想补充的话 <span class="muted small">（选填）</span></label>
      <textarea id="meeting-note" class="textarea" maxlength="300" rows="3" placeholder="分享这次见面的感受、印象或建议……" style="min-height:92px"></textarea>
    </div>`;

  const feedbackPrivacy = () => `<p class="small muted row" style="justify-content:center;gap:6px">${D.icon('shield', 15)}你的反馈不会展示给对方</p>`;

  const feedbackRow = (date, status, action, target) => `
    <button type="button" class="card stack" data-go="${target}" data-feedback-date="${date}" style="text-align:left;width:100%">
      <div class="row between" style="gap:12px"><strong>${date}</strong><span class="tag ${status === '已反馈' ? 'muted' : ''}">${status}</span></div>
      <p class="small muted">静安区南京西路1266号 · 1楼咖啡馆</p>
      <div class="divider" style="margin:0"></div>
      <div class="row between text-link small"><span>${action}</span>${D.icon('chevron-right', 17)}</div>
    </button>`;

  window.SCREENS.push({
    id: 'records', group: 'records', title: '匹配记录', route: '/pages/messages/index', nav: '', back: false, tab: 'records',
    html: () => `
      <section class="records-refined">
        <header class="records-heading"><h1>记录</h1></header>
        <div class="records-list" aria-label="匹配记录">
          ${record({name:'亦辰', photo:'yichen', time:'10月30日 19:30', intent:'已表达见面意向', state:'等待对方回应', unread:true})}
          ${record({name:'知远', photo:'zhiyuan', time:'10月29日 18:40', intent:'暂时不见', state:'已结束', target:'declined-detail', ended:true})}
        </div>
      </section>`
  });

  window.SCREENS.push({
    id: 'records-empty', group: 'records', title: '记录 · 空状态', route: '/pages/messages/index', nav: '', back: false, tab: 'records',
    html: () => `
      <section class="records-refined records-is-empty">
        <header class="records-heading"><h1>记录</h1></header>
        <div class="records-empty-state">
          <div class="records-empty-mark">${D.icon('message', 30)}</div>
          <h2>还没有匹配记录</h2>
          <p>匹配后的见面意向和安排进度，<br>会在这里记录。</p>
        </div>
      </section>`
  });

  window.SCREENS.push({
    id: 'me', group: 'account', title: '我的', route: '/pages/me/index', nav: '', back: false, tab: 'me',
    html: () => `
      <div class="stack me-refined">
        <header class="me-profile">
          ${D.avatar('zhixia')}
          <div class="me-identity"><div class="me-name-line"><h1 class="me-name">知夏</h1><span class="me-gender" aria-label="女生">${D.icon('female', 16)}</span></div></div>
        </header>
        <nav class="menu-list" aria-label="个人功能">
          ${[['person', '我的资料', 'profile-input'], ['image', '我的照片', 'photos'], ['calendar', '我的约会', 'dates'], ['message', '我的反馈', 'feedback-list']].map(([icon, text, target]) => `
            <button type="button" class="menu-row" data-go="${target}"><span class="me-menu-icon">${D.icon(icon, 20)}</span><span class="me-menu-label">${text}</span>${D.icon('chevron-right', 16)}</button>`).join('')}
        </nav>
        <footer class="me-footer"><button type="button" class="btn btn-outline me-logout" data-go="login">${D.icon('logout', 18)}<span>退出登录</span></button></footer>
      </div>`
  });

  window.SCREENS.push({
    id: 'feedback-list', group: 'account', title: '我的反馈', route: '/pages/feedback/index', nav: '我的反馈', back: true, tab: null,
    html: () => `
      <div class="stack">
        ${D.head('我的反馈')}
        ${feedbackRow('10月28日 周三 14:00', '待反馈', '填写见面反馈', 'feedback')}
        ${feedbackRow('10月25日 周日 14:00', '已反馈', '查看我的反馈', 'feedback-saved')}
      </div>`
  });

  window.SCREENS.push({
    id: 'feedback', group: 'account', title: '见面反馈', route: '/pages/feedback/index?id=14', nav: '见面反馈', back: true, tab: null,
    html: () => `
      <div class="stack">
        ${D.head('这次见面，感觉如何？')}
        ${feedbackContext()}
        ${metChoice(true)}
        <div class="feedback-question stack-sm" style="margin:0">
          <div class="form-label">觉得这次见面值得吗？</div>
          <div class="choice-row"><button type="button" class="choice-button" data-choice="worth" aria-pressed="false">值得</button><button type="button" class="choice-button" data-choice="worth" aria-pressed="false">不值得</button></div>
        </div>
        <div class="feedback-question stack-sm" style="margin:0">
          <div class="form-label">愿意继续认识对方吗？</div>
          <div class="choice-row"><button type="button" class="choice-button" data-choice="continue" aria-pressed="false">愿意</button><button type="button" class="choice-button" data-choice="continue" aria-pressed="false">不愿意</button></div>
        </div>
        ${feedbackNote()}
        ${D.button('提交反馈', 'feedback-saved')}
        ${feedbackPrivacy()}
      </div>`
  });

  window.SCREENS.push({
    id: 'feedback-no', group: 'account', title: '反馈 · 未见面', route: '/pages/feedback/index?id=14', nav: '见面反馈', back: true, tab: null,
    html: () => `
      <div class="stack">
        ${D.head('这次见面，感觉如何？')}
        ${feedbackContext()}
        ${metChoice(false)}
        ${feedbackNote()}
        ${D.button('提交反馈', 'feedback-saved')}
        ${feedbackPrivacy()}
      </div>`
  });

  window.SCREENS.push({
    id: 'feedback-saved', group: 'account', title: '反馈 · 已保存', route: '/pages/feedback/index?id=14&view=record', nav: '我的反馈', back: true, tab: null,
    html: () => {
      const met = window.PREVIEW_FEEDBACK_MET !== false;
      return `
      <div class="stack">
        ${D.head('我的反馈', '仅本人和授权平台人员可见')}
        ${feedbackContext(window.PREVIEW_FEEDBACK_DATE || '10月28日 周三 14:00')}
        <div class="soft-card row" style="gap:10px">${D.icon('check', 20)}<strong class="small">反馈已保存</strong></div>
        <div class="card stack">
          <div class="row between"><span class="muted">实际见面</span><strong>${met ? '已见面' : '未见面'}</strong></div>
          ${met ? `<div class="divider" style="margin:0"></div>
          <div class="row between"><span class="muted">这次见面是否值得</span><strong>值得</strong></div>
          <div class="divider" style="margin:0"></div>
          <div class="row between"><span class="muted">是否愿意继续认识</span><strong>愿意</strong></div>` : ''}
        </div>
        ${met ? '<div class="stack-sm"><p class="form-label">我的补充</p><p class="muted" style="line-height:1.85">交流很自然，也聊到了共同喜欢的书。</p></div>' : ''}
        ${D.button('返回我的反馈', 'feedback-list', 'outline')}
      </div>`;
    }
  });

  // Project-specific draft; operator identity and contact details remain explicit.
  // 隐私政策页的“返回登录”只回真实登录入口（renderAuth，邮箱密码 + Supabase）；
  // mock 的 login 屏（微信登录）仅作设计演示，不能作为真实入口。
  window.SCREENS.push({
    id: 'policy', group: 'support', title: '隐私政策', route: '/pages/policy/index?type=privacy', nav: '规则与隐私', back: true, tab: null,
    html: () => `
      <div class="stack">
        ${window.renderProjectPrivacyPolicy()}
        <button class="btn btn-outline" type="button" data-auth-return>返回登录</button>
      </div>`
  });
})();
