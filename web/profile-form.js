/* 资料编辑页 + 注册引导：全部字段走真实后端，不写死样例数据。 */
(() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const GENDERS = [['female', '女生'], ['male', '男生'], ['nonbinary', '非二元'], ['undisclosed', '不透露']];
  const EDU = [['high_school', '高中'], ['associate', '大专'], ['bachelor', '本科'], ['master', '硕士'], ['doctorate', '博士'], ['prefer_not_to_say', '不透露']];
  const KIDS = [['yes', '想要'], ['maybe', '看情况'], ['no', '不想要'], ['undecided', '还没想好']];
  const REL = [['casual', '轻松认识'], ['short_term', '短期关系'], ['long_term', '长期关系'], ['marriage', '以结婚为目标'], ['open', '开放']];
  /* 推荐标签只是快捷入口，用户可以完全自己输入 —— 这是「自定义标签」的关键。 */
  const SUGGESTED = ['看展', '咖啡', '散步', '电影', '音乐', '旅行', '运动', '读书', '做饭', '宠物', '摄影', '桌游'];

  const select = (id, label, options, value, placeholder = '请选择') => `
    <label class="stack-sm"><span class="form-label">${label}</span>
      <select class="input" id="${id}">
        <option value="">${placeholder}</option>
        ${options.map(([v, t]) => `<option value="${v}"${v === value ? ' selected' : ''}>${t}</option>`).join('')}
      </select>
    </label>`;

  const multi = (id, label, options, values) => `
    <div class="stack-sm"><span class="form-label">${label}<span class="muted small">（可多选）</span></span>
      <div class="chip-group" data-multi="${id}" role="group" aria-label="${label}">
        ${options.map(([v, t]) => `<button type="button" class="chip${(values || []).includes(v) ? ' selected' : ''}" data-chip="${v}" aria-pressed="${(values || []).includes(v)}">${t}</button>`).join('')}
      </div>
      <input type="hidden" id="${id}" value="${esc((values || []).join(','))}">
    </div>`;

  const tagEditor = (tags) => `
    <div class="stack-sm">
      <span class="form-label">兴趣标签<span class="muted small">（最多 12 个，每个不超过 20 字，可自己输入）</span></span>
      <div class="tag-editor" id="tag-editor">
        <div class="tag-list" id="tag-list"></div>
        <input class="input tag-input" id="tag-input" maxlength="20" placeholder="输入标签后按回车添加" autocomplete="off">
      </div>
      <div class="chip-group" id="tag-suggest" aria-label="推荐标签">
        ${SUGGESTED.map(t => `<button type="button" class="chip chip-ghost" data-suggest="${esc(t)}">＋${esc(t)}</button>`).join('')}
      </div>
      <p class="tiny muted" id="tag-count"></p>
    </div>`;

  const basicFields = (p) => `
    <div class="form-section">
      <h2 class="section-title">基本信息</h2>
      <div class="field-grid">
        <label class="stack-sm"><span class="form-label">昵称</span><input class="input" id="pf-display-name" maxlength="40" value="${esc(p.display_name ?? '')}" placeholder="别人怎么称呼你"></label>
        ${select('pf-gender', '性别', GENDERS, p.gender)}
        <label class="stack-sm"><span class="form-label">出生日期</span><input class="input" id="pf-birth-date" type="date" value="${esc(p.birth_date ?? '')}" max="${new Date().toISOString().slice(0, 10)}"></label>
        <label class="stack-sm"><span class="form-label">常住城市</span><input class="input" id="pf-city" maxlength="40" value="${esc(p.city ?? '')}" placeholder="如：上海"></label>
        <label class="stack-sm"><span class="form-label">身高（厘米）</span><input class="input" id="pf-height" type="number" min="100" max="250" value="${esc(p.height_cm ?? '')}" placeholder="如：170"></label>
        ${select('pf-education', '学历', EDU, p.education_level)}
        <label class="stack-sm"><span class="form-label">职业</span><input class="input" id="pf-occupation" maxlength="60" value="${esc(p.occupation ?? '')}" placeholder="如：产品经理"></label>
      </div>
    </div>`;

  const prefFields = (p) => `
    <div class="form-section">
      <h2 class="section-title">我的期待</h2>
      <div class="stack">
        ${multi('pf-gender-preference', '想认识的人的性别', GENDERS, p.gender_preference)}
        ${multi('pf-relationship-status', '期待的恋爱状态', REL, p.relationship_status)}
        ${select('pf-wants-kids', '是否要孩子', KIDS, p.wants_kids)}
      </div>
    </div>`;

  const textFields = (p) => `
    <div class="form-section">
      <h2 class="section-title">关于我</h2>
      <div class="text-block"><textarea class="textarea" id="pf-intro" rows="4" maxlength="2000" placeholder="聊聊你的生活、兴趣和性格">${esc(p.intro ?? '')}</textarea></div>
    </div>
    <div class="form-section">
      <h2 class="section-title">我想认识的人</h2>
      <div class="text-block"><textarea class="textarea" id="pf-expect" rows="4" maxlength="2000" placeholder="你希望对方是什么样的人">${esc(p.expect ?? '')}</textarea></div>
    </div>`;

  const fullForm = (p, submitText) => `
    <div class="stack profile-form">
      ${basicFields(p)}
      <div class="form-section">${tagEditor(p.tags || [])}</div>
      ${prefFields(p)}
      ${textFields(p)}
      <div class="save-bar">
        <button class="btn btn-primary" id="pf-save">${submitText}</button>
        <button class="btn btn-outline" id="pf-cancel">取消</button>
      </div>
      <p class="tiny muted" id="pf-hint" role="status" aria-live="polite"></p>
    </div>`;

  /* 引导第一步：性别 + 标签（注册后立刻填，是「注册时可自定义标签」的落点） */
  const onboardStep1 = (p) => `
    <section class="onboard-page stack">
      ${D.head('先认识一下', '这两项会用于匹配，之后可以随时修改')}
      <div class="form-section">
        <h2 class="section-title">我是</h2>
        <div class="gender-options" id="ob-gender" role="group" aria-label="性别">
          ${GENDERS.map(([v, t]) => `<button type="button" class="gender-option${p.gender === v ? ' selected' : ''}" data-gender="${v}" aria-pressed="${p.gender === v}">${D.icon(v === 'female' ? 'female' : v === 'male' ? 'male' : 'person', 54)}<span>${t}</span></button>`).join('')}
        </div>
        <input type="hidden" id="ob-gender-value" value="${esc(p.gender ?? '')}">
      </div>
      <div class="form-section">${tagEditor(p.tags || [])}</div>
      <div class="save-bar">
        <button class="btn btn-primary" id="ob-next">下一步：完善资料</button>
        <button class="btn btn-ghost" id="ob-skip">稍后再填</button>
      </div>
    </section>`;

  const onboardStep2 = (p) => `
    <section class="stack" style="padding-top:13px">
      ${D.head('完善资料', '填得越完整，越容易遇到合适的人')}
      ${fullForm(p, '保存并进入首页')}
    </section>`;

  /* 读取表单当前值 —— 所有字段都从真实 state 出发，不预填任何样例文案 */
  function readForm() {
    const val = id => document.getElementById(id)?.value ?? '';
    const num = id => { const v = val(id); return v === '' ? null : Number(v); };
    const multiVal = id => (val(id) || '').split(',').map(s => s.trim()).filter(Boolean);
    return {
      display_name: val('pf-display-name').trim(),
      gender: val('pf-gender') || null,
      birth_date: val('pf-birth-date') || null,
      city: val('pf-city').trim(),
      height_cm: num('pf-height'),
      education_level: val('pf-education') || null,
      occupation: val('pf-occupation').trim(),
      relationship_status: multiVal('pf-relationship-status'),
      wants_kids: val('pf-wants-kids') || null,
      gender_preference: multiVal('pf-gender-preference'),
      tags: window.KB.normalizeTags(window.ProfileForm.readTags()),
      intro: val('pf-intro').trim(),
      expect: val('pf-expect').trim()
    };
  }

  /* 标签编辑器：回车添加、点 × 删除、点推荐直接加。全部前端即时反馈，保存时再由数据库约束兜底。 */
  let tags = [];
  function renderTags() {
    const list = document.getElementById('tag-list');
    if (!list) return;
    list.innerHTML = tags.map((t, i) => `<span class="tag-chip">${esc(t)}<button type="button" class="tag-remove" data-tag-index="${i}" aria-label="移除标签 ${esc(t)}">×</button></span>`).join('')
      || '<span class="tiny muted">还没有标签，上面输入或点下面的推荐</span>';
    const count = document.getElementById('tag-count');
    if (count) count.textContent = `已选 ${tags.length}/12 个`;
    const input = document.getElementById('tag-input');
    if (input) input.disabled = tags.length >= 12;
    document.querySelectorAll('[data-suggest]').forEach(btn => {
      btn.classList.toggle('used', tags.includes(btn.dataset.suggest));
    });
  }
  function addTag(raw) {
    const tag = String(raw || '').trim().slice(0, 20);
    if (!tag) return false;
    if (tags.length >= 12) { window.ProfileForm.toast('标签最多 12 个'); return false; }
    if (tags.includes(tag)) { window.ProfileForm.toast('这个标签已经有了'); return false; }
    tags.push(tag);
    renderTags();
    return true;
  }
  function removeTag(i) { tags.splice(i, 1); renderTags(); }

  window.ProfileForm = {
    toast: null,
    readTags: () => tags,
    initTags(initial) { tags = window.KB.normalizeTags(initial || []); renderTags(); },
    /* 绑定标签编辑器 + 多选 chip + 性别按钮。这些是页面内交互，不走全局委托，避免和 app.js 的 data-go 冲突。 */
    bind() {
      const input = document.getElementById('tag-input');
      if (input) {
        input.onkeydown = e => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            if (addTag(input.value)) input.value = '';
          } else if (e.key === 'Backspace' && !input.value && tags.length) {
            removeTag(tags.length - 1);
          }
        };
        input.onblur = () => { if (input.value.trim()) { if (addTag(input.value)) input.value = ''; } };
      }
      document.getElementById('tag-list')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-tag-index]');
        if (btn) removeTag(Number(btn.dataset.tagIndex));
      });
      document.getElementById('tag-suggest')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-suggest]');
        if (btn) addTag(btn.dataset.suggest);
      });
      document.querySelectorAll('[data-multi]').forEach(group => {
        const hidden = document.getElementById(group.dataset.multi);
        group.addEventListener('click', e => {
          const chip = e.target.closest('[data-chip]');
          if (!chip) return;
          chip.classList.toggle('selected');
          const on = chip.classList.contains('selected');
          chip.setAttribute('aria-pressed', on);
          hidden.value = [...group.querySelectorAll('.chip.selected')].map(c => c.dataset.chip).join(',');
        });
      });
      document.getElementById('ob-gender')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-gender]');
        if (!btn) return;
        document.querySelectorAll('#ob-gender [data-gender]').forEach(n => { n.classList.remove('selected'); n.setAttribute('aria-pressed', 'false'); });
        btn.classList.add('selected'); btn.setAttribute('aria-pressed', 'true');
        document.getElementById('ob-gender-value').value = btn.dataset.gender;
      });
    },
    readForm,
    onboardStep1,
    onboardStep2,
    fullForm,
    /* 提交：真实写库。成功后由调用方决定跳转。 */
    async submit(extra = {}) {
      const patch = { ...readForm(), ...extra };
      return await window.KB.saveProfile(patch);
    }
  };
})();
