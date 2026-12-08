/*
 * web/flow-logic.js —— 端到端流程里的纯函数（Lane E）
 *
 * 目的：把 real-flow.js 里的「状态 → 文案 / 页面阶段」映射抽出来，使它可以脱离 DOM
 * 被 node --test 直接测试（web/tests/flow-logic.test.cjs）。
 *
 * 只放无副作用的纯函数：不读 window、不发请求、不碰 localStorage。
 * real-flow.js 通过 window.FlowLogic 使用；Node 通过 require 使用。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.FlowLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* 契约 §4.2/§4.4 状态 → 用户可读文案 */
  var MATCH_TEXT = {
    pending_dialogue: '正在生成分身对话',
    dialogue_running: '分身对话进行中',
    awaiting_decision: '等待你的选择',
    mutual_yes: '双方都愿意见面',
    declined: '本次匹配已结束',
    expired: '本次匹配已超时',
    cancelled: '本次匹配已取消',
    completed: '本次匹配已完成'
  };

  var DATE_TEXT = {
    proposed: '等待选择',
    selected: '已选择，等待确认',
    confirmed: '已确认',
    completed: '已完成',
    no_show: '未赴约',
    cancelled: '已取消',
    expired: '已过期'
  };

  var ADMISSION_TEXT = {
    pass: '',
    insufficient_fields: '资料还差几项关键信息，补齐后才能入池',
    male_review_pending: '男性资料需要人工审核，审核通过后才能入池',
    term_not_accepted: '需要先同意用户协议与隐私政策',
    low_confidence_gates: '请再确认一下性别和出生日期，可以直接在聊天里补充',
    weekly_quota: '本周的匹配名额已用完',
    no_candidate: '本轮没有找到合适的人',
    review_pending: '资料正在人工审核中'
  };

  function admissionText(reason, message, details) {
    var labels = { display_name: '称呼', gender: '性别', birth_date: '出生日期', city: '常住城市', occupation: '职业' };
    var info = details || {};
    var missing = info.missingFields || (info.gate && info.gate.missingFields) || [];
    var required = Array.isArray(missing) ? missing.filter(function (key) { return Object.prototype.hasOwnProperty.call(labels, key); }) : [];
    var text = typeof message === 'string' ? message.trim() : '';
    var technical = /\b(?:[a-z]+_[a-z_]+|[A-Z][A-Z0-9_]{2,}|unknown|confidence|undefined|null|gender|city|occupation)\b|置信度/;
    if (text && /[\u3400-\u9fff]/.test(text) && !technical.test(text)) return text;
    if (required.length) return required.map(function (key) { return labels[key] + '还没有填写'; }).join('；') + '，可以继续聊天补充。';
    var raw = [reason, text].filter(Boolean).join(' ');
    var keys = Object.keys(labels).filter(function (key) { return new RegExp('(?:^|[^a-z])' + key + '(?:$|[^a-z])', 'i').test(raw); });
    if (keys.length) return keys.map(function (key) { return labels[key] + '还需要确认'; }).join('；') + '，可以继续聊天补充。';
    return ADMISSION_TEXT[reason] || '资料还需要确认，可以继续聊天补充。';
  }

  var REPORT_TEXT = {
    harassment: '骚扰或施压', fraud: '诈骗或索取财物', impersonation: '冒充他人',
    sexual_content: '不当内容', hate: '仇恨言论', minor: '涉及未成年人',
    spam: '广告或垃圾信息', off_platform: '诱导私下交易', no_show: '爽约', other: '其他'
  };

  var TERMINAL_MATCH = ['mutual_yes', 'declined', 'expired', 'cancelled', 'completed'];
  var DECIDED = ['accept', 'decline'];

  /* 错误 → 人话。err 只依赖 code/network/timeout/message，便于单测。 */
  function errText(err) {
    if (!err) return '未知错误';
    if (err.network) return err.timeout ? '请求超时，请检查网络后重试' : '网络不可用，无法连接服务';
    var map = {
      AUTH_REQUIRED: '登录已过期，请重新登录',
      AUTH_INVALID: '登录已过期，请重新登录',
      FORBIDDEN: '没有权限执行该操作',
      CONSENT_REQUIRED: '请先同意用户协议与隐私政策',
      PROFILE_INCOMPLETE: '资料还不完整，请先补齐资料',
      ADMISSION_BLOCKED: '当前资料还不满足匹配条件',
      STATE_INVALID: '当前状态不能执行该操作，请刷新后重试',
      DECISION_CLOSED: '该匹配已结束或你已经表过态',
      MATCH_NOT_ACTIVE: '该匹配已不在可操作状态',
      CONFLICT: '数据已在别处更新，请刷新后重试',
      IDEMPOTENCY_CONFLICT: '重复提交的内容不一致，请刷新后重试',
      DATE_INVALID: '约会方案不合法：需 3–5 个方案，每个 30–240 分钟，且至少提前 2 小时',
      VALIDATION_ERROR: (err && err.message) || '填写内容不合法',
      RATE_LIMITED: '操作太频繁，请稍后再试',
      UPSTREAM_LLM: '模型服务暂不可用，消息已保存，可以重试',
      UPSTREAM_DB: '数据服务暂不可用，请稍后重试',
      NOT_FOUND: '找不到该内容，可能已被清理',
      NOT_IMPLEMENTED: '该能力后端尚未实现',
      NETWORK: err.timeout ? '请求超时，请检查网络后重试' : '网络不可用，无法连接服务'
    };
    return map[err.code] || err.message || '请求失败';
  }

  /* 展示时间统一 Asia/Shanghai，避免浏览器本地时区把约会时间显示错 */
  var TZ = 'Asia/Shanghai';
  function safeFormat(iso, options) {
    if (!iso) return '';
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('zh-CN', Object.assign({ timeZone: TZ }, options)).format(d);
    } catch (_) {
      return d.toISOString().slice(0, 16).replace('T', ' ');
    }
  }
  function fmtDate(iso) { return safeFormat(iso, { month: 'long', day: 'numeric', weekday: 'short' }); }
  function fmtClock(iso) { return safeFormat(iso, { hour: '2-digit', minute: '2-digit', hour12: false }); }
  function fmtWhen(iso) { return [fmtDate(iso), fmtClock(iso)].filter(Boolean).join(' '); }

  /*
   * 双向意愿的展示口径（契约 §9.7 GET /api/matches/:id）：
   *   - 本人未表态前，对方的选择不可见；
   *   - 终态才允许展示对方是否愿意见面；
   *   - mutual_yes / completed 意味着双方都 accept。
   * 返回值只用于文案，不参与任何权限判断。
   */
  function decisionSummary(input) {
    var opts = input || {};
    var status = opts.matchStatus || null;
    var my = opts.myDecision || 'pending';
    var peer = opts.peerDecision || null;
    var terminal = TERMINAL_MATCH.indexOf(status) !== -1;
    var iDecided = DECIDED.indexOf(my) !== -1;

    var mine = my === 'accept' ? '你：愿意见面' : my === 'decline' ? '你：暂时不见' : '你：还没表态';
    var peerVisible = false;
    var their;

    if (status === 'mutual_yes' || status === 'completed') {
      peerVisible = true;
      their = '对方：愿意见面';
    } else if (peer && (terminal || iDecided)) {
      /* 隐私：本人没表态、且不是终态时，即便接口返回了 peerDecision 也不能展示 */
      peerVisible = true;
      their = peer === 'accept' ? '对方：愿意见面' : '对方：暂时不见';
    } else if (terminal && status === 'declined' && my !== 'decline') {
      /* 我只可能是被拒绝方：对方已表态，但接口不返回对方明细 */
      peerVisible = true;
      their = '对方：暂时不见';
    } else if (iDecided && status === 'awaiting_decision') {
      their = '对方：等待回应';
    } else {
      their = '对方：未表态';
    }

    return {
      mine: mine,
      peer: their,
      peerVisible: peerVisible,
      myDecision: my,
      canDecide: status === 'awaiting_decision' && !iDecided,
      waiting: status === 'awaiting_decision' && my === 'accept',
      mutual: status === 'mutual_yes' || status === 'completed'
    };
  }

  /*
   * 匹配页的阶段（替代原来的 6 秒假跳转）：
   *   scanning 首次查询中 / waiting 查询完成但没有匹配 / found 有匹配 / offline 网络断了 / error 其它错误
   */
  function matchPhase(input) {
    var opts = input || {};
    var status = opts.status;
    if (status === 'offline') return 'offline';
    if (status === 'error') return 'error';
    if (status === 'ready') return opts.hasMatch ? 'found' : 'waiting';
    return 'scanning';
  }

  function matchingView(matching, attempt) {
    var messages = {
      running: '分身正在沟通，请稍候',
      waiting_owner: '分身想问你几个问题，去「我的分身 → 对话记录」回复后继续',
      completed_without_recommendation: '本轮沟通已结束，暂未形成见面建议',
      no_candidate: '暂无合适候选，请稍后再试',
      failed: '本轮匹配未能完成，请稍后重试',
      published: '已生成见面建议，请查看匹配结果'
    };
    if (!matching || !Object.prototype.hasOwnProperty.call(messages, matching.status)) return null;
    var terminal = matching.status !== 'running' && matching.status !== 'waiting_owner';
    if (attempt && terminal) {
      var accepted = Date.parse(attempt.acceptedAt);
      var started = Date.parse(matching.startedAt);
      if (!Number.isFinite(accepted) || !Number.isFinite(started) || started < accepted) return null;
    }
    return {
      status: matching.status,
      terminal: terminal,
      message: typeof matching.message === 'string' && matching.message.trim() ? matching.message : messages[matching.status]
    };
  }

  /*
   * 约会方案校验（契约 §9.7 proposals）：3–5 个、30–240 分钟、startAt 至少 2 小时后。
   * 返回 { ok, code, message }，页面直接显示 message。
   */
  function proposalIssue(list, nowMs) {
    var items = Array.isArray(list) ? list : [];
    if (items.length < 3 || items.length > 5) {
      return { ok: false, code: 'COUNT', message: '需要 3–5 个方案' };
    }
    for (var i = 0; i < items.length; i += 1) {
      var p = items[i] || {};
      if (!p.startAt || !p.placeName || !p.placeArea) {
        return { ok: false, code: 'FIELDS', message: '每个方案都要填日期、时间、地点名称和区域' };
      }
      var start = new Date(p.startAt).getTime();
      var end = new Date(p.endAt).getTime();
      if (!(end > start)) return { ok: false, code: 'RANGE', message: '结束时间必须晚于开始时间' };
      var minutes = (end - start) / 60000;
      if (minutes < 30 || minutes > 240) {
        return { ok: false, code: 'DURATION', message: '每个方案时长需在 30–240 分钟之间' };
      }
      if (typeof nowMs === 'number' && start < nowMs + 2 * 3600 * 1000) {
        return { ok: false, code: 'LEAD_TIME', message: '最早方案也要在 2 小时之后' };
      }
    }
    return { ok: true, code: null, message: '' };
  }

  /* 状态 → 角标文案；未知状态原样返回，避免前端猜语义 */
  function matchLabel(status) { return MATCH_TEXT[status] || status || ''; }
  function dateLabel(status) { return DATE_TEXT[status] || status || ''; }

  /*
   * 决策辅助（dialogue.decisionSupport）的展示口径。
   *
   * 后端只是在 match 详情 / 对话结论上「追加」这个字段：它不改变 accept/decline、
   * 不改评分，也不碰约会提案。前端也只把它当「可参考的推测」展示，不参与任何判断。
   *
   * 归一化原则：
   *   - 只接受标量文案，对象/数组/函数一律丢弃 → 输出里不可能出现 [object Object]；
   *   - 缺 label / hypothesis / 证据（quote）的条目整条丢弃，不拿半截数据去猜；
   *   - 枚举只认契约里的值，未知值按最保守的一档处理。
   */
  var DS_DISCLAIMER = '以下是 AI 依据分身对话的推测，不是事实，仅供你本人判断，不影响是否见面。';
  var DS_CONFIDENCE = { low: '低', medium: '中', high: '高' };
  var DS_SEVERITY = { low: '低', medium: '中', high: '高' };
  var DS_TRADEOFF = {
    conflict: '需要权衡的冲突',
    information_gap: '还没聊清楚',
    compensating_strength: '可以加分的契合点'
  };
  var DS_DECISION_USE = {
    informational: '只作参考信息',
    human_review_only: '需你本人确认，不作为决策依据'
  };
  var DS_MAX_EVIDENCE = 3;
  var DS_MAX_ITEMS = 5;

  /* 标量 → 文案；对象/数组/函数返回空串（不 String(obj)） */
  function dsText(value) {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
    if (typeof value === 'boolean') return String(value);
    return '';
  }

  /* 数组原样；单个对象按「一条」处理；字符串/数字等标量直接丢弃 */
  function dsList(value) {
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') return [value];
    return [];
  }

  function dsEntry(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }

  function dsEnum(map, value, fallback) {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(map, value) ? value : fallback;
  }

  function dsEvidence(value) {
    var raw = dsList(value);
    var out = [];
    for (var i = 0; i < raw.length; i += 1) {
      var entry = dsEntry(raw[i]);
      if (!entry) continue;
      var quote = dsText(entry.quote);
      if (!quote) continue;
      var round = Number(entry.round);
      out.push({
        quote: quote,
        round: Number.isFinite(round) && round >= 0 ? String(Math.floor(round)) : ''
      });
      if (out.length >= DS_MAX_EVIDENCE) break;
    }
    return out;
  }

  function decisionSupportView(ds) {
    if (!ds || typeof ds !== 'object' || Array.isArray(ds)) return null;

    var inferences = [];
    var rawInferences = dsList(ds.inferences);
    for (var i = 0; i < rawInferences.length && inferences.length < DS_MAX_ITEMS; i += 1) {
      var item = dsEntry(rawInferences[i]);
      if (!item) continue;
      var label = dsText(item.label);
      var hypothesis = dsText(item.hypothesis);
      var evidence = dsEvidence(item.evidence);
      if (!label || !hypothesis || !evidence.length) continue;
      /* 敏感判断必须只给人看：sensitivity=high 或 decisionUse=human_review_only 都算 */
      var sensitive = item.sensitivity === 'high' || item.decisionUse === 'human_review_only';
      var decisionUse = sensitive ? 'human_review_only' : dsEnum(DS_DECISION_USE, item.decisionUse, 'informational');
      inferences.push({
        label: label,
        hypothesis: hypothesis,
        evidence: evidence,
        confidenceLabel: DS_CONFIDENCE[dsEnum(DS_CONFIDENCE, item.confidence, 'low')],
        sensitive: sensitive,
        decisionUseLabel: DS_DECISION_USE[decisionUse]
      });
    }

    var tradeoffs = [];
    var rawTradeoffs = dsList(ds.tradeoffs);
    for (var j = 0; j < rawTradeoffs.length && tradeoffs.length < DS_MAX_ITEMS; j += 1) {
      var trade = dsEntry(rawTradeoffs[j]);
      if (!trade) continue;
      var summary = dsText(trade.summary);
      var type = dsEnum(DS_TRADEOFF, trade.type, '');
      if (!type || !summary) continue;
      tradeoffs.push({
        typeLabel: DS_TRADEOFF[type],
        severityLabel: DS_SEVERITY[dsEnum(DS_SEVERITY, trade.severity, 'low')],
        summary: summary
      });
    }

    return {
      disclaimer: dsText(ds.disclaimer) || DS_DISCLAIMER,
      inferences: inferences,
      tradeoffs: tradeoffs
    };
  }

  return {
    MATCH_TEXT: MATCH_TEXT,
    DATE_TEXT: DATE_TEXT,
    ADMISSION_TEXT: ADMISSION_TEXT,
    REPORT_TEXT: REPORT_TEXT,
    errText: errText,
    admissionText: admissionText,
    fmtDate: fmtDate,
    fmtClock: fmtClock,
    fmtWhen: fmtWhen,
    decisionSummary: decisionSummary,
    matchPhase: matchPhase,
    matchingView: matchingView,
    proposalIssue: proposalIssue,
    matchLabel: matchLabel,
    dateLabel: dateLabel,
    decisionSupportView: decisionSupportView
  };
});
