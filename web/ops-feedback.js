/* ops-feedback.js —— 报错一键反馈给运维
 *
 * 用法：
 *   OpsFeedback.link('反馈给运维', { errorText, requestId, code, status })
 *     → 返回一段按钮 HTML，放在任何报错提示旁边。
 *   window.toastError(text, detail)
 *     → 带“反馈给运维”链接的错误 toast（app.js 提供）。
 *
 * 提交：POST /api/incident-reports（公开接口，登录时自动带 token），
 * 运维在客服后台「故障反馈」队列里处理。
 */
(function () {
  'use strict';

  var payloads = [];

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function apiBase() {
    var base = (window.API && window.API.base) || window.DATING_API_BASE || '';
    return String(base || '').replace(/\/+$/, '');
  }

  function accessToken() {
    try {
      return (window.KB && window.KB.session && window.KB.session.access_token) || null;
    } catch (_) {
      return null;
    }
  }

  function currentScreen() {
    var el = document.querySelector('.phone[data-screen]');
    return (el && el.getAttribute('data-screen')) || null;
  }

  function currentRoute() {
    try {
      return location.hash ? location.hash : location.pathname;
    } catch (_) {
      return null;
    }
  }

  function buildPayload(detail) {
    var d = detail || {};
    return {
      screen: d.screen || currentScreen(),
      route: d.route || currentRoute(),
      errorText: String(d.errorText || d.text || '').slice(0, 2000) || '用户点击反馈，未附带错误文案',
      requestId: d.requestId || null,
      note: d.note || null,
      ua: (navigator && navigator.userAgent ? navigator.userAgent : '').slice(0, 300)
    };
  }

  function tr(text) {
    var i = window.__i18n;
    return i && typeof i.t === 'function' ? i.t(text) : text;
  }

  function link(label, detail) {
    var index = payloads.push(buildPayload(detail)) - 1;
    if (payloads.length > 200) payloads = payloads.slice(-100);
    return '<button type="button" class="text-link ops-feedback-link" data-ops-feedback="' + index
      + '" style="white-space:nowrap">' + esc(tr(label || '反馈给运维')) + '</button>';
  }

  function closeModal() {
    var node = document.getElementById('ops-feedback-modal');
    if (node) node.remove();
    document.removeEventListener('keydown', onKey, true);
  }

  function onKey(event) {
    if (event.key === 'Escape') closeModal();
  }

  function openModal(payload) {
    closeModal();
    var overlay = document.createElement('div');
    overlay.id = 'ops-feedback-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '反馈给运维');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;padding:16px';
    overlay.innerHTML =
      '<div style="background:#fff;border-radius:14px;max-width:420px;width:100%;padding:18px;box-shadow:0 18px 50px rgba(15,23,42,.25)">'
      + '<h3 style="margin:0 0 6px;font-size:16px">反馈给运维</h3>'
      + '<p style="margin:0 0 10px;font-size:12px;color:#64748b">会把下面的报错信息（已自动隐去邮箱/手机号）发给运维，方便他们定位问题。</p>'
      + '<div style="font-size:12px;color:#334155;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:8px;max-height:110px;overflow:auto;white-space:pre-wrap;word-break:break-all">'
      + esc(payload.errorText) + '</div>'
      + (payload.requestId ? '<p style="margin:6px 0 0;font-size:11px;color:#94a3b8">请求编号：' + esc(payload.requestId) + '</p>' : '')
      + '<label style="display:block;margin-top:12px;font-size:12px;color:#334155">补充说明（可选）'
      + '<textarea id="ops-feedback-note" maxlength="500" rows="3" style="width:100%;margin-top:4px;padding:8px;border:1px solid #cbd5e1;border-radius:8px;font:inherit" placeholder="比如：点了几次都失败、当时在做什么"></textarea></label>'
      + '<p id="ops-feedback-status" style="margin:8px 0 0;font-size:12px;color:#b91c1c;min-height:16px"></p>'
      + '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px">'
      + '<button type="button" id="ops-feedback-cancel" class="btn btn-ghost btn-sm">取消</button>'
      + '<button type="button" id="ops-feedback-send" class="btn btn-primary btn-sm">提交</button>'
      + '</div></div>';
    document.body.appendChild(overlay);
    document.addEventListener('keydown', onKey, true);

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay || event.target.id === 'ops-feedback-cancel') closeModal();
    });

    var send = overlay.querySelector('#ops-feedback-send');
    var status = overlay.querySelector('#ops-feedback-status');
    var note = overlay.querySelector('#ops-feedback-note');
    send.addEventListener('click', function () {
      send.disabled = true;
      status.style.color = '#334155';
      status.textContent = '正在提交…';
      var body = Object.assign({}, payload, { note: (note.value || '').trim().slice(0, 1000) || null });
      submit(body).then(function (result) {
        if (result.ok) {
          closeModal();
          if (typeof window.toast === 'function') window.toast('已反馈给运维，谢谢！');
          return;
        }
        send.disabled = false;
        status.style.color = '#b91c1c';
        status.textContent = result.message || '提交失败，请稍后再试';
      });
    });
  }

  function submit(body) {
    var url = apiBase() + '/api/incident-reports';
    var headers = { 'Content-Type': 'application/json' };
    var token = accessToken();
    if (token) headers.Authorization = 'Bearer ' + token;
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 8000) : null;
    return fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(body),
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        if (res.ok && data && data.ok) return { ok: true };
        return { ok: false, message: (data && data.error && data.error.message) || ('提交失败（' + res.status + '）') };
      });
    }).catch(function () {
      return { ok: false, message: '网络异常，提交失败' };
    }).finally(function () {
      if (timer) clearTimeout(timer);
    });
  }

  document.addEventListener('click', function (event) {
    var el = event.target && event.target.closest ? event.target.closest('[data-ops-feedback]') : null;
    if (!el) return;
    event.preventDefault();
    var index = Number(el.getAttribute('data-ops-feedback'));
    var payload = payloads[index];
    if (!payload) return;
    openModal(payload);
  });

  window.OpsFeedback = {
    link: link,
    report: function (detail) {
      var payload = buildPayload(detail);
      if (typeof window.toastError === 'function') window.toastError(payload.errorText, payload);
    }
  };
})();
