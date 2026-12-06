'use strict';

/*
 * 资料编辑页照片区回归（零依赖：vm + 最小 DOM 桩）。
 * 覆盖：compressImage 的尺寸/质量/格式决策与回退、照片区 HTML（上限/首图/禁用提示）、
 * mountPhotos 的上传/重试/设为首图/删除交互，以及 app.js profile-edit 的渲染接线。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const profileFormSource = fs.readFileSync(path.join(__dirname, '..', 'profile-form.js'), 'utf8');
const appSource = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

/* ---------- profile-form.js 装载（可选注入 canvas/bitmap 桩） ---------- */
function loadProfileForm(extra = {}) {
  const KB = extra.KB || { normalizeTags: t => (Array.isArray(t) ? t : []) };
  const window = { KB };
  const containers = extra.containers || {};
  const document = extra.document || {
    getElementById: id => containers[id] || null,
    createElement: tag => ({ tag, width: 0, height: 0, getContext: () => ({ drawImage() {} }), toBlob() {} })
  };
  const toasts = [];
  const context = {
    window,
    document,
    console: { warn() {}, error() {}, info() {} },
    KB,
    esc: escapeHtml,
    Promise, Object, Array, String, Number, Math, JSON, Set, Map, Boolean,
    toast: msg => toasts.push(msg)
  };
  for (const key of ['createImageBitmap', 'Image', 'URL', 'File', 'confirm']) {
    if (extra[key] !== undefined) context[key] = extra[key];
  }
  vm.runInNewContext(profileFormSource, context, { filename: 'profile-form.js' });
  return { PF: window.ProfileForm, toasts, context };
}

/* ---------- compressImage ---------- */

test('compressImage：gif 直通，不解码不重绘', async () => {
  let bitmapCalls = 0;
  const { PF } = loadProfileForm({ createImageBitmap: async () => { bitmapCalls++; return {}; } });
  const gif = { name: 'a.gif', type: 'image/gif', size: 5000 };
  const out = await PF.compressImage(gif, {});
  assert.equal(out.blob, gif, 'gif 必须原样返回（保留动画）');
  assert.equal(out.original, true);
  assert.equal(bitmapCalls, 0);
});

test('compressImage：非图片直接报错', async () => {
  const { PF } = loadProfileForm({});
  await assert.rejects(() => PF.compressImage({ name: 'a.pdf', type: 'application/pdf' }, {}), /图片/);
});

test('compressImage：超长边按 1600 缩放，输出 jpeg 质量 0.82，朝向走 from-image', async () => {
  const seen = {};
  const jpegBlob = { size: 400000, type: 'image/jpeg' };
  const bitmap = { width: 4000, height: 3000, closed: false, close() { this.closed = true; } };
  const canvas = {
    width: 0, height: 0,
    getContext: kind => { seen.contextKind = kind; return { drawImage: (...args) => { seen.drawArgs = args; } }; },
    toBlob: (cb, type, q) => { seen.toBlobType = type; seen.toBlobQuality = q; cb(jpegBlob); }
  };
  const { PF } = loadProfileForm({
    createImageBitmap: async (file, opts) => { seen.bitmapOpts = opts; return bitmap; },
    Image: function () {}
  });
  const file = { name: 'big.png', type: 'image/png', size: 9000000 };
  const out = await PF.compressImage(file, { createCanvas: () => canvas });
  assert.equal(seen.bitmapOpts.imageOrientation, 'from-image', '必须用 from-image 校正 EXIF 方向');
  assert.equal(canvas.width, 1600);
  assert.equal(canvas.height, 1200);
  assert.equal(seen.toBlobType, 'image/jpeg');
  assert.equal(seen.toBlobQuality, 0.82);
  assert.equal(out.blob, jpegBlob);
  assert.equal(out.original, false);
  assert.equal(out.width, 1600);
  assert.equal(out.height, 1200);
  assert.equal(bitmap.closed, true, 'bitmap 用完要 close');
});

