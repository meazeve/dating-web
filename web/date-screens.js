(() => {
  const dateOptions = [
    { date: '2026-10-31', day: '10月31日 周六', time: '14:00', address: '静安区南京西路1266号，1楼公共咖啡馆' },
    { date: '2026-11-01', day: '11月1日 周日', time: '15:00', address: '徐汇区虹桥路1号，商场1楼咖啡馆' },
    { date: '2026-11-02', day: '11月2日 周一', time: '18:30', address: '黄浦区淮海中路300号，2楼公共咖啡馆' }
  ];

  const dateField = (option, index) => `
    <section class="option-card" data-option-index="${index + 1}">
      <div class="option-top"><strong>方案 ${index + 1}</strong></div>
      <div class="stack-sm">
        <div class="field-grid">
          <label class="stack-sm"><span class="form-label">日期</span>
            <select class="input" aria-label="方案${index + 1}日期">
              ${dateOptions.map(item => `<option value="${item.date}"${item.date === option.date ? ' selected' : ''}>${item.day}</option>`).join('')}
            </select>
          </label>
          <label class="stack-sm"><span class="form-label">具体时间</span><input class="input" type="time" value="${option.time}" aria-label="方案${index + 1}具体时间"></label>
        </div>
        <label class="stack-sm"><span class="form-label">精确地址</span><textarea class="textarea" rows="2" aria-label="方案${index + 1}精确地址" placeholder="如：商场名称、楼层和具体位置">${option.address}</textarea></label>
      </div>
    </section>`;

  const editContent = () => `
    <div class="stack">
      ${D.head('你什么时候方便见面？', '提供3–5个时间和地点，由对方选择一个。')}
      <div class="stack-sm" data-option-list>${dateOptions.map(dateField).join('')}</div>
      <button class="btn btn-outline" type="button" data-add-option data-max-options="5">${D.icon('plus', 18)} 添加可选方案</button>
      ${D.button('提交可选方案', 'date-success')}
    </div>`;

  const tabs = active => `
    <nav class="list-tabs" aria-label="约会分类">
      ${[['dates', '待赴约'], ['dates-done', '已完成'], ['dates-cancelled', '已取消']].map(([id, label]) => `<button type="button" class="list-tab${id === active ? ' active' : ''}" data-go="${id}"${id === active ? ' aria-current="page"' : ''}>${label}</button>`).join('')}
    </nav>`;

  const readonlyOptions = () => dateOptions.map((option, index) => `
    <section class="readonly-option stack-sm">
      <div class="between"><span class="small muted">方案 ${index + 1}</span>${D.icon('calendar', 18)}</div>
      <strong>${option.day} · ${option.time}</strong>
      <p class="small muted">${option.address}</p>
    </section>`).join('');

  const peerName = () => window.PREVIEW_VIEWER_ROLE === 'male' ? '知夏' : '亦辰';
  const person = () => `<div class="person-line">${D.avatar(window.PREVIEW_VIEWER_ROLE === 'male' ? 'zhixia' : 'yichen')}<div class="stack-sm"><strong>${peerName()}</strong><span class="small muted">与你见面的人</span></div></div>`;
  const place = () => `<div class="place row">${D.icon('location', 20)}<p class="small muted">${dateOptions[0].address}</p></div>`;
  const dateCard = (status, footer = '', target = '', day = '10月31日 周六') => `
    <section class="card date-card stack"${target ? ` data-go="${target}" role="button" tabindex="0" aria-label="查看与${peerName()}的约会"` : ''}>
      <div><div class="between"><strong class="appointment-date">${day}</strong><span class="tag">${status}</span></div><div class="appointment-time">14:00</div></div>
      ${person()}
      ${place()}
      ${footer}
    </section>`;

  window.SCREENS = window.SCREENS || [];
  window.SCREENS.push(
    {
      id: 'date-edit', group: 'dates', title: '女方 · 提供时间地点', route: '/pages/availability/index', nav: '约会安排', back: true, tab: 'dates',
      html: () => editContent()
    },
    {
      id: 'date-success', group: 'dates', title: '女方 · 方案提交成功', route: '/pages/availability/index', nav: '约会安排', back: true, tab: 'dates',
      html: () => `${editContent()}
        <div class="success-overlay date-submit-success" data-go="dates-empty" role="button" tabindex="0" aria-label="方案已提交，查看我的约会">
          <div class="success-dialog stack-sm" role="status" aria-live="polite">
            <div class="success-mark">${D.icon('check', 28)}</div>
            <strong class="section-title">方案已提交</strong>
            <p class="success-title-note">等待对方选择时间和地点</p>
            <div class="success-return-hint"><span>即将返回我的约会</span></div>
          </div>
        </div>`
    },
    {
      id: 'date-sent', group: 'dates', title: '女方 · 等待选择', route: '/pages/availability/index', nav: '约会安排', back: true, tab: 'dates',
      html: () => `<div class="stack">
        ${D.head('方案已提交', '等待对方选择。')}
        <div class="stack-sm">${readonlyOptions()}</div>
        <p class="small muted">等待期间，可以继续匹配。</p>
        ${D.button('继续匹配', 'home', 'outline')}
      </div>`
    },
    {
      id: 'date-pick', group: 'dates', title: '男方 · 选择见面方案', route: '/pages/availability/index', nav: '约会安排', back: true, tab: 'dates',
      html: () => `<div class="stack">
        ${D.head('哪个安排适合你？', '从对方提供的方案中，选择一个。')}
        <div class="person-line">${D.avatar('zhixia')}<div><strong>知夏</strong><p class="small muted">为你提供了3个方案</p></div></div>
        <div class="stack-sm" data-choice-group role="group" aria-label="选择见面方案">
          ${dateOptions.map((option, index) => `<button type="button" class="option-card choice-row${index === 0 ? ' selected' : ''}" data-choice="date-option-${index + 1}" aria-pressed="${index === 0}">
            <span class="radio-circle" aria-hidden="true"></span>
            <span class="stack-sm"><strong>${option.day} · ${option.time}</strong><span class="small muted">${option.address}</span></span>
          </button>`).join('')}
        </div>
        <p class="small muted">确认后，时间和地点不可修改。</p>
        ${D.button('确认这个方案', 'date-confirmed')}
      </div>`
    },
    {
      id: 'date-confirmed', group: 'dates', title: '约会详情', route: '/pages/appointment/index', nav: '约会详情', back: true, tab: 'dates',
      html: () => `<div class="stack">
        <div class="date-hero stack-sm"><span class="tag">已确认</span><strong class="appointment-date">10月31日 周六</strong><div class="page-title">14:00</div></div>
        ${person()}
        <section class="card">${place()}</section>
        <p class="small muted">时间和地点已确定，按约见面。</p>
        ${D.button('查看我的约会', 'dates')}
        ${D.button('取消约会', 'dates-cancelled', 'outline')}
      </div>`
    },
    {
      id: 'dates', group: 'dates', title: '我的约会 · 待赴约', route: '/pages/meetings/index', nav: '', back: false, tab: 'dates',
      html: () => `<div class="stack">
        ${D.head('我的约会')}
        ${tabs('dates')}
        ${dateCard('待赴约', `<div class="divider"></div><div class="between"><span class="small muted">查看约会详情</span>${D.icon('chevron-right', 18)}</div>`, 'date-confirmed')}
      </div>`
    },
    {
      id: 'dates-done', group: 'dates', title: '我的约会 · 已完成', route: '/pages/meetings/index?scope=completed', nav: '', back: false, tab: 'dates',
      html: () => `<div class="stack">
        ${D.head('我的约会')}
        ${tabs('dates-done')}
        ${dateCard('已完成', `<div class="divider"></div><div class="between"><span class="small muted">查看约会记录</span>${D.icon('chevron-right', 18)}</div>`, 'date-history', '10月28日 周三')}
      </div>`
    },
    {
      id: 'dates-cancelled', group: 'dates', title: '我的约会 · 已取消', route: '/pages/meetings/index?scope=cancelled', nav: '', back: false, tab: 'dates',
      html: () => `<div class="stack">
        ${D.head('我的约会')}
        ${tabs('dates-cancelled')}
        ${dateCard('已取消', '', '', '10月29日 周四')}
      </div>`
    }
  );
})();
