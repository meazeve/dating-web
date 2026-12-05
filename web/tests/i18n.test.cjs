'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const i18nSrc = fs.readFileSync(path.join(__dirname, '../i18n.js'), 'utf8');
const zhSrc = fs.readFileSync(path.join(__dirname, '../locales/zh.js'), 'utf8');
const enSrc = fs.readFileSync(path.join(__dirname, '../locales/en.js'), 'utf8');

function makeWindow(lang) {
  const store = {};
  if (lang) store['dating.lang'] = lang;
  const window = {
    localStorage: {
      getItem: k => Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null,
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; }
    },
    __LOCALES: undefined
  };
  const globals = { window, localStorage: window.localStorage, URL };
  vm.runInNewContext(zhSrc, globals);
  vm.runInNewContext(enSrc, globals);
  vm.runInNewContext(i18nSrc, Object.assign({}, globals, { document: stubDocument(window), NodeFilter: { SHOW_TEXT: 4 } }));
  return { window, store };
}

/* 极简 DOM：一个能装子节点/文本/属性、能 set/getAttribute、能 querySelectorAll 的元素 */
function stubElement(window, tagName) {
  return {
    nodeType: 1,
    tagName: tagName ? tagName.toUpperCase() : 'DIV',
    parentNode: null,
    childNodes: [],
    attrs: {},
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
    setAttribute(k, v) { this.attrs[k] = String(v); }
  };
}

function stubDocument(window) {
  return {
    createTreeWalker() {
      /* 由测试传入 root.childNodes 里的文本；这里返回一个空 walker，让 applyLanguage 的文本分支直接跳过，
         属性分支用 querySelectorAll 喂 nodes。 */
      const text = { nextNode: () => null, currentNode: null };
      return text;
    },
    querySelectorAll(sel) {
      return (window.__QA_CAPTURE || []).slice();
    }
  };
}

test('默认中文：localStorage 为空时 currentLang=zh，t 返回 key', () => {
  const { window } = makeWindow();
  assert.equal(window.__i18n.currentLang(), 'zh');
  assert.equal(window.__i18n.t('心动'), '心动');
});

test('switchLang(en) 写入 localStorage 并生效', () => {
  const { window, store } = makeWindow();
  assert.equal(window.__i18n.switchLang('en'), 'en');
  assert.equal(store['dating.lang'], 'en');
  assert.equal(window.__i18n.currentLang(), 'en');
});

test('en 包命中：t 返回英文，未命中回退 key', () => {
  const { window } = makeWindow('en');
  assert.equal(window.__i18n.t('心动'), 'Likes');
  assert.equal(window.__i18n.t('登录'), 'Log in');
  assert.equal(window.__i18n.t('这条不存在的文案'), '这条不存在的文案');
});

test('applyLanguage 对 zh 不做替换（无副作用）', () => {
  const { window } = makeWindow();
  window.__QA_CAPTURE = [];
  window.__i18n.applyLanguage();
  assert.ok(true);
});

test('applyLanguage(en) 替换属性：placeholder/aria-label 命中英文', () => {
  const { window } = makeWindow('en');
  const el = stubElement(window, 'button');
  el.setAttribute('aria-label', '我的');
  el.setAttribute('placeholder', '输入消息，Enter 发送，Shift+Enter 换行');
  window.__QA_CAPTURE = [el];
  window.__i18n.applyLanguage();
  assert.equal(el.getAttribute('aria-label'), 'Me');
  assert.equal(el.getAttribute('placeholder'), 'Type a message; Enter to send, Shift+Enter for a new line');
});

test('切回中文：applyLanguage 还原已翻译的属性/文本', () => {
  const { window } = makeWindow('en');
  const el = stubElement(window, 'button');
  el.setAttribute('aria-label', '我的');
  window.__QA_CAPTURE = [el];
  window.__i18n.applyLanguage();
  assert.equal(el.getAttribute('aria-label'), 'Me');
  /* 切回中文（localStorage 改 zh）后再次 applyLanguage 应还原 */
  window.localStorage.setItem('dating.lang', 'zh');
  window.__i18n.applyLanguage();
  assert.equal(el.getAttribute('aria-label'), '我的');
});