test('compressImage：小图不放大，但仍重绘为 jpeg（去 EXIF）', async () => {
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({ drawImage() {} }),
    toBlob: (cb, type, q) => cb({ size: 120000, type })
  };
  const { PF } = loadProfileForm({ createImageBitmap: async () => ({ width: 800, height: 600, close() {} }) });
  const out = await PF.compressImage({ name: 's.jpg', type: 'image/jpeg', size: 500000 }, { createCanvas: () => canvas });
  assert.equal(canvas.width, 800);
  assert.equal(canvas.height, 600);
  assert.equal(out.blob.type, 'image/jpeg');
  assert.equal(out.original, false);
});

test('compressImage：createImageBitmap 失败回退 Image + objectURL', async () => {
  const urls = [];
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({ drawImage() {} }),
    toBlob: (cb, type) => cb({ size: 90000, type })
  };
  function FakeImage() {
    this.src = '';
    Object.defineProperty(this, 'src', {
      set(value) { urls.push(value); setTimeout(() => { this.naturalWidth = 2000; this.naturalHeight = 1000; this.onload(); }, 0); }
    });
  }
  const { PF } = loadProfileForm({
    createImageBitmap: async () => { throw new Error('nope'); },
    Image: FakeImage,
    URL: { createObjectURL: () => 'blob:fake-1', revokeObjectURL: () => { urls.push('revoked'); } }
  });
  const out = await PF.compressImage({ name: 'x.heic', type: 'image/heic', size: 1000 }, { createCanvas: () => canvas });
  assert.ok(urls.includes('blob:fake-1'), '回退路径要建 objectURL');
  assert.ok(urls.includes('revoked'), '用完要 revoke');
  assert.equal(out.original, false);
  assert.equal(canvas.width, 1600, '2000x1000 压到 1600x800');
  assert.equal(canvas.height, 800);
});

test('compressImage：解码与回退都不可用时原样上传，不阻断', async () => {
  const { PF } = loadProfileForm({ createImageBitmap: async () => { throw new Error('boom'); } });
  const file = { name: 'x.png', type: 'image/png', size: 100 };
  const out = await PF.compressImage(file, {});
  assert.equal(out.blob, file);
  assert.equal(out.original, true);
});

/* ---------- photoSectionHtml ---------- */

test('照片区 HTML：空库渲染 3 个「+」占位格并说明首图规则', () => {
  const { PF } = loadProfileForm({});
  const html = PF.photoSectionHtml({ photos: [], canUpload: true });
  assert.match(html, /photo-strip/);
  assert.equal((html.match(/data-pf-add/g) || []).length, 3, '上限与引导 photos 屏一致 = 3');
  assert.match(html, /首图将作为头像展示/);
  assert.match(html, /accept="image\/jpeg,image\/png,image\/webp,image\/gif" multiple hidden/);
});

