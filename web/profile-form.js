/* 资料编辑页 + 注册引导：全部字段走真实后端，不写死样例数据。 */
(() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const GENDERS = [['female', '女生'], ['male', '男生'], ['nonbinary', '非二元'], ['undisclosed', '不透露']];
  const EDU = [['high_school', '高中'], ['associate', '大专'], ['bachelor', '本科'], ['master', '硕士'], ['doctorate', '博士'], ['prefer_not_to_say', '不透露']];
  const KIDS = [['yes', '想要'], ['maybe', '看情况'], ['no', '不想要'], ['undecided', '还没想好']];
  const REL = [['casual', '轻松认识'], ['short_term', '短期关系'], ['long_term', '长期关系'], ['marriage', '以结婚为目标'], ['open', '开放']];
  /* 推荐标签只是快捷入口，用户可以完全自己输入 —— 这是「自定义标签」的关键。 */
  const SUGGESTED = ['看展', '咖啡', '散步', '电影', '音乐', '旅行', '运动', '读书', '做饭', '宠物', '摄影', '桌游'];
  /* 照片区常量：张数上限与引导 photos 屏一致（real-flow.js 里的 3），
     体积上限与 cloud.js 的 MAX_PHOTO_BYTES 一致。压缩参数见 compressImage。 */
  const MAX_PHOTOS = 3;
  const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
  const COMPRESS_MAX_SIDE = 1600;
  const COMPRESS_QUALITY = 0.82;
  /* ---------- 照片压缩（零依赖，参考开源做法） ----------
   * 上传前用 canvas 重绘：最长边 ≤1600、输出 image/jpeg 质量 0.82。
   * 重绘天然丢掉 EXIF；朝向用 createImageBitmap(from-image) 校正，失败回退 Image+objectURL。
   * gif 直通不压缩（避免丢动画）。依赖全部可从 deps 注入，便于测试打桩。 */
  async function compressImage(file, deps = {}) {
    const type = String((file && file.type) || '');
    if (type === 'image/gif') return { blob: file, original: true, reason: 'gif-passthrough' };
    if (!/^image\//.test(type)) throw new Error('只支持图片格式');
    const resolveBitmap = deps.createImageBitmap
      || (typeof createImageBitmap === 'function' ? createImageBitmap : null);
    const Url = deps.URL || (typeof URL !== 'undefined' ? URL : null);
    const ImageCtor = deps.Image || (typeof Image === 'function' ? Image : null);
    const makeCanvas = deps.createCanvas
      || (typeof document !== 'undefined' && document.createElement ? () => document.createElement('canvas') : null);
    let source = null, width = 0, height = 0;
    const failOpen = reason => ({ blob: file, original: true, reason });
    try {
      if (resolveBitmap) {
        source = await resolveBitmap(file, { imageOrientation: 'from-image' });
        width = source.width; height = source.height;
      } else throw new Error('no-createImageBitmap');
    } catch (_) {
      if (source && source.close) { try { source.close(); } catch (__) {} }
      source = null;
      /* 回退：Image + objectURL（objectURL 本身不带 EXIF 方向问题，重绘即去 EXIF） */
      if (!Url || !Url.createObjectURL || !ImageCtor || !makeCanvas) return failOpen('decode-unavailable');
      try {
        const objectUrl = Url.createObjectURL(file);
        source = await new Promise((resolve, reject) => {
          const img = new ImageCtor();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error('image-load-failed'));
          img.src = objectUrl;
        });
        width = source.naturalWidth || source.width;
        height = source.naturalHeight || source.height;
        if (Url.revokeObjectURL) Url.revokeObjectURL(objectUrl);
      } catch (_) {
        return failOpen('decode-failed');
      }
    }
    if (!width || !height || !makeCanvas) {
      if (source && source.close) { try { source.close(); } catch (_) {} }
      return failOpen('no-geometry');
    }
    const scale = Math.min(1, COMPRESS_MAX_SIDE / Math.max(width, height));
    const tw = Math.max(1, Math.round(width * scale));
    const th = Math.max(1, Math.round(height * scale));
    try {
      const canvas = makeCanvas();
      canvas.width = tw; canvas.height = th;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(source, 0, 0, tw, th);
      if (source.close) { try { source.close(); } catch (_) {} }
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob(b => (b ? resolve(b) : reject(new Error('toBlob-failed'))), 'image/jpeg', COMPRESS_QUALITY);
      });
      return { blob, original: false, width: tw, height: th };
    } catch (_) {
      if (source && source.close) { try { source.close(); } catch (__) {} }
      return failOpen('canvas-failed');
    }
  }

  /* 压缩产物要有可读的文件名/类型；File 构造不可用时退化为附加属性的 Blob。 */
  function makeUploadPayload(compressed, originalFile) {
    if (compressed.original) return originalFile;
    const base = String(originalFile.name || 'photo').replace(/\.[^.]+$/, '');
    const name = base + '.jpg';
    const blob = compressed.blob;
    if (typeof File === 'function') { try { return new File([blob], name, { type: 'image/jpeg' }); } catch (_) {} }
    try { blob.name = name; blob.type = 'image/jpeg'; } catch (_) {}
    return blob;
  }

  /* ---------- 资料页照片区 ---------- */
  function photoSectionInnerHtml(opts = {}) {
    const photos = (opts.photos || []).slice(0, MAX_PHOTOS);
    const pending = opts.pending || [];
    const canUpload = !!opts.canUpload;
    const hasPrimary = photos.some(p => p.is_primary);
    const tiles = photos.map((f, i) => {
      const isPrimary = f.is_primary || (!hasPrimary && i === 0);
      return `<div class="photo-tile">
        ${f._url ? `<img src="${esc(f._url)}" alt="${esc(f.display_name || '我的照片')}">` : '<span class="tiny muted">已上传</span>'}
        <button type="button" class="photo-close" aria-label="删除照片" data-pf-remove="${esc(f.id)}">×</button>
        ${!isPrimary ? '<button type="button" class="text-link photo-set-primary" data-pf-primary="' + esc(f.id) + '" style="position:absolute;bottom:6px;left:6px;background:#ffffffdb;color:#47617c;font-size:10px;padding:4px 7px;border-radius:6px;width:auto;min-height:0">设为首图</button>' : ''}
        ${isPrimary ? '<span class="photo-caption">首图</span>' : ''}
      </div>`;
    }).join('');
    const pendingTiles = pending.map(t => t.status === 'failed'
      ? `<div class="photo-tile"><span class="tiny muted">上传失败</span><button type="button" class="text-link" data-pf-retry="${esc(t.key)}" style="position:absolute;top:6px;left:6px;background:#ffffffdb;color:#47617c;font-size:10px;padding:3px 6px;border-radius:6px;width:auto;min-height:0">重试</button><span class="photo-caption">${esc(t.message || '上传失败')}</span></div>`
      : '<div class="photo-tile" aria-busy="true"><span class="tiny muted">上传中…</span></div>').join('');
    const room = Math.max(0, MAX_PHOTOS - photos.length - pending.length);
    const addTile = room ? Array.from({ length: room }, () =>
      `<button type="button" class="photo-tile${canUpload ? '' : ' is-disabled'}" data-pf-add aria-label="添加照片"${canUpload ? '' : ' aria-disabled="true"'}>＋</button>`).join('') : '';
    const hint = canUpload
      ? `已上传 ${photos.length}/${MAX_PHOTOS} 张，首图将作为头像展示；单张不超过 10MB`
      : esc(opts.disabledReason || '当前不能上传照片');
    return `<span class="form-label">照片<span class="muted small">（最多 ${MAX_PHOTOS} 张）</span></span>
      <div class="photo-strip" id="pf-photo-strip">${tiles}${pendingTiles}${addTile}</div>
      <input type="file" id="pf-photo-file" accept="image/jpeg,image/png,image/webp,image/gif" multiple hidden>
      <p class="tiny muted" id="pf-photo-hint" role="status" aria-live="polite">${hint}</p>`;
  }
  function photoSectionHtml(opts = {}) {
    return `<div class="stack-sm" id="pf-photos">${photoSectionInnerHtml(opts)}</div>`;
  }

  /* 挂载照片区交互：列表加载、多选上传（压缩）、设为首图、删除（二次确认）、失败重试。
   * deps = { KB, toast, confirm }；opts = { photos?, canUpload, disabledReason }。
   * 返回 { session, refresh } 方便调用方/测试观察状态。 */
  function mountPhotos(opts = {}, deps = {}) {
    const container = typeof document === 'undefined' ? null : document.getElementById('pf-photos');
    const KB = deps.KB || (typeof window !== 'undefined' ? window.KB : null);
    const toast = deps.toast || (msg => { if (window.ProfileForm.toast) window.ProfileForm.toast(msg); });
    const confirmFn = deps.confirm || (msg => (typeof confirm === 'function' ? confirm(msg) : true));
    const canUpload = !!opts.canUpload;
    const disabledReason = opts.disabledReason || '';
    const session = { photos: opts.photos ? opts.photos.slice(0, MAX_PHOTOS) : [], pending: [], seq: 0 };

    /* 首屏必须去库里捞一次：调用方传进来的 opts.photos 往往是「已经渲染过但没带 _url」
       甚至就是空数组（[] 是真值），只判断 !opts.photos 会让照片区永远停在占位格。
       并发保护：每轮刷新领一个序号，只有最新一轮的结果能落到 DOM，
       避免「首屏刷新」的旧结果盖掉「上传/删除后刷新」的新结果，也避免重复重绘。 */
    let refreshSeq = 0;

    async function refresh() {
      const seq = ++refreshSeq;
      if (!KB || typeof KB.listFiles !== 'function') return seq;
      try {
        const rows = await KB.listFiles();
        const photos = (Array.isArray(rows) ? rows : []).slice(0, MAX_PHOTOS);
        await Promise.all(photos.map(async p => {
          try { p._url = typeof KB.signedUrl === 'function' ? await KB.signedUrl(p) : null; } catch (_) { p._url = null; }
        }));
        /* 期间又有新一轮刷新启动了：这一轮的结果已经过时，不要写回 session */
        if (seq !== refreshSeq) return seq;
        session.photos = photos;
      } catch (err) {
        console.warn('[profile photos]', err && err.message || err);
      }
      return seq;
    }

    /* 刷新 + 重绘：只在仍是最新一轮时重绘，取代「refresh 后紧跟 render」的两次绘制。 */
    async function refreshAndRender() {
      const seq = await refresh();
      if (seq === refreshSeq) render();
    }

    function render() {
      if (!container) return;
      container.innerHTML = photoSectionInnerHtml({ photos: session.photos, pending: session.pending, canUpload, disabledReason });
    }

    async function runUpload(entry) {
      entry.status = 'uploading'; render();
      let uploaded = false;
      try {
        if (!/^image\//.test(String(entry.file.type || ''))) throw new Error('只支持图片格式');
        const compressed = await compressImage(entry.file, deps.compress || {});
        const payload = makeUploadPayload(compressed, entry.file);
        if ((payload.size || 0) > MAX_UPLOAD_BYTES) throw new Error('压缩后仍超过 10MB，请换一张更清晰适度的照片');
        const results = await KB.uploadFiles([payload]);
        const r = results && results[0];
        if (!r || r.error) throw new Error((r && r.error) || '上传失败');
        session.pending = session.pending.filter(p => p.key !== entry.key);
        await refreshAndRender();
        uploaded = true;
        toast('已上传照片');
      } catch (err) {
        entry.status = 'failed';
        entry.message = (err && err.message) || '上传失败';
      }
      /* 成功路径已由 refreshAndRender 画过一次，这里只补失败态，避免同帧双绘 */
      if (!uploaded) render();
    }

    async function onFiles(fileList) {
      const files = [...(fileList || [])];
      if (!files.length) return;
      if (!canUpload) { toast(disabledReason || '当前不能上传照片'); return; }
      const room = Math.max(0, MAX_PHOTOS - session.photos.length - session.pending.length);
      if (!room) { toast(`最多 ${MAX_PHOTOS} 张照片，请先删除再添加`); return; }
      if (files.length > room) toast(`还能再传 ${room} 张，超出上限的 ${files.length - room} 张已忽略`);
      const batch = files.slice(0, room).map(file => ({ key: 'u' + (++session.seq), file, status: 'uploading', message: '' }));
      session.pending.push(...batch);
      render();
      for (const entry of batch) await runUpload(entry);
    }

    async function setPrimary(id) {
      const row = session.photos.find(f => String(f.id) === String(id));
      if (!row) return;
      try {
        await KB.setPrimaryPhoto(row);
        await refreshAndRender();
        toast('已设为首图');
      } catch (err) { if (typeof window.toastError === 'function') window.toastError('设置失败：' + ((err && err.message) || '未知错误'), { requestId: err && err.requestId, code: err && err.code }); else toast('设置失败：' + ((err && err.message) || '未知错误')); }
    }

    async function removePhoto(id) {
      const row = session.photos.find(f => String(f.id) === String(id));
      if (!row) return;
      if (!confirmFn('确定删除这张照片？此操作不可恢复。')) return;
      try {
        await KB.deleteFile(row);
        /* 云端删掉文件后本地 blob 缓存也要跟着撤（KB.deleteFile 已 revoke，这里兜底） */
        if (typeof KB.revokePhotoUrl === 'function') KB.revokePhotoUrl(row);
        await refreshAndRender();
        toast('已删除');
      } catch (err) { if (typeof window.toastError === 'function') window.toastError('删除失败：' + ((err && err.message) || '未知错误'), { requestId: err && err.requestId, code: err && err.code }); else toast('删除失败：' + ((err && err.message) || '未知错误')); }
    }

    function retry(key) {
      const entry = session.pending.find(p => p.key === key);
      if (!entry) return;
      runUpload(entry);
    }

    function pickFile() {
      if (!canUpload) { toast(disabledReason || '当前不能上传照片'); return; }
      const input = container && container.querySelector ? container.querySelector('#pf-photo-file') : null;
      if (input && typeof input.click === 'function') input.click();
    }

    if (container) {
      render();
      container.onclick = e => {
        const t = e && e.target;
        if (!t || typeof t.closest !== 'function') return;
        if (t.closest('[data-pf-add]')) return pickFile();
        const primary = t.closest('[data-pf-primary]'); if (primary) return setPrimary(primary.dataset.pfPrimary);
        const remove = t.closest('[data-pf-remove]'); if (remove) return removePhoto(remove.dataset.pfRemove);
        const retryBtn = t.closest('[data-pf-retry]'); if (retryBtn) return retry(retryBtn.dataset.pfRetry);
      };
      const input = container.querySelector ? container.querySelector('#pf-photo-file') : null;
      if (input) input.onchange = e => {
        const files = e && e.target && e.target.files ? [...e.target.files] : [];
        try { e.target.value = ''; } catch (_) {}
        onFiles(files);
      };
      /* 挂载即刷新（无条件）：opts.photos 哪怕是空数组也是真值，旧判断让首屏
         永远看不到已上传的照片。先用调用方数据画一遍，再由刷新结果覆盖。 */
      refreshAndRender();
    }
    return { session, refresh, refreshAndRender, render, onFiles, runUpload };
  }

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

  const basicFields = (p, photoOpts) => `
    <div class="form-section">
      <h2 class="section-title">基本信息</h2>
      ${photoOpts ? photoSectionHtml(photoOpts) : ''}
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

  const fullForm = (p, submitText, photoOpts) => `
    <div class="stack profile-form">
      ${basicFields(p, photoOpts)}
      <div class="form-section">${tagEditor(p.tags || [])}</div>
      ${prefFields(p)}
      ${textFields(p)}
      <div class="save-bar">
        <button class="btn btn-primary" id="pf-save">${submitText}</button>
        <button class="btn btn-outline" id="pf-cancel">取消</button>
      </div>
      <p class="tiny muted" id="pf-hint" role="status" aria-live="polite"></p>
    </div>`;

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
      || '<span class="tiny muted">还没有添加标签，快来上面输入或点推荐吧</span>';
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
    fullForm,
    /* 资料页照片区 */
    MAX_PHOTOS,
    MAX_UPLOAD_BYTES,
    compressImage,
    photoSectionHtml,
    mountPhotos,
    /* 提交：真实写库。成功后由调用方决定跳转。 */
    async submit(extra = {}) {
      const patch = { ...readForm(), ...extra };
      return await window.KB.saveProfile(patch);
    }
  };
})();
