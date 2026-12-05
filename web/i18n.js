/* i18n 运行时：默认中文，localStorage('dating.lang') 记语言，运行时把界面文案整段替换成当前语言。
 * 中文是源码（默认路径不翻译）；英文由 locales/en.js 提供中文原串 → English 的映射。
 * 命中即替换，未命中的文本保持原样（中文），实现"稳妥、先覆盖高频"。
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'dating.lang';
  var DEFAULT_LANG = 'zh';
  var TRANSLATABLE_ATTRS = ['title', 'aria-label', 'placeholder', 'data-lang'];

  /* 记录被替换节点的原始文本，切回中文时据此还原，避免"英文后切不回来" */
  var originals = new WeakMap();

  /* 这些元素/祖先里的文本是 AI、用户内容或运行时数据，不翻译 */
  var SKIP_CLASS_RE = /\b(chat-bubble|chat-message|onboard-chat|avatar-chat|dialogue-chat|kb-[\w-]*|field-chip|tag-list)\b/;

  function currentLang() {
    try {
      var v = localStorage.getItem(STORAGE_KEY);
      return v === 'en' ? 'en' : DEFAULT_LANG;
    } catch (_) { return DEFAULT_LANG; }
  }

  function switchLang(lang) {
    var next = lang === 'en' ? 'en' : 'zh';
    try { localStorage.setItem(STORAGE_KEY, next); } catch (_) {}
    return next;
  }

  /* locale 包：window.__LOCALES[lang] = { 中文原串: 目标串 } */
  function locale(lang) {
    return (window.__LOCALES && window.__LOCALES[lang]) || {};
  }

  function t(key, params) {
    var dict = locale(currentLang());
    var text = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key;
    if (params) {
      Object.keys(params).forEach(function (k) {
        text = String(text).split('{' + k + '}').join(String(params[k]));
      });
    }
    return text;
  }

  function skipped(el) {
    var node = el;
    while (node && node.nodeType === 1) {
      if (node.hasAttribute && node.hasAttribute('data-noi18n')) return true;
      var cls = node.getAttribute && node.getAttribute('class');
      if (cls && SKIP_CLASS_RE.test(cls)) return true;
      node = node.parentNode;
    }
    return false;
  }

  /* 把含 {x} 占位符的 key 编译成正则（{n} -> (\\d+|.+?)），支持整段动态替换 */
  function buildPatterns(dict) {
    var out = [];
    Object.keys(dict).forEach(function (k) {
      if (k.indexOf('{') === -1) return;
      var reSrc = '^' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\{[A-Za-z0-9_]+\}/g, '([\\s\\S]+?)') + '$';
      out.push({ re: new RegExp(reSrc), key: k });
    });
    return out;
  }

  function translateText(text, dict, patterns) {
    var trimmed = text.trim();
    if (!trimmed) return null;
    if (Object.prototype.hasOwnProperty.call(dict, trimmed)) return dict[trimmed];
    for (var i = 0; i < patterns.length; i++) {
      var m = trimmed.match(patterns[i].re);
      if (m) return dict[patterns[i].key].replace(/\{[A-Za-z0-9_]+\}/g, function () {
        var idx = 1;
        return m[idx++];
      });
    }
    return null;
  }

  function applyLanguage(rootEl) {
    var lang = currentLang();
    if (lang === DEFAULT_LANG) {
      /* 切回中文：把之前替换过的节点/属性还原成源码文本 */
      var seen = new Set();
      function restoreNodes() {
        document.querySelectorAll('[' + TRANSLATABLE_ATTRS.join('],[') + ']').forEach(function (el) {
          for (var a = 0; a < TRANSLATABLE_ATTRS.length; a++) {
            var attr = TRANSLATABLE_ATTRS[a];
            if (originals.has(el) && originals.get(el)[attr]) el.setAttribute(attr, originals.get(el)[attr]);
          }
          if (originals.has(el)) originals.delete(el);
        });
        var walker = document.createTreeWalker(document, NodeFilter.SHOW_TEXT, {
          acceptNode: function (node) { return node.nodeValue && node.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT; }
        });
        while (walker.nextNode()) {
          var n = walker.currentNode;
          if (originals.has(n)) { n.nodeValue = originals.get(n); originals.delete(n); }
        }
        void seen;
      }
      restoreNodes();
      return;
    }
    var dict = locale(lang);
    if (!Object.keys(dict).length) return;
    var root = rootEl || document;
    var patterns = buildPatterns(dict);

    /* 文本节点 */
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        var p = node.parentNode;
        if (!p || p.nodeType !== 1) return NodeFilter.FILTER_REJECT;
        if (p.tagName === 'SCRIPT' || p.tagName === 'STYLE' || p.tagName === 'TEXTAREA' ||
            p.tagName === 'INPUT' || skipped(p)) return NodeFilter.FILTER_REJECT;
        return node.nodeValue && node.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    var nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (var i = 0; i < nodes.length; i++) {
      var tr = translateText(nodes[i].nodeValue, dict, patterns);
      if (tr != null) {
        if (!originals.has(nodes[i])) originals.set(nodes[i], nodes[i].nodeValue);
        nodes[i].nodeValue = nodes[i].nodeValue.replace(nodes[i].nodeValue.trim(), tr);
      }
    }

    /* 可翻译属性 */
    var els = root.querySelectorAll('[' + TRANSLATABLE_ATTRS.join('],[') + ']');
    for (var j = 0; j < els.length; j++) {
      var el = els[j];
      if (skipped(el)) continue;
      for (var a = 0; a < TRANSLATABLE_ATTRS.length; a++) {
        var attr = TRANSLATABLE_ATTRS[a];
        if (!el.hasAttribute(attr)) continue;
        var val = el.getAttribute(attr);
        if (!val || !val.trim()) continue;
        var atr = translateText(val, dict, patterns);
        if (atr != null) {
          if (!originals.has(el)) originals.set(el, {});
          var rec = originals.get(el);
          if (!rec[attr]) rec[attr] = val;
          el.setAttribute(attr, atr);
        }
      }
    }
  }

  window.__i18n = {
    t: t,
    applyLanguage: applyLanguage,
    switchLang: switchLang,
    currentLang: currentLang
  };
})();