test('照片区 HTML：首图角标、设为首图与删除按钮', () => {
  const { PF } = loadProfileForm({});
  const photos = [
    { id: 'r1', display_name: 'a.jpg', content_type: 'image/jpeg', _url: 'https://cdn/a.jpg', is_primary: true },
    { id: 'r2', display_name: 'b.jpg', content_type: 'image/jpeg', is_primary: false }
  ];
  const html = PF.photoSectionHtml({ photos, canUpload: true });
  assert.match(html, /<img src="https:\/\/cdn\/a\.jpg"/);
  assert.match(html, /photo-caption">首图/);
  assert.equal((html.match(/data-pf-primary="r2"/g) || []).length, 1, '非首图给「设为首图」');
  assert.equal((html.match(/data-pf-remove=/g) || []).length, 2, '每张都能删');
  assert.equal((html.match(/data-pf-add/g) || []).length, 1, '3 张上限还剩 1 格');
  assert.equal((html.match(/photo-caption">首图/g) || []).length, 1, '只有一张首图角标');
});

test('照片区 HTML：满 3 张不再出现「+」格', () => {
  const { PF } = loadProfileForm({});
  const photos = ['a', 'b', 'c'].map((n, i) => ({ id: n, display_name: n + '.jpg', content_type: 'image/jpeg', is_primary: i === 0 }));
  const html = PF.photoSectionHtml({ photos, canUpload: true });
  assert.doesNotMatch(html, /data-pf-add/);
});

test('照片区 HTML：演示/未登录时占位格禁用并显示中文说明', () => {
  const { PF } = loadProfileForm({});
  const html = PF.photoSectionHtml({ photos: [], canUpload: false, disabledReason: '演示模式不能上传照片，登录后即可管理头像与照片' });
  assert.match(html, /aria-disabled="true"/);
  assert.match(html, /演示模式不能上传照片/);
});

/* ---------- mountPhotos 交互 ---------- */

function makeContainer() {
  const fileInput = { onchange: null, value: 'stale', click() { this.clicked = (this.clicked || 0) + 1; } };
  return {
    innerHTML: '',
    onclick: null,
    fileInput,
    querySelector: sel => (sel === '#pf-photo-file' ? fileInput : null)
  };
}
function clickTarget(map) {
  return { target: { closest: sel => map[sel] || null } };
}
function fakeKb(rows) {
  return {
    listFiles: async () => rows.map(r => ({ ...r })),
    signedUrl: async row => 'https://cdn/' + row.id,
    uploadFiles: async files => { fakeKb.last = files; return files.map(f => ({ name: f.name, ok: true, row: { id: 'new-' + f.name } })); },
    setPrimaryPhoto: async row => { fakeKb.primary = row.id; return row; },
    deleteFile: async row => { fakeKb.deleted = row.id; return true; }
  };
}

test('mountPhotos：加载照片列表并渲染缩略图（listFiles + signedUrl）', async () => {
  const container = makeContainer();
  const { PF } = loadProfileForm({ containers: { 'pf-photos': container } });
  const KB = fakeKb([{ id: 'p1', display_name: 'first.jpg', content_type: 'image/jpeg', is_primary: true }]);
  const h = PF.mountPhotos({ canUpload: true }, { KB, toast: () => {}, confirm: () => true });
  await h.refresh();
  h.render();
  assert.match(container.innerHTML, /photo-strip/);
  assert.match(container.innerHTML, /https:\/\/cdn\/p1/);
  assert.match(container.innerHTML, /首图/);
});

test('mountPhotos：多选上传逐张走压缩与 uploadFiles，成功后刷新网格', async () => {
  const container = makeContainer();
  const { PF } = loadProfileForm({ containers: { 'pf-photos': container } });
  const KB = fakeKb([]);
  const toasts = [];
  const h = PF.mountPhotos({ photos: [], canUpload: true }, { KB, toast: m => toasts.push(m), confirm: () => true });
  const files = [
    { name: 'a.png', type: 'image/png', size: 200000 },
    { name: 'b.gif', type: 'image/gif', size: 300000 }
  ];
  await h.onFiles(files);
  assert.equal((fakeKb.last || []).length, 1, 'uploadFiles 每张独立调用一次，最后一次是 b.gif');
  assert.equal(fakeKb.last[0].name, 'b.gif');
  assert.equal(toasts.filter(t => t.includes('已上传照片')).length, 2);
  assert.doesNotMatch(container.innerHTML, /上传失败/, '成功后不应残留失败态');
});

test('mountPhotos：超出上限只传剩余名额并给中文提示', async () => {
  const container = makeContainer();
  const { PF } = loadProfileForm({ containers: { 'pf-photos': container } });
  const KB = fakeKb([{ id: 'p1', display_name: 'x.jpg', content_type: 'image/jpeg', is_primary: true }]);
  const toasts = [];
  const h = PF.mountPhotos({ photos: [{ id: 'p1', display_name: 'x.jpg', content_type: 'image/jpeg', is_primary: true }], canUpload: true }, { KB, toast: m => toasts.push(m), confirm: () => true });
  await h.onFiles([
    { name: 'a.jpg', type: 'image/jpeg', size: 1000 },
    { name: 'b.jpg', type: 'image/jpeg', size: 1000 },
    { name: 'c.jpg', type: 'image/jpeg', size: 1000 }
  ]);
  assert.ok(toasts.some(t => /还能再传 2 张，超出上限的 1 张已忽略/.test(t)), toasts.join('|'));
});

test('mountPhotos：满 3 张时拒绝继续上传并提示', async () => {
  const container = makeContainer();
  const { PF } = loadProfileForm({ containers: { 'pf-photos': container } });
  const KB = fakeKb([]);
  const toasts = [];
  const photos = ['p1', 'p2', 'p3'].map((id, i) => ({ id, display_name: id + '.jpg', content_type: 'image/jpeg', is_primary: i === 0 }));
  let uploaded = 0;
  KB.uploadFiles = async files => { uploaded += files.length; return files.map(f => ({ name: f.name, ok: true })); };
  const h = PF.mountPhotos({ photos, canUpload: true }, { KB, toast: m => toasts.push(m), confirm: () => true });
  await h.onFiles([{ name: 'more.jpg', type: 'image/jpeg', size: 1000 }]);
  assert.equal(uploaded, 0);
  assert.ok(toasts.some(t => /最多 3 张照片/.test(t)));
});

test('mountPhotos：gif 超过 10MB 直接失败提示，不发起上传', async () => {
  const container = makeContainer();
  const { PF } = loadProfileForm({ containers: { 'pf-photos': container } });
  const KB = fakeKb([]);
  let uploaded = 0;
  KB.uploadFiles = async files => { uploaded += files.length; return files.map(f => ({ name: f.name, ok: true })); };
  const h = PF.mountPhotos({ photos: [], canUpload: true }, { KB, toast: () => {}, confirm: () => true });
  await h.onFiles([{ name: 'big.gif', type: 'image/gif', size: 11 * 1024 * 1024 }]);
  assert.equal(uploaded, 0, 'gif 不压缩，超限文件不应进存储桶');
  assert.match(container.innerHTML, /压缩后仍超过 10MB/);
  assert.match(container.innerHTML, /data-pf-retry/);
});

test('mountPhotos：上传失败显示重试，点重试成功后清掉失败态', async () => {
  const container = makeContainer();
  const { PF } = loadProfileForm({ containers: { 'pf-photos': container } });
  const KB = fakeKb([]);
  let attempt = 0;
  KB.uploadFiles = async files => {
    attempt += 1;
    if (attempt === 1) return files.map(f => ({ name: f.name, error: '网络错误' }));
    return files.map(f => ({ name: f.name, ok: true, row: { id: 'ok-1' } }));
  };
  const h = PF.mountPhotos({ photos: [], canUpload: true }, { KB, toast: () => {}, confirm: () => true });
  await h.onFiles([{ name: 'a.jpg', type: 'image/jpeg', size: 1000 }]);
  assert.match(container.innerHTML, /上传失败/);
  assert.match(container.innerHTML, /网络错误/);
  assert.match(container.innerHTML, /data-pf-retry="u1"/);
  container.onclick(clickTarget({ '[data-pf-retry]': { dataset: { pfRetry: 'u1' } } }));
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(attempt, 2, '重试再次调用 uploadFiles');
});

test('mountPhotos：设为首图调用 setPrimaryPhoto，删除要二次确认', async () => {
  const container = makeContainer();
  const { PF } = loadProfileForm({ containers: { 'pf-photos': container } });
  const rows = [
    { id: 'p1', display_name: 'a.jpg', content_type: 'image/jpeg', is_primary: true },
    { id: 'p2', display_name: 'b.jpg', content_type: 'image/jpeg', is_primary: false }
  ];
  const KB = fakeKb(rows);
  const toasts = [];
  let confirmed = false;
  PF.mountPhotos({ photos: rows, canUpload: true }, { KB, toast: m => toasts.push(m), confirm: () => confirmed });
  container.onclick(clickTarget({ '[data-pf-primary]': { dataset: { pfPrimary: 'p2' } } }));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(fakeKb.primary, 'p2');
  assert.ok(toasts.some(t => t === '已设为首图'));

  /* 删除：用户取消则不动 */
  confirmed = false;
  container.onclick(clickTarget({ '[data-pf-remove]': { dataset: { pfRemove: 'p1' } } }));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(fakeKb.deleted, undefined, '取消确认后不能删');

  confirmed = true;
  container.onclick(clickTarget({ '[data-pf-remove]': { dataset: { pfRemove: 'p1' } } }));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(fakeKb.deleted, 'p1');
  assert.ok(toasts.some(t => t === '已删除'));
});

test('mountPhotos：禁用态点「+」给出可读提示而不是无响应', () => {
  const container = makeContainer();
  const { PF } = loadProfileForm({ containers: { 'pf-photos': container } });
  const KB = fakeKb([]);
  const toasts = [];
  PF.mountPhotos({ photos: [], canUpload: false, disabledReason: '登录后可上传和管理照片' }, { KB, toast: m => toasts.push(m), confirm: () => true });
  container.onclick(clickTarget({ '[data-pf-add]': {} }));
  assert.deepEqual(toasts, ['登录后可上传和管理照片']);
  assert.equal(container.fileInput.clicked || 0, 0, '禁用态不应拉起文件选择');
});

test('mountPhotos：canUpload 时点「+」拉起文件选择，选择后触发上传', async () => {
  const container = makeContainer();
  const { PF } = loadProfileForm({ containers: { 'pf-photos': container } });
  const KB = fakeKb([]);
  PF.mountPhotos({ photos: [], canUpload: true }, { KB, toast: () => {}, confirm: () => true });
  container.onclick(clickTarget({ '[data-pf-add]': {} }));
  assert.equal(container.fileInput.clicked, 1);
  const input = container.fileInput;
  input.files = [{ name: 'a.jpg', type: 'image/jpeg', size: 1000 }];
  input.onchange({ target: input });
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal((fakeKb.last || []).length, 1);
  assert.equal(container.fileInput.value, '', '选完要清空 input.value，允许重复选同一张');
});

/* ---------- app.js profile-edit 接线 ---------- */

function loadAppWithProfileForm(kbOverrides = {}) {
  const KB = Object.assign({
    session: { user: { id: 'u1' } },
    mode: 'cloud',
    normalizeTags: t => (Array.isArray(t) ? t : []),
    listFiles: async () => [],
    signedUrl: async () => null,
    uploadFiles: async () => [],
    setPrimaryPhoto: async () => ({}),
    deleteFile: async () => true
  }, kbOverrides);
  const known = new Map();
  const appEl = {
    id: 'app', _html: '', textContent: '',
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
  const document = {
    getElementById(id) {
      if (id === 'app') return appEl;
      if (known.has(id)) return known.get(id);
      return null;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    createElement: tag => ({ tag, width: 0, height: 0, getContext: () => ({ drawImage() {} }), toBlob() {} }),
    body: { appendChild() {} }
  };
  const window = {
    D: { icon: () => '<svg></svg>', head: (title, sub) => `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(sub || '')}</p>` },
    KB,
    API: {},
    SCREENS: [{ id: 'home', html: () => 'home', title: '', nav: '', tab: 'home' }],
    RealFlow: { bootstrap: async () => ({ entry: 'home' }) },
    addEventListener() {}
  };
  window.ProfileForm = window.ProfileForm || {};
  const context = {
    window,
    document,
    location: { search: '', hostname: 'localhost', reload() {} },
    history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {} },
    crypto: { randomUUID: () => 'uuid-test' },
    URLSearchParams, Promise, Object, Array, String, Number, Math, JSON, Set, Map, Boolean,
    console: { info() {}, warn() {}, error() {} },
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 5)),
    clearTimeout,
    confirm: () => true,
    KB,
    D: window.D
  };
  vm.runInNewContext(profileFormSource, context, { filename: 'profile-form.js' });
  context.ProfileForm = window.ProfileForm;
  vm.runInNewContext(appSource, context, { filename: 'app.js' });
  return { window, KB, context, appEl };
}

test('profile-edit 渲染：照片区 HTML 出现在编辑资料页', () => {
  const { window } = loadAppWithProfileForm();
  const files = [
    { id: 'p1', display_name: 'a.jpg', content_type: 'image/jpeg', _url: 'https://cdn/a.jpg', is_primary: true, size_bytes: 10 },
    { id: 'p2', display_name: 'b.jpg', content_type: 'image/jpeg', size_bytes: 10 },
    { id: 'p3', display_name: 'doc.pdf', content_type: 'application/pdf', size_bytes: 10 }
  ];
  window.state.files = files;
  const screen = window.SCREENS.find(s => s.id === 'profile-edit');
  const html = screen.html();
  assert.match(html, /id="pf-photos"/);
  assert.match(html, /photo-strip/);
  assert.match(html, /https:\/\/cdn\/a\.jpg/);
  assert.match(html, /首图/);
  assert.match(html, /data-pf-primary="p2"/);
  assert.doesNotMatch(html, /doc\.pdf/, '非图片文件不进照片区');
  assert.ok(html.indexOf('pf-photos') < html.indexOf('pf-display-name'), '照片区在昵称字段上方');
});

test('profile-edit 挂载：把照片区交互接到 KB 真实链路', () => {
  const { window, context } = loadAppWithProfileForm();
  window.state.files = [{ id: 'p1', display_name: 'a.jpg', content_type: 'image/jpeg', is_primary: true }];
  const calls = [];
  context.ProfileForm.mountPhotos = (opts, deps) => { calls.push({ opts, deps }); return { session: { photos: [] }, refresh: async () => {}, render() {} }; };
  window.BuiltinMounts['profile-edit']();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.canUpload, true);
  assert.equal(typeof calls[0].deps.KB.uploadFiles, 'function');
  assert.equal(typeof calls[0].deps.confirm, 'function');
});

test('profile-edit：演示模式显示照片区但禁用上传并说明', () => {
  const { window, context } = loadAppWithProfileForm({ mode: 'demo' });
  const calls = [];
  context.ProfileForm.mountPhotos = (opts, deps) => { calls.push({ opts, deps }); return { session: { photos: [] }, refresh: async () => {}, render() {} }; };
  window.BuiltinMounts['profile-edit']();
  assert.equal(calls[0].opts.canUpload, false);
  assert.match(calls[0].opts.disabledReason, /演示模式/);
});

test('profile-edit：未登录（游客）禁用上传并提示登录', () => {
  const { window, context } = loadAppWithProfileForm({ session: null });
  const calls = [];
  context.ProfileForm.mountPhotos = (opts, deps) => { calls.push({ opts, deps }); return { session: { photos: [] }, refresh: async () => {}, render() {} }; };
  window.BuiltinMounts['profile-edit']();
  assert.equal(calls[0].opts.canUpload, false);
  assert.match(calls[0].opts.disabledReason, /登录后可上传和管理照片/);
});

/* ---------- 挂载即刷新（blob 化之后首屏必须自己捞一次列表） ---------- */

test('mountPhotos：挂载即无条件刷新，photos 传空数组也能画出库里已有的照片', async () => {
  const container = makeContainer();
  const { PF } = loadProfileForm({ containers: { 'pf-photos': container } });
  const KB = fakeKb([{ id: 'p9', display_name: 'z.jpg', content_type: 'image/jpeg', is_primary: true }]);
  let listCalls = 0;
  const inner = KB.listFiles;
  KB.listFiles = async () => { listCalls += 1; return inner(); };
  const h = PF.mountPhotos({ photos: [], canUpload: true }, { KB, toast: () => {}, confirm: () => true });
  assert.match(container.innerHTML, /data-pf-add/, '先用调用方数据画占位格，不等网络');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(listCalls, 1, '[] 是真值，旧判断会让照片区永远停在占位格');
  assert.match(container.innerHTML, /https:\/\/cdn\/p9/);
  assert.equal(h.session.photos.length, 1);
});

test('mountPhotos：并发刷新只有最新一轮落盘，旧结果不会盖回新数据', async () => {
  const container = makeContainer();
  const { PF } = loadProfileForm({ containers: { 'pf-photos': container } });
  let releaseFirst;
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  let call = 0;
  const KB = fakeKb([]);
  KB.listFiles = async () => {
    call += 1;
    if (call === 1) {
      await gate;
      return [{ id: 'old', display_name: 'old.jpg', content_type: 'image/jpeg', is_primary: true }];
    }
    return [{ id: 'new', display_name: 'new.jpg', content_type: 'image/jpeg', is_primary: true }];
  };
  const h = PF.mountPhotos({ photos: [], canUpload: true }, { KB, toast: () => {}, confirm: () => true });
  await h.refreshAndRender();
  assert.match(container.innerHTML, /https:\/\/cdn\/new/);
  releaseFirst();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.doesNotMatch(container.innerHTML, /cdn\/old/, '过期的一轮刷新不能重绘');
  assert.equal(h.session.photos[0].id, 'new', '过期结果也不能写回 session');
});

test('index.html：改过的脚本都带上了新的 ?v=', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(html, /src="cloud\.js\?v=\d+"/, 'cloud.js 原本没有 ?v=，必须补上');
  assert.match(html, /src="profile-form\.js\?v=([2-9]|\d{2,})"/, 'profile-form.js 要从 v=1 往上抬');
});
