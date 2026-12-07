/* 后台前端逻辑。无框架、无 CDN、无内联脚本（配合 CSP script-src 'self'）。
 *
 * 安全提醒：这里的隐藏/禁用只是体验。真正的权限判断在服务端（Node 逐路由校验）
 * 和数据库（p3_* RPC 内的 p3_require_role），少显示一个按钮不构成安全边界。
 * 路径不写死：从 location.pathname 推导，因此本文件里不含任何后台路径字符串。
 */
(function () {
  'use strict';

  var app = document.body.dataset.app;
  var base = location.pathname.replace(/\/index\.html$/, '').replace(/\/$/, '');
  var csrf = '';
  var session = null;
  var currentTicket = null;

  function $(id) { return document.getElementById(id); }

  function esc(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function notice(id, text, kind) {
    var el = $(id);
    if (!el) return;
    el.className = 'notice ' + (kind || 'err');
    el.textContent = text || '';
  }

  function fmtMoney(value) {
    var n = Number(value || 0);
    if (value === null || value === undefined || !isFinite(n)) return '未计价';
    // cost_cny 是 numeric(18,10)，llm 层按 8 位小数计价。固定 4 位会把便宜模型的
    // 小额调用显示成 ¥0.0000，看起来像免费 —— 小于 0.0001 时改用 8 位。
    if (n !== 0 && Math.abs(n) < 0.0001) return '¥' + n.toFixed(8);
    return '¥' + n.toFixed(4);
  }

  function fmtTime(value) {
    if (!value) return '';
    var date = new Date(value);
    return isNaN(date.getTime()) ? String(value) : date.toISOString().replace('T', ' ').slice(0, 19);
  }

  function fillSelect(select, values, blankLabel) {
    if (!select) return;
    select.innerHTML = '';
    if (blankLabel !== undefined) {
      var blank = document.createElement('option');
      blank.value = '';
      blank.textContent = blankLabel;
      select.appendChild(blank);
    }
    (values || []).forEach(function (value) {
      var option = document.createElement('option');
      option.value = value;
      option.textContent = value;
      select.appendChild(option);
    });
  }

  function api(path, options) {
    options = options || {};
    var headers = { 'X-CSRF-Token': csrf };
    var init = { method: options.method || 'GET', credentials: 'same-origin', headers: headers };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    return fetch(base + path, init).then(function (response) {
      var type = response.headers.get('content-type') || '';
      if (type.indexOf('application/json') === -1) {
        return response.text().then(function (text) {
          if (!response.ok) throw new Error('请求失败（' + response.status + '）');
          return text;
        });
      }
      return response.json().then(function (data) {
        if (!response.ok) {
          var err = new Error(data.message || data.error || ('请求失败（' + response.status + '）'));
          err.code = data.error;
          err.status = response.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  }

  function notConnected(error, fallback) {
    if (error && error.code === 'not_connected') {
      return (error.data && error.data.message) || fallback || '依赖的数据库对象尚未接入';
    }
    return (error && error.message) || '请求失败';
  }

  // llm 层的错误 message 是**白名单生成**的固定模板 + 白名单 token，不能假设里面会出现某段
  // 特定英文原文。所以主文案按 kind 自己映射，message 只当补充细节（不做任何正则处理）。
  var LLM_KIND_TEXT = {
    config: '模型配置校验失败（llm 层拒绝了这组配置）',
    unknown_model: '模型未在 llm 层登记',
    budget_exceeded: 'llm 层预算熔断已触发',
    timeout: 'llm 层调用超时',
    rate_limited: 'llm 层被上游限流',
    client_error: '上游拒绝了请求',
    server_error: '上游返回服务端错误',
    network: 'llm 层网络不可达',
    invalid_response: '上游响应格式不合法',
    internal: 'llm 层内部错误'
  };

  function llmErrorText(error) {
    if (!error) return '请求失败';
    if (error.code === 'not_connected') return notConnected(error);
    var data = error.data || {};
    var head = LLM_KIND_TEXT[data.kind] || '配置校验失败';
    var detail = typeof data.message === 'string' && data.message ? '：' + data.message : '';
    var retry = data.retryable ? '（可稍后重试）' : '';
    return head + detail + retry;
  }

  // ---- 登录 / 会话 ----

  function showLogin() {
    $('login').hidden = false;
    $('app').hidden = true;
  }

  function showApp() {
    $('login').hidden = true;
    $('app').hidden = false;
    $('who').textContent = '角色：' + session.role;
    fillSelect($('tickets-status'), session.ticket_states, '全部');
    fillSelect($('reports-status'), session.report_statuses, '全部');
    fillSelect($('feedback-safety'), session.feedback_safeties, '全部');
    fillSelect($('reviews-status'), session.review_statuses, '全部');
    fillSelect($('reply-priority'), session.ticket_priorities, '不修改');
    setupTabs();
  }

  function loadSession() {
    return api('/api/session').then(function (data) {
      session = data;
      csrf = data.csrf_token;
      showApp();
    }).catch(function () {
      showLogin();
    });
  }

  $('login-form').addEventListener('submit', function (event) {
    event.preventDefault();
    notice('login-notice', '');
    api('/api/login', {
      method: 'POST',
      body: { email: $('email').value, password: $('password').value }
    }).then(function (data) {
      csrf = data.csrf_token;
      $('password').value = '';
      return loadSession();
    }).catch(function (error) {
      notice('login-notice', error.message || '登录失败');
    });
  });

  $('logout').addEventListener('click', function () {
    api('/api/logout', { method: 'POST' }).then(function () {
      session = null;
      csrf = '';
      location.reload();
    });
  });

  // ---- 标签页（仅按权限隐藏，权限判断在服务端） ----

  var SECTION_PERMISSION = {
    model: 'model.read',
    providers: 'model.read',
    usage: 'usage.read',
    bans: 'ban.read',
    roles: 'role.read',
    audit: 'audit.read_self',
    users: 'user.read',
    tickets: 'ticket.read',
    reviews: 'review.read'
  };

  var SECTION_LABEL = {
    model: '模型配置',
    providers: '模型供应商',
    usage: '用量与成本',
    bans: '用户封禁',
    roles: '角色管理',
    audit: '审计日志',
    users: '用户浏览',
    tickets: '工单',
    reviews: '举报复核'
  };

  var LOADERS = {
    model: loadModel,
    providers: loadProviders,
    usage: loadUsage,
    bans: loadBans,
    roles: loadRoles,
    audit: loadAudit,
    users: loadUsers,
    tickets: loadTickets,
    reviews: loadReviews
  };

  function setupTabs() {
    var tabs = $('tabs');
    if (!tabs) {
      // 客服后台没有标签页，直接加载工单、故障反馈、举报与约会反馈。
      loadTickets();
      loadIncidents();
      loadReports();
      loadFeedback();
      return;
    }
    tabs.innerHTML = '';
    var first = null;
    Array.prototype.forEach.call(document.querySelectorAll('section[data-section]'), function (section) {
      var name = section.dataset.section;
      var permission = SECTION_PERMISSION[name];
      if (permission && session.permissions.indexOf(permission) === -1) return;
      // 用户浏览受 ADMIN_OPS_USER_BROWSING 开关控制：默认关闭时不生成入口，避免死功能。
      if (name === 'users' && !session.ops_user_browsing) return;
      var button = document.createElement('button');
      button.type = 'button';
      button.textContent = SECTION_LABEL[name] || name;
      button.dataset.target = name;
      tabs.appendChild(button);
      if (!first) first = name;
    });
    tabs.onclick = function (event) {
      var name = event.target.dataset.target;
      if (name) activate(name);
    };
    if (first) activate(first);
  }

  function activate(name) {
    Array.prototype.forEach.call(document.querySelectorAll('section[data-section]'), function (section) {
      section.hidden = section.dataset.section !== name;
    });
    Array.prototype.forEach.call(document.querySelectorAll('nav.tabs button'), function (button) {
      button.className = button.dataset.target === name ? 'active' : '';
    });
    var loader = LOADERS[name];
    if (loader) loader();
  }

  // ---- 模型配置 ----

  function loadModel() {
    loadProviders();
    notice('model-notice', '');
    fillSelect($('model-purpose'), session.purposes);
    api('/api/model-config').then(function (data) {
      var html = '<table><thead><tr><th>用途</th><th>provider</th><th>model</th><th>params</th>'
        + '<th>启用</th><th class="num">budget_cny</th><th>更新人</th><th>更新时间</th></tr></thead><tbody>';
      (data.configs || []).forEach(function (row) {
        html += '<tr><td>' + esc(row.purpose) + '</td><td>' + esc(row.provider) + '</td><td>' + esc(row.model)
          + '</td><td><code>' + esc(JSON.stringify(row.params || {})) + '</code></td>'
          + '<td>' + (row.is_active ? '是' : '否') + '</td>'
          + '<td class="num">' + esc(row.budget_cny === null || row.budget_cny === undefined ? '不限' : row.budget_cny) + '</td>'
          + '<td><code>' + esc(row.updated_by || '-') + '</code></td>'
          + '<td>' + esc(fmtTime(row.updated_at)) + '</td></tr>';
      });
      html += '</tbody></table>';
      if (!data.configs || !data.configs.length) html = '<div class="empty">llm_model_config 表里还没有配置。</div>';
      $('model-body').innerHTML = html;

      var snapshot = data.process_snapshot || {};
      var overrides = data.overrides || {};
      var effective = '';
      if (snapshot.available) {
        effective = '<h2 class="mt-16">当前配置校验预览（非产品进程回执）</h2>'
          + '<dl class="kv"><dt>默认 provider</dt><dd>' + esc(snapshot.defaultProvider) + '</dd>'
          + '<dt>超时 / 重试</dt><dd>' + esc(snapshot.timeoutMs) + 'ms / ' + esc(snapshot.maxRetries) + '</dd>'
          + '<dt>llm 层预算（成本）</dt><dd>' + (snapshot.budgetCapped ? esc(snapshot.budgetCny) : '不封顶') + '</dd>'
          + '<dt>未计价调用上限</dt><dd>'
          + (snapshot.budgetMaxUnpricedCallsCapped
            ? esc(snapshot.budgetMaxUnpricedCalls) + ' 次（超限即熔断，与成本熔断是"或"关系）'
            : '不限制（LLM_BUDGET_MAX_UNPRICED_CALLS 未设）')
          + '</dd>'
          + '<dt>未登记价格模型</dt><dd>' + (snapshot.allowUnregisteredModels ? '允许（env-only）' : '不允许（env-only，后台改不了）') + '</dd></dl>';
        effective += '<table><thead><tr><th>provider</th><th>API key</th><th>baseUrl</th><th>状态</th></tr></thead><tbody>';
        Object.keys(snapshot.providers || {}).forEach(function (name) {
          var entry = snapshot.providers[name];
          var ready = entry.hasApiKey && entry.baseUrlConfigured;
          // 缺哪个环境变量要直接点名（llm 层只给变量名，不给值）。
          var keyCell = entry.hasApiKey
            ? '已配置' + (entry.apiKeyEnv ? '（<code>' + esc(entry.apiKeyEnv) + '</code>）' : '')
            : '缺失' + (entry.apiKeyEnv ? ' → 需配 <code>' + esc(entry.apiKeyEnv) + '</code>' : '');
          var urlCell = entry.baseUrlConfigured
            ? '已配置' + (entry.baseUrlEnv ? '（<code>' + esc(entry.baseUrlEnv) + '</code>）' : '')
            : '缺失' + (entry.baseUrlEnv ? ' → 需配 <code>' + esc(entry.baseUrlEnv) + '</code>' : '');
          effective += '<tr><td>' + esc(name) + '</td><td>' + keyCell
            + '</td><td>' + urlCell
            + '</td><td>' + (ready ? '可用' : '<strong>不可用</strong>') + '</td></tr>';
        });
        effective += '</tbody></table>';
        effective += '<table class="mt-12"><thead><tr><th>用途</th><th>provider</th><th>model</th><th>来源</th><th>已登记价格</th><th>provider 凭据</th></tr></thead><tbody>';
        var missingKeyPurposes = [];
        Object.keys(snapshot.purposes || {}).forEach(function (purpose) {
          var entry = snapshot.purposes[purpose];
          var providerEntry = (snapshot.providers || {})[entry.provider];
          var keyOk = Boolean(providerEntry && providerEntry.hasApiKey && providerEntry.baseUrlConfigured);
          if (!keyOk) missingKeyPurposes.push(purpose + ' → ' + entry.provider);
          effective += '<tr><td>' + esc(purpose) + '</td><td>' + esc(entry.provider) + '</td><td>' + esc(entry.model)
            + '</td><td><code>' + esc(entry.source) + '</code></td>'
            + '<td>' + (entry.priced ? '是' : '否（cost_cny 会是 null）') + '</td>'
            + '<td>' + (keyOk ? '已配置' : '<strong>缺 key / baseUrl</strong>') + '</td></tr>';
        });
        effective += '</tbody></table>';
        // 混合 provider 场景：切了模型但对应 provider 没配 key，调用会直接失败。
        // 不阻止（配置补齐是运维的事），但必须显眼，否则操作者以为"切了就行"。
        if (missingKeyPurposes.length) {
          var envHints = [];
          Object.keys(snapshot.providers || {}).forEach(function (name) {
            var entry = snapshot.providers[name];
            if (entry.hasApiKey && entry.baseUrlConfigured) return;
            if (!entry.hasApiKey && entry.apiKeyEnv) envHints.push(entry.apiKeyEnv);
            if (!entry.baseUrlConfigured && entry.baseUrlEnv) envHints.push(entry.baseUrlEnv);
          });
          effective += '<div class="notice err mt-12">以下用途实际使用的 provider 缺少 API key 或 baseUrl，'
            + '调用会失败（不是"切了就生效"）：' + esc(missingKeyPurposes.join('；'))
            + (envHints.length ? '。需在部署环境补齐：' + esc(envHints.join('、')) : '')
            + '</div>';
        }
        if (snapshot.missing_fields && snapshot.missing_fields.length) {
          effective += '<div class="notice warn mt-12">llm 层 toPublicView 少返回了字段：'
            + esc(snapshot.missing_fields.join(', '))
            + '。本页面不会猜测默认值，这些字段显示为空；请让 llm 层确认形状是否已变更。</div>';
        }
      } else {
        effective = '<div class="notice warn mt-14">读不到本进程的 llm 层配置：'
          + esc(snapshot.reason) + '</div>';
      }
      $('model-effective').innerHTML = effective;

      if (!data.writable) {
        $('model-form').hidden = true;
        notice('model-notice', '写回未开启（ADMIN_MODEL_CONFIG_WRITABLE != 1），当前只读。', 'info');
      } else {
        $('model-form').hidden = false;
        notice('model-notice', overrides.applied
          ? '数据库里的启用配置已映射为 llm 层 override 并通过校验。'
          : '数据库配置当前不会改变 llm 层的实际路由：' + esc(overrides.reason || '未知原因'),
        overrides.applied ? 'ok' : 'warn');
      }
    }).catch(function (error) {
      $('model-body').innerHTML = '';
      $('model-effective').innerHTML = '';
      notice('model-notice', notConnected(error, '模型配置表未接入'), 'err');
    });
  }

  var modelForm = $('model-form');
  if (modelForm) {
    modelForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var params;
      try {
        params = JSON.parse($('model-params').value || '{}');
      } catch (e) {
        notice('model-notice', 'params 不是合法 JSON', 'err');
        return;
      }
      var budget = $('model-budget').value;
      api('/api/model-config', {
        method: 'POST',
        body: {
          purpose: $('model-purpose').value,
          provider: $('model-provider').value,
          model: $('model-model').value,
          params: params,
          is_active: $('model-active').value === 'true',
          budget_cny: budget === '' ? null : Number(budget),
          reason: $('model-reason').value
        }
      }).then(function (data) {
        notice('model-notice', data.note, 'ok');
        $('model-reason').value = '';
        loadModel();
      }).catch(function (error) {
        // 写入被 llm 层校验拒绝时，kind 决定主文案，message 只作补充。
        notice('model-notice', llmErrorText(error), 'err');
      });
    });
  }

  // ---- 提供商注册表（中转站） ----

  var providerRows = [];
  function loadProviders() {
    notice('provider-notice', '');
    api('/api/providers').then(function (data) {
      providerRows = data.providers || [];
      if ($('provider-options')) $('provider-options').innerHTML = providerRows.filter(function (r) { return r.is_active; }).map(function (r) { return '<option value="' + esc(r.name) + '"></option>'; }).join('');
      if ($('model-options')) $('model-options').innerHTML = providerRows.flatMap(function (r) { return r.models || []; }).map(function (m) { return '<option value="' + esc(m.id) + '"></option>'; }).join('');
      if ($('provider-api-key')) $('provider-api-key').disabled = data.credential_writable === false;
      if (data.credential_writable === false && $('provider-secret-hint')) $('provider-secret-hint').textContent = '当前为公网 HTTP：密钥输入已禁用。请先启用 HTTPS；地址和模型仍可保存，已有服务器密钥仍可使用。';
      var html = '';
      if (!data.providers || !data.providers.length) {
        html = '<div class="empty">还没有登记任何中转站。</div>';
      } else {
        html = '<table><thead><tr><th>name</th><th>base_url</th><th>proxy</th><th>启用</th>'
          + '<th>密钥 / 模型</th><th>更新时间</th><th>测试</th></tr></thead><tbody>';
        data.providers.forEach(function (row) {
          html += '<tr>'
            + '<td><code>' + esc(row.name) + '</code></td>'
            + '<td>' + (row.base_url ? esc(row.base_url) : '（走 <code>LLM_BASE_URL_' + esc(row.name.toUpperCase()) + '</code>）') + '</td>'
            + '<td>' + esc(row.proxy || '—') + '</td>'
            + '<td>' + (row.is_active ? '是' : '否') + '</td>'
            + '<td>' + (row.credential_configured ? '已配置密钥' : '未配置后台密钥（可使用环境变量）') + '<br>' + (row.models || []).map(function (m) { return esc(m.id); }).join('<br>') + '</td>'
            + '<td>' + esc(fmtTime(row.updated_at)) + '</td>'
            + '<td>' + (row.managed ? '<button type="button" class="ghost" data-provider="' + esc(row.name) + '" data-action="edit">编辑</button>' : '<span class="hint">原有配置（只读）</span>') + ' <button type="button" class="ghost" data-provider="' + esc(row.name) + '" data-action="models">列出模型</button>'
            + ' <input class="test-model" placeholder="model id" maxlength="120">'
            + ' <button type="button" class="ghost" data-provider="' + esc(row.name) + '" data-action="test">测试消息</button></td>'
            + '</tr>';
        });
        html += '</tbody></table>';
        html += '<p class="hint">「列出模型」拉取该中转站的 /models；「测试消息」用上面填的 model id 发一条最小消息验证连通。'
          + '结果只含模型名 / 回复与耗时，密钥与上游报错正文不回显。</p>';
      }
      $('provider-body').innerHTML = html;
      $('provider-form').hidden = !data.writable;
    }).catch(function (error) {
      $('provider-body').innerHTML = '';
      notice('provider-notice', notConnected(error, '提供商注册表未接入'), 'err');
    });
  }

  var providerForm = $('provider-form');

  function readProviderModels() {
    return $('provider-models').value.split(String.fromCharCode(10)).map(function (line) { return line.trim(); }).filter(Boolean).map(function (line) {
      var parts = line.split(',').map(function (part) { return part.trim(); });
      var input = parts[1] === undefined || parts[1] === '' ? null : Number(parts[1]);
      var output = parts[2] === undefined || parts[2] === '' ? null : Number(parts[2]);
      return {
        id: parts[0],
        input_cny_per_million: input,
        output_cny_per_million: output,
        kind: parts[3] || 'chat',
        invalid: (input !== null && (!Number.isFinite(input) || input < 0)) || (output !== null && (!Number.isFinite(output) || output < 0)) || parts.length > 4
      };
    });
  }

  function mergeDiscoveryIntoCandidates(list, discovery) {
    var byId = {};
    list.forEach(function (row) { byId[row.id] = row; });
    (discovery.models || []).forEach(function (id) {
      if (byId[id]) return;
      var kind = discovery.kinds && discovery.kinds[id];
      byId[id] = { id: id, input_cny_per_million: null, output_cny_per_million: null, kind: kind === 'embedding' ? 'embedding' : kind === 'unknown' ? 'unknown' : 'chat' };
    });
    return Object.keys(byId).map(function (id) { return byId[id]; }).map(function (row) {
      return [row.id, row.input_cny_per_million == null ? '' : row.input_cny_per_million, row.output_cny_per_million == null ? '' : row.output_cny_per_million, row.kind === 'chat' ? '' : row.kind].join(',');
    }).join(String.fromCharCode(10));
  }

  function submitProvider(discover) {
    var models = readProviderModels();
    if (models.some(function (row) { return row.invalid; })) { notice('provider-notice', '单价格式不合法，请填写非负数字或留空', 'err'); return; }
    var secret = $('provider-api-key');
    var apiKey = secret && !secret.disabled && secret.value ? secret.value : undefined;
    if (secret) secret.value = '';
    notice('provider-notice', discover ? '正在保存并拉取模型列表…' : '正在保存…', 'info');
    api('/api/providers', {
      method: 'POST',
      body: {
        name: $('provider-name').value,
        api_key: apiKey,
        models: models.map(function (row) { return { id: row.id, input_cny_per_million: row.input_cny_per_million, output_cny_per_million: row.output_cny_per_million, kind: row.kind }; }),
        base_url: $('provider-base-url').value,
        proxy: $('provider-proxy').value,
        is_active: $('provider-active').value === 'true',
        discover: discover === true,
        reason: $('provider-reason').value
      }
    }).then(function (data) {
      $('provider-reason').value = '';
      if (data.discovery) {
        if (data.discovery.ok) {
          $('provider-models').value = mergeDiscoveryIntoCandidates(models, data.discovery);
          notice('provider-notice', '已保存并拉取 ' + data.discovery.count + ' 个候选模型（已排除 Claude/Anthropic），原有配置未变；请按合同补充单价后再保存。', 'ok');
        } else {
          notice('provider-notice', '供应商已保存，但拉取模型失败：' + (data.discovery.message || '未知原因') + '。原有配置未变。', 'warn');
        }
      } else {
        notice('provider-notice', data.note, 'ok');
      }
      loadProviders();
    }).catch(function (error) {
      notice('provider-notice', notConnected(error, '写入失败'), 'err');
    });
  }

  if (providerForm) {
    providerForm.addEventListener('submit', function (event) {
      event.preventDefault();
      submitProvider(false);
    });
    if ($('provider-save-discover')) {
      $('provider-save-discover').addEventListener('click', function () { submitProvider(true); });
    }
  }

  var providerBody = $('provider-body');
  if (providerBody) {
    providerBody.addEventListener('click', function (event) {
      var target = event.target;
      var button = target && target.closest ? target.closest('button[data-action]') : null;
      if (!button) return;
      var name = button.dataset.provider;
      var action = button.dataset.action;
      if (action === 'edit') {
        var row = providerRows.find(function (item) { return item.name === name; });
        if (!row) return;
        $('provider-name').value = row.name;
        $('provider-base-url').value = row.base_url || '';
        $('provider-proxy').value = row.proxy || '';
        $('provider-active').value = row.is_active ? 'true' : 'false';
        $('provider-api-key').value = '';
        $('provider-models').value = (row.models || []).map(function (m) { return [m.id, m.input_cny_per_million == null ? '' : m.input_cny_per_million, m.output_cny_per_million == null ? '' : m.output_cny_per_million, m.kind].join(','); }).join(String.fromCharCode(10));
        $('provider-name').focus();
        return;
      }
      if (action === 'models') {
        notice('provider-notice', '正在拉取 ' + name + ' 的模型列表…', 'info');
        api('/api/providers/' + encodeURIComponent(name) + '/models').then(function (r) {
          notice('provider-notice', r.ok
            ? name + ' 模型列表（' + r.latencyMs + 'ms）：' + ((r.models || []).join('、') || '（空）')
            : name + ' 测试失败：' + (r.message || '未知错误'), r.ok ? 'ok' : 'err');
        }).catch(function (error) {
          notice('provider-notice', notConnected(error, '测试失败'), 'err');
        });
      } else if (action === 'test') {
        var td = button.closest('td');
        var input = td ? td.querySelector('input.test-model') : null;
        var model = input ? input.value.trim() : '';
        if (!model) { notice('provider-notice', '请先填写 model id', 'warn'); return; }
        notice('provider-notice', '正在测试 ' + name + ' / ' + model + ' …', 'info');
        api('/api/providers/' + encodeURIComponent(name) + '/test', {
          method: 'POST', body: { model: model }
        }).then(function (r) {
          notice('provider-notice', r.ok
            ? name + ' 回复（' + r.latencyMs + 'ms）：' + (r.reply || '（空）')
            : name + ' 测试失败：' + (r.message || '未知错误'), r.ok ? 'ok' : 'err');
        }).catch(function (error) {
          notice('provider-notice', notConnected(error, '测试失败'), 'err');
        });
      }
    });
  }

  // ---- 用量 ----

  function loadUsage() {
    notice('usage-notice', '');
    var days = Number($('usage-days').value || 30);
    api('/api/usage?days=' + encodeURIComponent(days)).then(function (data) {
      var totals = data.totals;
      var html = '<dl class="kv">'
        + '<dt>窗口</dt><dd>' + esc(fmtTime(data.from)) + ' → ' + esc(fmtTime(data.to)) + '</dd>'
        + '<dt>调用次数</dt><dd>' + esc(totals.calls) + '（成功 ' + esc(totals.succeeded) + ' / 失败 ' + esc(totals.failed) + '）</dd>'
        + '<dt>token</dt><dd>输入 ' + esc(totals.prompt_tokens) + ' / 输出 ' + esc(totals.completion_tokens)
        + ' / 合计 ' + esc(totals.total_tokens) + '</dd>'
        + '<dt>已计价估算成本（非账单）</dt><dd>' + (totals.calls > 0 && totals.unpriced_calls >= totals.calls ? '暂无可计价金额' : fmtMoney(totals.cost_cny)) + '</dd>'
        + '<dt>未计价调用</dt><dd>' + esc(totals.unpriced_calls) + ' 次（cost_cny 为 null，未计入花费）</dd>'
        + '<dt>预算</dt><dd>' + esc(data.budget.note) + '</dd></dl>';

      html += '<table><thead><tr><th>用途</th><th>provider</th><th>model</th><th class="num">调用</th>'
        + '<th class="num">成功</th><th class="num">失败</th><th class="num">token</th><th class="num">花费</th>'
        + '<th class="num">未计价</th></tr></thead><tbody>';
      (data.by_purpose_model || []).forEach(function (row) {
        html += '<tr><td>' + esc(row.purpose) + '</td><td>' + esc(row.provider) + '</td><td>' + esc(row.model)
          + '</td><td class="num">' + esc(row.calls) + '</td><td class="num">' + esc(row.succeeded)
          + '</td><td class="num">' + esc(row.failed) + '</td><td class="num">' + esc(row.total_tokens)
          + '</td><td class="num">' + (Number(row.calls) > 0 && Number(row.unpriced_calls) >= Number(row.calls) ? '未计价' : fmtMoney(row.cost_cny)) + '</td>'
          + '<td class="num">' + esc(row.unpriced_calls || 0) + '</td></tr>';
      });
      html += '</tbody></table>';
      if (!data.by_purpose_model || !data.by_purpose_model.length) {
        html += '<div class="empty">该窗口内没有用量记录。</div>';
      }
      // 口径说明：必须让操作者看到"未计价"和"0 成本"不是一回事。
      html += '<div class="notice warn mt-12">'
        + '<p>' + esc(data.unpriced_note) + '</p>'
        + '<p>' + esc(data.cost_precision_note || '') + '</p>';
      if (data.error_kinds_note) {
        html += '<p>失败原因（error_kind）只会出现这 6 种：'
          + esc((data.error_kinds_note.recorded || []).join(' / '))
          + '。这 3 种不写 llm_usage 行、因此库里恒为 0，不能据此认为没发生：'
          + esc((data.error_kinds_note.never_recorded || []).join(' / '))
          + '。失败原因分布请看 CSV 导出的 error_kind 列。</p>';
      }
      html += '</div>';
      $('usage-body').innerHTML = html;
    }).catch(function (error) {
      $('usage-body').innerHTML = '';
      notice('usage-notice', notConnected(error, '用量表未接入'), 'err');
    });
  }

  var usageForm = $('usage-form');
  if (usageForm) {
    usageForm.addEventListener('submit', function (event) {
      event.preventDefault();
      loadUsage();
    });
  }

  var exportButton = $('usage-export');
  if (exportButton) {
    exportButton.addEventListener('click', function () {
      var days = Number($('usage-days').value || 30);
      window.location.href = base + '/api/usage/export.csv?days=' + encodeURIComponent(days);
    });
  }

  // ---- 封禁 ----

  function loadBans() {
    notice('bans-notice', '');
    api('/api/bans').then(function (data) {
      var html = '<table><thead><tr><th>user_id</th><th>原因</th><th>到期</th><th>撤销时间</th></tr></thead><tbody>';
      (data.bans || []).forEach(function (row) {
        html += '<tr><td><code>' + esc(row.user_id) + '</code></td><td>' + esc(row.reason)
          + '</td><td>' + esc(row.expires_at ? fmtTime(row.expires_at) : '永久')
          + '</td><td>' + esc(row.revoked_at ? fmtTime(row.revoked_at) : '生效中') + '</td></tr>';
      });
      html += '</tbody></table>';
      if (!data.bans || !data.bans.length) html = '<div class="empty">没有封禁记录。</div>';
      $('bans-body').innerHTML = html;
    }).catch(function (error) {
      $('bans-body').innerHTML = '';
      notice('bans-notice', notConnected(error, '封禁表未接入'));
    });
  }

  function banAction(path, payload) {
    api(path, { method: 'POST', body: payload }).then(function () {
      notice('bans-notice', '已提交，数据库已写审计。', 'ok');
      loadBans();
    }).catch(function (error) {
      notice('bans-notice', notConnected(error));
    });
  }

  var banForm = $('ban-form');
  if (banForm) {
    banForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var expires = $('ban-expires').value;
      banAction('/api/bans/ban', {
        user_id: $('ban-user').value.trim(),
        reason: $('ban-reason').value,
        expires_at: expires ? new Date(expires).toISOString() : null
      });
    });
  }

  var unbanForm = $('unban-form');
  if (unbanForm) {
    unbanForm.addEventListener('submit', function (event) {
      event.preventDefault();
      banAction('/api/bans/unban', {
        user_id: $('unban-user').value.trim(),
        reason: $('unban-reason').value
      });
    });
  }

  // ---- 角色 ----

  function loadRoles() {
    notice('roles-notice', '');
    fillSelect($('grant-role'), session.known_roles);
    fillSelect($('revoke-role'), session.known_roles);
    // 授予 / 撤销是 role.write（仅超管）。ops 只能看列表：隐藏表单，避免提交后才吃 403。
    var canWriteRole = session.permissions.indexOf('role.write') !== -1;
    if ($('role-grant-form')) $('role-grant-form').hidden = !canWriteRole;
    if ($('role-revoke-form')) $('role-revoke-form').hidden = !canWriteRole;
    api('/api/roles').then(function (data) {
      var html = '<table><thead><tr><th>user_id</th><th>角色</th><th>授予原因</th><th>授予时间</th><th>撤销时间</th></tr></thead><tbody>';
      (data.roles || []).forEach(function (row) {
        html += '<tr><td><code>' + esc(row.user_id) + '</code></td><td>' + esc(row.role)
          + '</td><td>' + esc(row.grant_reason) + '</td><td>' + esc(fmtTime(row.granted_at))
          + '</td><td>' + esc(row.revoked_at ? fmtTime(row.revoked_at) : '生效中') + '</td></tr>';
      });
      html += '</tbody></table>';
      if (!data.roles || !data.roles.length) html = '<div class="empty">角色表为空。</div>';
      $('roles-body').innerHTML = html;
    }).catch(function (error) {
      $('roles-body').innerHTML = '';
      notice('roles-notice', notConnected(error, '角色表未接入'));
    });
  }

  function roleAction(path, payload) {
    api(path, { method: 'POST', body: payload }).then(function () {
      notice('roles-notice', '已提交，数据库已写审计。', 'ok');
      loadRoles();
    }).catch(function (error) {
      notice('roles-notice', notConnected(error));
    });
  }

  var grantForm = $('role-grant-form');
  if (grantForm) {
    grantForm.addEventListener('submit', function (event) {
      event.preventDefault();
      roleAction('/api/roles/grant', {
        user_id: $('grant-user').value.trim(),
        role: $('grant-role').value,
        reason: $('grant-reason').value
      });
    });
  }

  var revokeForm = $('role-revoke-form');
  if (revokeForm) {
    revokeForm.addEventListener('submit', function (event) {
      event.preventDefault();
      roleAction('/api/roles/revoke', {
        user_id: $('revoke-user').value.trim(),
        role: $('revoke-role').value,
        reason: $('revoke-reason').value
      });
    });
  }

  // ---- 审计 ----

  var AUDIT_ACTIONS = [
    'role_grant', 'role_revoke', 'user_ban', 'user_unban', 'profile_view',
    'data_export', 'model_config_change', 'ticket_create', 'ticket_reply', 'ticket_status_change'
  ];

  function loadAudit() {
    notice('audit-notice', '');
    fillSelect($('audit-action'), AUDIT_ACTIONS, '全部');
    // 全量审计是 audit.read_all（仅超管）。ops 只有 audit.read_self：
    // 去掉「全量」选项并强制 self，否则首次进 tab 必吃 403。
    var scopeSel = $('audit-scope');
    if (scopeSel && session.permissions.indexOf('audit.read_all') === -1) {
      var allOpt = scopeSel.querySelector('option[value="all"]');
      if (allOpt) {
        if (scopeSel.value === 'all') scopeSel.value = 'self';
        allOpt.remove();
      }
    }
    var scope = scopeSel ? scopeSel.value : 'all';
    var limit = Number($('audit-limit').value || 100);
    var action = $('audit-action').value;
    var query = '?limit=' + encodeURIComponent(limit) + (action ? '&action=' + encodeURIComponent(action) : '');
    api('/api/audit' + (scope === 'self' ? '/self' : '') + query).then(function (data) {
      var html = '<table><thead><tr><th>时间</th><th>操作人</th><th>角色</th><th>动作</th><th>对象</th>'
        + '<th>变更前</th><th>变更后</th><th>原因</th></tr></thead><tbody>';
      (data.entries || []).forEach(function (row) {
        html += '<tr><td>' + esc(fmtTime(row.created_at)) + '</td><td><code>' + esc(row.actor_id || '-') + '</code></td>'
          + '<td>' + esc(row.actor_role || '-') + '</td><td>' + esc(row.action) + '</td>'
          + '<td>' + esc((row.target_type || '') + ' ' + (row.target_id || '')) + '</td>'
          + '<td><code>' + esc(JSON.stringify(row.before_state)) + '</code></td>'
          + '<td><code>' + esc(JSON.stringify(row.after_state)) + '</code></td>'
          + '<td>' + esc(row.reason || '') + '</td></tr>';
      });
      html += '</tbody></table>';
      if (!data.entries || !data.entries.length) html = '<div class="empty">没有审计记录。</div>';
      $('audit-body').innerHTML = html;
      notice('audit-notice', data.scope === 'self'
        ? '范围：只看你自己发起的操作（数据库函数内硬约束 actor_id = 你的 uid）。'
        : '范围：全量审计（仅 super_admin）。', 'info');
    }).catch(function (error) {
      $('audit-body').innerHTML = '';
      notice('audit-notice', notConnected(error, '审计查询 RPC 未接入'));
    });
  }

  var auditForm = $('audit-form');
  if (auditForm) {
    auditForm.addEventListener('submit', function (event) {
      event.preventDefault();
      loadAudit();
    });
  }

  // ---- 用户浏览 ----

  function loadUsers() {
    notice('users-notice', '');
    if (!session.ops_user_browsing) {
      $('users-body').innerHTML = '';
      notice('users-notice', '运维用户浏览默认关闭。设置 ADMIN_OPS_USER_BROWSING=1 才会开启（开启后 ops 将能看到 email / intro / expect）。', 'warn');
      return;
    }
    var q = $('users-search') ? $('users-search').value.trim() : '';
    var page = Number($('users-page').value || 1);
    if (!(page >= 1)) page = 1;
    var url = q ? '/api/users?q=' + encodeURIComponent(q) : '/api/users?page=' + encodeURIComponent(page);
    api(url).then(function (data) {
      var total = Number(data.total || 0);
      var perPage = Number(data.per_page || 50) || 50;
      var pages = Math.max(1, Math.ceil(total / perPage));
      var summary = q
        ? '搜索「' + esc(q) + '」：共 ' + total + ' 条'
        : '共 ' + total + ' 个账号';
      var pager = q ? '' : ('第 ' + Math.min(page, pages) + ' / ' + pages + ' 页'
        + '<span style="margin-left:12px">'
        + '<button type="button" class="ghost" data-page="' + Math.max(1, page - 1) + '"' + (page <= 1 ? ' disabled' : '') + '>上一页</button> '
        + '<button type="button" class="ghost" data-page="' + Math.min(pages, page + 1) + '"' + (page >= pages ? ' disabled' : '') + '>下一页</button>'
        + '</span>');
      var html = '<p class="hint" style="margin:10px 0"><strong>' + summary + '</strong>'
        + (pager ? '｜' + pager : '') + '</p>';
      if (data.users && data.users.length) {
        html += '<table><thead><tr><th>平台ID</th><th>id</th><th>邮箱</th><th>手机</th><th>注册时间</th><th>最近登录</th><th>已验证</th><th>封禁</th><th></th></tr></thead><tbody>';
        data.users.forEach(function (user) {
          html += '<tr><td><code>' + esc(user.platform_id || '—') + '</code></td><td><code>' + esc(user.id) + '</code></td><td>' + esc(user.email) + '</td><td>' + esc(user.phone)
            + '</td><td>' + esc(fmtTime(user.created_at)) + '</td><td>' + esc(fmtTime(user.last_sign_in_at))
            + '</td><td>' + (user.email_confirmed ? '是' : '否') + '</td><td>' + (user.banned ? '是' : '否') + '</td>'
            + '<td><button class="ghost" data-user="' + esc(user.id) + '">详情</button></td></tr>';
        });
        html += '</tbody></table>';
      } else {
        html += '<div class="empty">' + (q ? '没有找到匹配「' + esc(q) + '」的账号。' : '还没有注册用户。') + '</div>';
      }
      $('users-body').innerHTML = html;
      notice('users-notice', '列表审计：' + data.audited + (data.note ? '｜' + data.note : ''), 'warn');
    }).catch(function (error) {
      $('users-body').innerHTML = '';
      notice('users-notice', notConnected(error));
    });
  }

  var usersBody = $('users-body');
  if (usersBody) {
    usersBody.addEventListener('click', function (event) {
      var id = event.target.dataset.user;
      if (id) { loadUserDetail(id); return; }
      var to = event.target.dataset.page;
      if (to) {
        $('users-page').value = to;
        loadUsers();
      }
    });
  }

  function loadUserDetail(id) {
    api('/api/users/' + encodeURIComponent(id)).then(function (data) {
      var user = data.user;
      var profile = user.profile || {};
      var html = '<dl class="kv">'
        + '<dt>平台ID</dt><dd><code>' + esc(user.platform_id || '—') + '</code></dd>'
        + '<dt>user_id</dt><dd><code>' + esc(user.id) + '</code></dd>'
        + '<dt>邮箱（掩码）</dt><dd>' + esc(user.email) + '</dd>'
        + '<dt>封禁中</dt><dd>' + (user.banned ? '是' : '否') + '</dd>'
        + '<dt>intro（截断）</dt><dd>' + esc(profile.intro || '-') + '</dd>'
        + '<dt>expect（截断）</dt><dd>' + esc(profile.expect || '-') + '</dd>'
        + '<dt>审计</dt><dd>' + esc(data.audited) + '</dd></dl>';
      $('user-detail').innerHTML = html;
    }).catch(function (error) {
      $('user-detail').innerHTML = '';
      notice('users-notice', notConnected(error));
    });
  }

  var usersForm = $('users-form');
  if (usersForm) {
    usersForm.addEventListener('submit', function (event) {
      event.preventDefault();
      loadUsers();
    });
  }

  // ---- 工单 ----

  function loadTickets() {
    notice('tickets-notice', '');
    var status = $('tickets-status').value;
    var query = status ? '?status=' + encodeURIComponent(status) : '';
    api('/api/tickets' + query).then(function (data) {
      var html = '<table><thead><tr><th>id</th><th>主题</th><th>分类</th><th>状态</th><th>优先级</th><th>用户</th><th>创建时间</th><th></th></tr></thead><tbody>';
      (data.tickets || []).forEach(function (ticket) {
        html += '<tr><td><code>' + esc(ticket.id) + '</code></td><td>' + esc(ticket.subject)
          + '</td><td>' + esc(ticket.category)
          + '</td><td><span class="badge ' + esc(ticket.status) + '">' + esc(ticket.status) + '</span></td>'
          + '<td>' + esc(ticket.priority) + '</td><td><code>' + esc(ticket.user_id) + '</code></td>'
          + '<td>' + esc(fmtTime(ticket.created_at)) + '</td>'
          + '<td><button class="ghost" data-ticket="' + esc(ticket.id) + '">查看</button></td></tr>';
      });
      html += '</tbody></table>';
      if (!data.tickets || !data.tickets.length) html = '<div class="empty">没有工单。</div>';
      $('tickets-body').innerHTML = html;
    }).catch(function (error) {
      $('tickets-body').innerHTML = '';
      notice('tickets-notice', notConnected(error, '工单表未接入'));
    });
  }

  // ---- 用户报错反馈队列（“反馈给运维”）----

  function loadIncidents() {
    if (!$('incidents-body')) return;
    notice('incidents-notice', '');
    var status = ($('incidents-status') && $('incidents-status').value) || 'open';
    api('/api/incidents?status=' + encodeURIComponent(status)).then(function (data) {
      var html = '<table><thead><tr><th>时间</th><th>页面</th><th>错误文案</th>'
        + '<th>请求编号</th><th>用户</th><th>备注</th><th>状态</th><th></th></tr></thead><tbody>';
      (data.items || []).forEach(function (item) {
        var statusBadge = item.status === 'resolved'
          ? '<span class="badge closed">已处理</span>' + (item.resolvedBy ? '<div class="hint">' + esc(item.resolvedBy) + '</div>' : '')
          : '<span class="badge open">待处理</span>';
        html += '<tr><td>' + esc(fmtTime(item.at)) + '</td>'
          + '<td>' + esc(item.screen || '—') + (item.route ? '<div class="hint">' + esc(item.route) + '</div>' : '') + '</td>'
          + '<td style="white-space:pre-wrap;max-width:420px">' + esc(item.errorText) + '</td>'
          + '<td><code>' + esc(item.requestId || '—') + '</code></td>'
          + '<td><code>' + esc(item.userId ? item.userId.slice(0, 8) + '…' : '匿名') + '</code></td>'
          + '<td>' + esc(item.note || '—') + '</td>'
          + '<td>' + statusBadge + '</td>'
          + '<td>' + (item.status === 'resolved'
            ? ''
            : '<button type="button" class="ghost" data-incident-resolve="' + esc(item.id) + '">标记已处理</button>') + '</td></tr>';
      });
      html += '</tbody></table>';
      if (!data.items || !data.items.length) html = '<div class="empty">没有故障反馈。</div>';
      $('incidents-body').innerHTML = html;
    }).catch(function (error) {
      $('incidents-body').innerHTML = '';
      notice('incidents-notice', notConnected(error, '反馈队列读取失败'));
    });
  }

  var incidentsBody = $('incidents-body');
  if (incidentsBody) {
    incidentsBody.addEventListener('click', function (event) {
      var id = event.target && event.target.dataset ? event.target.dataset.incidentResolve : null;
      if (!id) return;
      var button = event.target;
      button.disabled = true;
      api('/api/incidents/' + encodeURIComponent(id) + '/resolve', { method: 'POST', body: {} }).then(function () {
        loadIncidents();
      }).catch(function (error) {
        button.disabled = false;
        notice('incidents-notice', notConnected(error, '标记失败'));
      });
    });
  }
  var incidentsForm = $('incidents-form');
  if (incidentsForm) {
    incidentsForm.addEventListener('submit', function (event) {
      event.preventDefault();
      loadIncidents();
    });
  }

  // ---- 举报队列（只读）----

  function loadReports() {
    notice('reports-notice', '');
    var status = $('reports-status') ? $('reports-status').value : '';
    var query = status ? '?status=' + encodeURIComponent(status) : '';
    api('/api/reports' + query).then(function (data) {
      var html = '<table><thead><tr><th>举报单号（非用户 ID）</th><th>举报原因</th><th>举报人 ID</th><th>被举报人 ID</th>'
        + '<th>状态</th><th>我的建议</th><th>建议动作</th><th>复核结果</th>'
        + '<th>处置结果</th><th>操作</th></tr></thead><tbody>';
      (data.reports || []).forEach(function (report) {
        var resolved = report.status === 'actioned' || report.status === 'dismissed';
        var suggestion = report.suggestion_status
          ? esc(report.suggestion_status) + (report.suggestion_note ? ' · ' + esc(report.suggestion_note) : '')
          : '<span class="hint">未提交</span>';
        var review = report.review_decision
          ? esc(report.review_decision) + (report.review_decision_reason ? ' · ' + esc(report.review_decision_reason) : '')
          : '<span class="hint">待复核</span>';
        var resolution = report.resolution_action
          ? esc(report.resolution_action) + (report.resolution ? ' · ' + esc(report.resolution) : '')
          : '<span class="hint">未处置</span>';
        html += '<tr><td><code>' + esc(report.id) + '</code></td><td>' + esc(report.reason)
          + '</td><td><code>' + esc(report.reporter_id || '未提供') + '</code></td>'
          + '<td><code>' + esc(report.target_user_id || '未提供') + '</code></td>'
          + '<td><span class="badge ' + esc(report.status) + '">' + esc(report.status) + '</span></td>'
          + '<td>' + suggestion + '</td>'
          + '<td>' + (report.suggested_action ? esc(report.suggested_action) : '—') + '</td>'
          + '<td>' + review + '</td>'
          + '<td>' + resolution + '</td>'
          + '<td>' + (resolved
            ? '<span class="hint">已结案，不可改建议</span>'
            : '<button type="button" class="ghost" data-suggest="' + esc(report.id) + '">写建议</button>') + '</td></tr>';
      });
      html += '</tbody></table>';
      if (!data.reports || !data.reports.length) html = '<div class="empty">没有举报。</div>';
      $('reports-body').innerHTML = html;
    }).catch(function (error) {
      $('reports-body').innerHTML = '';
      notice('reports-notice', notConnected(error, '举报队列未接入'));
    });
  }

  // 点击「写建议」：把举报 id 填进表单（不展开详情原文，保持最小字段边界）。
  var reportsBody = $('reports-body');
  if (reportsBody) {
    reportsBody.addEventListener('click', function (event) {
      var id = event.target && event.target.dataset ? event.target.dataset.suggest : null;
      if (!id) return;
      var form = $('suggest-form');
      if (!form) return;
      form.hidden = false;
      $('suggest-report-id').textContent = id;
      $('suggest-action').value = '';
      $('suggest-note').value = '';
      notice('suggest-notice', '');
      $('suggest-note').focus();
      form.scrollIntoView({ block: 'nearest' });
    });
  }

  var suggestForm = $('suggest-form');
  if (suggestForm) {
    suggestForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var id = $('suggest-report-id').textContent;
      var action = $('suggest-action').value;
      var note = $('suggest-note').value.trim();
      if (!id || !action || !note) {
        notice('suggest-notice', '请选择建议动作并填写内容', 'err');
        return;
      }
      notice('suggest-notice', '提交中…', 'warn');
      api('/api/reports/' + encodeURIComponent(id) + '/suggest', {
        method: 'POST', body: { suggestedAction: action, note: note }
      }).then(function () {
        notice('suggest-notice', '建议已写入复核队列，ops 端现在可以看到。', 'ok');
        $('suggest-form').hidden = true;
        loadReports(); // 回读同一份数据，双端状态即时一致
      }).catch(function (error) {
        notice('suggest-notice', notConnected(error, '建议写入失败'), 'err');
      });
    });
  }

  // ---- 约会反馈（只读 + 建议）----

  function loadFeedback() {
    notice('feedback-notice', '');
    var safety = $('feedback-safety') ? $('feedback-safety').value : '';
    var query = safety ? '?safety=' + encodeURIComponent(safety) : '';
    api('/api/feedback-queue' + query).then(function (data) {
      var html = '<table><thead><tr><th>id</th><th>安全</th><th>再次见面</th><th>评分</th>'
        + '<th>被反馈方</th><th>备注</th><th>我的建议</th><th>复核结果</th><th>时间</th><th>操作</th></tr></thead><tbody>';
      (data.feedback || []).forEach(function (row) {
        var suggestion = row.suggestion_status
          ? esc(row.suggestion_status) + (row.suggestion_note ? ' · ' + esc(row.suggestion_note) : '')
          : '<span class="hint">未提交</span>';
        var review = row.review_decision
          ? esc(row.review_decision) + (row.review_decision_reason ? ' · ' + esc(row.review_decision_reason) : '')
          : '<span class="hint">待复核</span>';
        var unsafe = row.safety === 'unsafe';
        html += '<tr><td><code>' + esc(row.id) + '</code></td>'
          + '<td><span class="badge ' + (unsafe ? 'open' : 'ok') + '">' + esc(row.safety) + '</span></td>'
          + '<td>' + esc(row.would_meet_again || '—') + '</td><td>' + esc(row.rating == null ? '—' : row.rating) + '</td>'
          + '<td><code>' + esc(row.peer_user_id || '—') + '</code></td>'
          + '<td>' + (row.note ? esc(row.note) : '<span class="hint">无</span>') + '</td>'
          + '<td>' + suggestion + '</td><td>' + review + '</td>'
          + '<td>' + esc(fmtTime(row.created_at)) + '</td>'
          + '<td><button type="button" class="ghost" data-fb-suggest="' + esc(row.id) + '">写建议</button></td></tr>';
      });
      html += '</tbody></table>';
      if (!data.feedback || !data.feedback.length) html = '<div class="empty">没有约会反馈。</div>';
      $('feedback-body').innerHTML = html;
    }).catch(function (error) {
      $('feedback-body').innerHTML = '';
      notice('feedback-notice', notConnected(error, '反馈队列未接入'));
    });
  }

  var feedbackBody = $('feedback-body');
  if (feedbackBody) {
    feedbackBody.addEventListener('click', function (event) {
      var id = event.target && event.target.dataset ? event.target.dataset.fbSuggest : null;
      if (!id) return;
      var form = $('fb-suggest-form');
      if (!form) return;
      form.hidden = false;
      $('fb-suggest-id').textContent = id;
      $('fb-suggest-action').value = '';
      $('fb-suggest-note').value = '';
      notice('fb-suggest-notice', '');
      $('fb-suggest-note').focus();
      form.scrollIntoView({ block: 'nearest' });
    });
  }

  var fbSuggestForm = $('fb-suggest-form');
  if (fbSuggestForm) {
    fbSuggestForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var id = $('fb-suggest-id').textContent;
      var action = $('fb-suggest-action').value;
      var note = $('fb-suggest-note').value.trim();
      if (!id || !action || !note) {
        notice('fb-suggest-notice', '请选择建议动作并填写内容', 'err');
        return;
      }
      notice('fb-suggest-notice', '提交中…', 'warn');
      api('/api/feedback-queue/' + encodeURIComponent(id) + '/suggest', {
        method: 'POST', body: { suggestedAction: action, note: note }
      }).then(function () {
        notice('fb-suggest-notice', '建议已写入复核队列，运维端现在可以看到。', 'ok');
        $('fb-suggest-form').hidden = true;
        loadFeedback();
      }).catch(function (error) {
        notice('fb-suggest-notice', notConnected(error, '建议写入失败'), 'err');
      });
    });
  }

  var feedbackForm = $('feedback-form');
  if (feedbackForm) {
    feedbackForm.addEventListener('submit', function (event) {
      event.preventDefault();
      loadFeedback();
    });
  }

  // ops 端复核队列：与客服端读的是同一条建议 + 同一份举报状态。
  function loadReviews() {
    notice('reviews-notice', '');
    var status = $('reviews-status') ? $('reviews-status').value : '';
    var query = status ? '?status=' + encodeURIComponent(status) : '';
    api('/api/reviews' + query).then(function (data) {
      var html = '<table><thead><tr><th>来源单号（非用户 ID）</th><th>举报人 ID</th><th>被举报人 ID</th><th>客服建议</th><th>建议动作</th>'
        + '<th>建议状态</th><th>复核决定</th><th>举报状态</th><th>处置动作</th><th>时间</th></tr></thead><tbody>';
      (data.reviews || []).forEach(function (item) {
        html += '<tr><td><code>' + esc(item.report_id || item.source_id) + '</code></td>'
          + '<td><code>' + esc(item.reporter_id || (item.source === 'feedback' ? '不适用（反馈）' : '未提供')) + '</code></td>'
          + '<td><code>' + esc(item.target_user_id || item.subject_user_id || '未提供') + '</code></td>'
          + '<td>' + esc(item.note || item.summary) + '</td>'
          + '<td>' + esc(item.suggested_action || '—') + '</td>'
          + '<td><span class="badge ' + esc(item.status) + '">' + esc(item.status) + '</span></td>'
          + '<td>' + (item.decision ? esc(item.decision) : '<span class="hint">待复核</span>') + '</td>'
          + '<td><span class="badge ' + esc(item.report_status || 'unknown') + '">' + esc(item.report_status || '—') + '</span></td>'
          + '<td>' + esc(item.resolution_action || '—') + '</td>'
          + '<td>' + esc(fmtTime(item.created_at)) + '</td></tr>';
      });
      html += '</tbody></table>';
      if (!data.reviews || !data.reviews.length) html = '<div class="empty">没有待复核的客服建议。</div>';
      $('reviews-body').innerHTML = html;
    }).catch(function (error) {
      $('reviews-body').innerHTML = '';
      notice('reviews-notice', notConnected(error, '复核队列未接入'));
    });
  }

  var reviewsForm = $('reviews-form');
  if (reviewsForm) {
    reviewsForm.addEventListener('submit', function (event) {
      event.preventDefault();
      loadReviews();
    });
  }

  var reportsForm = $('reports-form');
  if (reportsForm) {
    reportsForm.addEventListener('submit', function (event) {
      event.preventDefault();
      loadReports();
    });
  }

  var ticketsForm = $('tickets-form');
  if (ticketsForm) {
    ticketsForm.addEventListener('submit', function (event) {
      event.preventDefault();
      loadTickets();
    });
  }

  var ticketsBody = $('tickets-body');
  if (ticketsBody) {
    ticketsBody.addEventListener('click', function (event) {
      var id = event.target.dataset.ticket;
      if (id) loadTicketDetail(id);
    });
  }

  function loadTicketDetail(id) {
    notice('reply-notice', '');
    api('/api/tickets/' + encodeURIComponent(id)).then(function (data) {
      var ticket = data.ticket;
      currentTicket = ticket;
      var panel = $('ticket-detail-panel');
      if (panel) panel.hidden = false;

      var html = '<dl class="kv">'
        + '<dt>id</dt><dd><code>' + esc(ticket.id) + '</code></dd>'
        + '<dt>主题</dt><dd>' + esc(ticket.subject) + '</dd>'
        + '<dt>分类</dt><dd>' + esc(ticket.category) + '</dd>'
        + '<dt>内容</dt><dd>' + esc(ticket.body || '') + '</dd>'
        + '<dt>状态</dt><dd><span class="badge ' + esc(ticket.status) + '">' + esc(ticket.status) + '</span></dd>'
        + '<dt>优先级</dt><dd>' + esc(ticket.priority) + '</dd>'
        + '<dt>处理人</dt><dd><code>' + esc(ticket.assigned_to || '-') + '</code></dd>'
        + '<dt>创建 / 更新</dt><dd>' + esc(fmtTime(ticket.created_at)) + ' / ' + esc(fmtTime(ticket.updated_at)) + '</dd>';
      if (data.user) {
        html += '<dt>关联用户</dt><dd><code>' + esc(data.user.platform_id || '—') + '</code> · <code>' + esc(data.user.user_id) + '</code> ' + esc(data.user.email || '') + '</dd>';
        var profile = data.user.profile || {};
        html += '<dt>资料</dt><dd>intro: ' + esc(profile.intro || '-') + '<br>expect: ' + esc(profile.expect || '-') + '</dd>';
      }
      html += '<dt>审计</dt><dd>' + esc(data.audited) + '</dd></dl>';

      html += '<h2 class="mt-14">对话</h2>';
      if (!data.messages || !data.messages.length) {
        html += '<div class="empty">还没有回复。</div>';
      } else {
        html += '<table><thead><tr><th>时间</th><th>发送方</th><th>角色</th><th>内容</th></tr></thead><tbody>';
        data.messages.forEach(function (row) {
          html += '<tr><td>' + esc(fmtTime(row.created_at)) + '</td><td><code>' + esc(row.sender_id) + '</code></td>'
            + '<td>' + esc(row.sender_role) + '</td><td>' + esc(row.body) + '</td></tr>';
        });
        html += '</tbody></table>';
      }
      $('ticket-detail').innerHTML = html;

      var form = $('reply-form');
      if (form) {
        form.hidden = false;
        form.dataset.ticket = ticket.id;
        fillSelect($('reply-status'), data.allowed_next || [], '不修改');
        var button = form.querySelector('button');
        button.disabled = ticket.status === 'closed';
        if (ticket.status === 'closed') {
          notice('reply-notice', '工单已关闭（终态），不可继续处理。', 'warn');
        }
      }
    }).catch(function (error) {
      notice('tickets-notice', notConnected(error));
    });
  }

  var replyForm = $('reply-form');
  if (replyForm) {
    replyForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var id = replyForm.dataset.ticket || (currentTicket && currentTicket.id);
      if (!id) return;
      var status = $('reply-status').value;
      var priority = $('reply-priority').value;
      api('/api/tickets/' + encodeURIComponent(id) + '/reply', {
        method: 'POST',
        body: {
          body: $('reply-body').value,
          status: status || null,
          priority: priority || null
        }
      }).then(function () {
        notice('reply-notice', '已提交，数据库已写 ticket_reply 审计。', 'ok');
        $('reply-body').value = '';
        loadTickets();
        loadTicketDetail(id);
      }).catch(function (error) {
        notice('reply-notice', notConnected(error));
      });
    });
  }

  void app;
  loadSession();

  /* 语言切换：初始按 localStorage 应用一次；改动后重放当前 DOM */
  function applyAdminLang() {
    var langSel = $('lang');
    if (window.__i18n) {
      if (langSel) langSel.value = window.__i18n.currentLang();
      window.__i18n.applyLanguage(document);
    }
  }
  document.addEventListener('DOMContentLoaded', applyAdminLang);
  var langSel = $('lang');
  if (langSel) {
    langSel.addEventListener('change', function () {
      window.__i18n && window.__i18n.switchLang(langSel.value);
      applyAdminLang();
    });
  }
  applyAdminLang();
})();
