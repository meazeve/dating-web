/*
 * P2 onboarding 前端契约适配层（骨架，无网络）。
 * 契约来源：gitee/supabase/p2_onboarding/契约.md §7 与 字段.schema.json。
 * 本文件不访问网络、不读密钥、不进入演示模式；真实实现（Edge Function / 业务服务）落定后再注入 transport。
 * 未注入 transport 时所有方法返回结构化 MISSING_TRANSPORT 错误，绝不伪造成功。
 * 部署位置：复制到原型 app/ 目录（index.html 在 cloud.js 之后加载）。
 */
(function (root) {
  const STATES = Object.freeze([
    'S0_opening', 'S1_self', 'S2_expect', 'S3_gaps', 'S4_confirm',
    'S5_confirmed_not_eligible', 'S5_pool_eligible', 'abandoned'
  ]);
  const TERMINAL = Object.freeze(['S5_confirmed_not_eligible', 'S5_pool_eligible', 'abandoned']);
  const FIELD_STATUS = Object.freeze(['unknown', 'skipped', 'pending', 'answered']);
  const ADMISSION_REASONS = Object.freeze([
    'term_not_accepted', 'field_set_unconfirmed', 'admission_rule_unconfirmed',
    'all_unknown', 'insufficient_fields', 'low_confidence_gates', 'pass'
  ]);
  const SENSITIVITY = Object.freeze(['low', 'medium', 'high']);

  // 与 字段.schema.json 保持一致；改这里必须同步改 schema 并重跑 verify_p2_static.py
  const FIELDS = Object.freeze({
    display_name: { label: '怎么称呼你', type: 'fact', sensitivity: 'low', maxLength: 40 },
    gender: { label: '性别', type: 'fact', sensitivity: 'high' },
    birth_date: { label: '出生日期', type: 'fact', sensitivity: 'high' },
    city: { label: '常住城市', type: 'fact', sensitivity: 'medium', maxLength: 40 },
    height_cm: { label: '身高', type: 'fact', sensitivity: 'medium', min: 100, max: 250 },
    education_level: { label: '学历', type: 'fact', sensitivity: 'medium' },
    occupation: { label: '职业', type: 'fact', sensitivity: 'medium', maxLength: 60 },
    relationship_status: { label: '期待的恋爱状态', type: 'value', sensitivity: 'medium' },
    wants_kids: { label: '是否要孩子', type: 'value', sensitivity: 'medium' },
    bio_text: { label: '关于我', type: 'value', sensitivity: 'medium', maxLength: 2000 },
    expect_text: { label: '我想认识的人', type: 'value', sensitivity: 'medium', maxLength: 2000 },
    gender_preference: { label: '想认识的人的性别', type: 'hard_gate', sensitivity: 'high' }
  });
  const ENUMS = Object.freeze({
    gender: ['female', 'male', 'nonbinary', 'undisclosed'],
    education_level: ['high_school', 'associate', 'bachelor', 'master', 'doctorate', 'prefer_not_to_say'],
    relationship_status: ['casual', 'short_term', 'long_term', 'marriage', 'open'],
    wants_kids: ['yes', 'maybe', 'no', 'undecided'],
    gender_preference: ['female', 'male', 'nonbinary', 'undisclosed']
  });

  function uuid() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    throw new Error('crypto.randomUUID 不可用，拒绝生成弱幂等键');
  }

  function fail(code, message, extra) {
    return { ok: false, error: Object.assign({ code, message: String(message || code) }, extra || {}) };
  }
  function done(data) { return { ok: true, data }; }

  function validateField(key, entry) {
    const def = FIELDS[key];
    if (!def) return `未知字段 ${key}（不在字段登记表内，服务端也会忽略）`;
    if (!entry || typeof entry !== 'object') return `${key} 取值必须是对象`;
    if (!FIELD_STATUS.includes(entry.status)) return `${key} 状态非法：${entry.status}`;
    const hasValue = Object.prototype.hasOwnProperty.call(entry, 'value');
    if (entry.status === 'answered' && !hasValue) return `${key} 为 answered 时必须带 value`;
    if ((entry.status === 'unknown' || entry.status === 'skipped') && hasValue) return `${key} 为 ${entry.status} 时不能带 value`;
    if (entry.status !== 'answered') return null;
    const v = entry.value;
    if (ENUMS[key]) return ENUMS[key].includes(v) ? null : `${key} 取值不在枚举内`;
    if (key === 'birth_date') {
      if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return 'birth_date 必须是 YYYY-MM-DD';
      return null;
    }
    if (key === 'height_cm') {
      return Number.isInteger(v) && v >= def.min && v <= def.max ? null : 'height_cm 必须是 100–250 的整数';
    }
    if (key === 'bio_text' || key === 'expect_text') {
      return typeof v === 'string' && v.length <= def.maxLength ? null : `${key} 最多 ${def.maxLength} 字`;
    }
    const max = def.maxLength;
    if (typeof v === 'string' && v.length >= 1 && v.length <= max) return null;
    return `${key} 必须是 1–${max} 字的字符串`;
  }

  // 提交前只做结构校验；任何一项不过就不发请求，避免把坏数据写进库
  function validateDraft(fields) {
    const errors = [];
    Object.keys(fields || {}).forEach(key => {
      const e = validateField(key, fields[key]);
      if (e) errors.push(e);
    });
    return errors;
  }

  function createOnboardingApi(options) {
    const opts = options || {};
    const transport = opts.transport || null;        // 真实 HTTP 实现，待定
    const session = opts.session || (() => root.KB && root.KB.session);
    let inFlight = null;

    function currentUser() {
      const s = typeof session === 'function' ? session() : session;
      return s && s.user ? s.user.id : null;
    }

    function request(path, body) {
      if (!currentUser()) return Promise.resolve(fail('NOT_SIGNED_IN', '请先登录后再收集资料'));
      if (!transport || typeof transport.request !== 'function') {
        return Promise.resolve(fail('MISSING_TRANSPORT', 'P2 服务端契约尚未实现，禁止用本地假数据冒充已保存'));
      }
      return Promise.resolve(transport.request(path, body)).then(res => {
        if (!res || typeof res !== 'object') return fail('BAD_RESPONSE', '服务端返回结构非法');
        return res.ok === false ? res : done(res.data);
      }, err => fail('NETWORK', (err && err.message) || '网络错误'));
    }

    return {
      STATES, TERMINAL, FIELD_STATUS, ADMISSION_REASONS, SENSITIVITY, FIELDS, ENUMS,
      validateDraft,
      isTerminal(state) { return TERMINAL.includes(state); },
      canEnterPool(state) { return state === 'S5_pool_eligible'; },

      start() { return request('/onboarding/sessions', { force_new: false }); },
      getSession(id) {
        if (!id) return Promise.resolve(fail('BAD_ARGUMENT', '缺少会话 id'));
        return request(`/onboarding/sessions/${encodeURIComponent(id)}`);
      },
      getDraft(id) {
        if (!id) return Promise.resolve(fail('BAD_ARGUMENT', '缺少会话 id'));
        return request(`/onboarding/sessions/${encodeURIComponent(id)}/draft`);
      },
      sendMessage(id, content, clientMessageId) {
        if (!id) return Promise.resolve(fail('BAD_ARGUMENT', '缺少会话 id'));
        const text = String(content || '').trim();
        if (!text) return Promise.resolve(fail('BAD_ARGUMENT', '消息不能为空'));
        if (text.length > 4000) return Promise.resolve(fail('BAD_ARGUMENT', '消息最多 4000 字'));
        const key = clientMessageId || (opts.uuid || uuid)();   // 重试必须复用同一个 key
        return request(`/onboarding/sessions/${encodeURIComponent(id)}/messages`, {
          content: text, client_message_id: key
        }).then(res => {
          if (res.ok) res.data.client_message_id = key;
          return res;
        });
      },
      // 同一时刻只发一次确认；重复点击复用同一个幂等键，保证网络重试不产生第二个版本
      confirm(id, payload) {
        if (!id) return Promise.resolve(fail('BAD_ARGUMENT', '缺少会话 id'));
        if (inFlight) return inFlight;
        const fields = (payload && payload.fields) || {};
        const errors = validateDraft(fields);
        if (errors.length) return Promise.resolve(fail('VALIDATION', errors.join('；'), { errors }));
        const body = {
          draft_version: payload.draft_version,
          fields,
          open_questions: Array.isArray(payload.open_questions) ? payload.open_questions : [],
          accepted_terms_version: payload.accepted_terms_version || null,
          idempotency_key: payload.idempotency_key || (opts.uuid || uuid)()
        };
        inFlight = request(`/onboarding/sessions/${encodeURIComponent(id)}/confirm`, body)
          .then(res => {
            if (res.ok && res.data && res.data.admitted !== true) {
              // 不入池是正常业务结果，不是错误；把原因原样交给页面展示
              res.data.notice = res.data.admission_reason || 'not_eligible';
            }
            return res;
          })
          .finally(() => { inFlight = null; });
        return inFlight;
      }
    };
  }

  root.OnboardingAPI = { createOnboardingApi, validateDraft, STATES, TERMINAL, FIELD_STATUS, ADMISSION_REASONS, FIELDS, ENUMS };
})(typeof window !== 'undefined' ? window : globalThis);
