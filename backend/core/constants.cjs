'use strict';

/**
 * MVP 共享常量（唯一来源）
 * ------------------------------------------------------------------
 * 本文件是四条后端工作流 + 前端的共同契约常量。零依赖、CommonJS。
 * 修改本文件属于「地基变更」：必须同步 docs/MVP_CONTRACT.md 与 docs/DECISIONS.md，
 * 并在 docs/STATUS.md 记录证据等级。业务代码不得在本地复制一份枚举。
 *
 * 字段权威来源：supabase/p2_onboarding/字段.schema.json
 * 状态权威来源：supabase/p2_onboarding/001_onboarding.sql
 */

const ONBOARDING_STATES = Object.freeze({
  S0_OPENING: 'S0_opening',
  S1_SELF: 'S1_self',
  S2_EXPECT: 'S2_expect',
  S3_GAPS: 'S3_gaps',
  S4_CONFIRM: 'S4_confirm',
  S5_CONFIRMED_NOT_ELIGIBLE: 'S5_confirmed_not_eligible',
  S5_POOL_ELIGIBLE: 'S5_pool_eligible',
  ABANDONED: 'abandoned'
});

const ONBOARDING_STATE_LIST = Object.freeze([
  ONBOARDING_STATES.S0_OPENING,
  ONBOARDING_STATES.S1_SELF,
  ONBOARDING_STATES.S2_EXPECT,
  ONBOARDING_STATES.S3_GAPS,
  ONBOARDING_STATES.S4_CONFIRM,
  ONBOARDING_STATES.S5_CONFIRMED_NOT_ELIGIBLE,
  ONBOARDING_STATES.S5_POOL_ELIGIBLE,
  ONBOARDING_STATES.ABANDONED
]);

const ONBOARDING_TERMINAL_STATES = Object.freeze([
  ONBOARDING_STATES.S5_CONFIRMED_NOT_ELIGIBLE,
  ONBOARDING_STATES.S5_POOL_ELIGIBLE,
  ONBOARDING_STATES.ABANDONED
]);

const ONBOARDING_ACTIVE_STATES = Object.freeze([
  ONBOARDING_STATES.S0_OPENING,
  ONBOARDING_STATES.S1_SELF,
  ONBOARDING_STATES.S2_EXPECT,
  ONBOARDING_STATES.S3_GAPS,
  ONBOARDING_STATES.S4_CONFIRM
]);

const ONBOARDING_MODES = Object.freeze({
  STANDARD: 'standard',
  DEEP: 'deep'
});

const FIELD_TYPES = Object.freeze({
  FACT: 'fact',
  VALUE: 'value',
  HARD_GATE: 'hard_gate',
  SOFT_PREF: 'soft_pref'
});

const SENSITIVITY = Object.freeze({
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high'
});

const FIELD_STATUSES = Object.freeze({
  UNKNOWN: 'unknown',
  SKIPPED: 'skipped',
  PENDING: 'pending',
  ANSWERED: 'answered'
});

const FIELD_SOURCES = Object.freeze({
  AGENT_EXTRACT: 'agent_extract',
  USER_EDIT: 'user_edit',
  P1_IMPORT: 'p1_import'
});

/** 默认可见性：match_card / after_mutual / never */
const VISIBILITY = Object.freeze({
  MATCH_CARD: 'match_card',
  AFTER_MUTUAL: 'after_mutual',
  NEVER: 'never'
});

const GENDERS = Object.freeze(['female', 'male', 'nonbinary', 'undisclosed']);
const EDUCATION_LEVELS = Object.freeze([
  'high_school',
  'associate',
  'bachelor',
  'master',
  'doctorate',
  'prefer_not_to_say'
]);
const RELATIONSHIP_STATUSES = Object.freeze([
  'casual',
  'short_term',
  'long_term',
  'marriage',
  'open'
]);
const WANTS_KIDS = Object.freeze(['yes', 'maybe', 'no', 'undecided']);

/**
 * 12 字段登记（与 字段.schema.json 一一对应）
 * - defaultVisibility 是本轮产品默认值，不是数据库列；
 * - high 敏感字段不得出现在候选卡投影中；
 * - gender 只用于双向硬门，不向匹配对象暴露；
 * - gender_preference 保留为字段，仅用于匹配期的双向性别硬门，不阻塞入池确认。
 */
const FIELDS = Object.freeze([
  Object.freeze({
    key: 'display_name', label: '称呼', type: FIELD_TYPES.FACT,
    sensitivity: SENSITIVITY.LOW, defaultVisibility: VISIBILITY.MATCH_CARD,
    schema: Object.freeze({ kind: 'string', minLength: 1, maxLength: 40 })
  }),
  Object.freeze({
    key: 'gender', label: '性别', type: FIELD_TYPES.FACT,
    sensitivity: SENSITIVITY.HIGH, defaultVisibility: VISIBILITY.NEVER,
    immutableAfterConfirm: true, hardGate: true,
    schema: Object.freeze({ kind: 'enum', values: GENDERS })
  }),
  Object.freeze({
    key: 'birth_date', label: '出生日期', type: FIELD_TYPES.FACT,
    sensitivity: SENSITIVITY.HIGH, defaultVisibility: VISIBILITY.NEVER,
    schema: Object.freeze({ kind: 'date', format: 'YYYY-MM-DD' })
  }),
  Object.freeze({
    key: 'city', label: '常住城市', type: FIELD_TYPES.FACT,
    sensitivity: SENSITIVITY.MEDIUM, defaultVisibility: VISIBILITY.MATCH_CARD,
    schema: Object.freeze({ kind: 'string', minLength: 1, maxLength: 40 })
  }),
  Object.freeze({
    key: 'height_cm', label: '身高', type: FIELD_TYPES.FACT,
    sensitivity: SENSITIVITY.MEDIUM, defaultVisibility: VISIBILITY.AFTER_MUTUAL,
    schema: Object.freeze({ kind: 'integer', minimum: 100, maximum: 250 })
  }),
  Object.freeze({
    key: 'education_level', label: '学历', type: FIELD_TYPES.FACT,
    sensitivity: SENSITIVITY.MEDIUM, defaultVisibility: VISIBILITY.AFTER_MUTUAL,
    schema: Object.freeze({ kind: 'enum', values: EDUCATION_LEVELS })
  }),
  Object.freeze({
    key: 'occupation', label: '职业', type: FIELD_TYPES.FACT,
    sensitivity: SENSITIVITY.MEDIUM, defaultVisibility: VISIBILITY.AFTER_MUTUAL,
    schema: Object.freeze({ kind: 'string', minLength: 1, maxLength: 60 })
  }),
  Object.freeze({
    key: 'relationship_status', label: '期待的恋爱状态', type: FIELD_TYPES.VALUE,
    sensitivity: SENSITIVITY.MEDIUM, defaultVisibility: VISIBILITY.AFTER_MUTUAL,
    schema: Object.freeze({ kind: 'enum_array', values: RELATIONSHIP_STATUSES, minItems: 1, maxItems: 5 })
  }),
  Object.freeze({
    key: 'wants_kids', label: '是否要孩子', type: FIELD_TYPES.VALUE,
    sensitivity: SENSITIVITY.MEDIUM, defaultVisibility: VISIBILITY.AFTER_MUTUAL,
    schema: Object.freeze({ kind: 'enum', values: WANTS_KIDS })
  }),
  Object.freeze({
    key: 'bio_text', label: '关于我', type: FIELD_TYPES.VALUE,
    sensitivity: SENSITIVITY.MEDIUM, defaultVisibility: VISIBILITY.AFTER_MUTUAL,
    schema: Object.freeze({ kind: 'string', maxLength: 2000 })
  }),
  Object.freeze({
    key: 'expect_text', label: '我想认识的人', type: FIELD_TYPES.VALUE,
    sensitivity: SENSITIVITY.MEDIUM, defaultVisibility: VISIBILITY.AFTER_MUTUAL,
    schema: Object.freeze({ kind: 'string', maxLength: 2000 })
  }),
  Object.freeze({
    key: 'gender_preference', label: '想认识的人的性别', type: FIELD_TYPES.HARD_GATE,
    sensitivity: SENSITIVITY.HIGH, defaultVisibility: VISIBILITY.NEVER,
    hardGate: true, draft: true,
    schema: Object.freeze({ kind: 'enum_array', values: GENDERS, minItems: 1, maxItems: 4 })
  })
]);

const FIELD_KEYS = Object.freeze(FIELDS.map(field => field.key));

const FIELD_BY_KEY = Object.freeze(
  FIELDS.reduce((acc, field) => {
    acc[field.key] = field;
    return acc;
  }, Object.create(null))
);

/**
 * 入池必答 5 项：全部 answered 才能确认入池。
 * 其余 7 项（height_cm / education_level / relationship_status / wants_kids /
 * bio_text / expect_text / gender_preference）均为选填，可在确认后继续补充，
 * 不阻塞入池（见 gate.cjs / repositories 的准入判定）。
 */
const ENTRY_FIELDS = Object.freeze(['display_name', 'gender', 'birth_date', 'city', 'occupation']);

/** 阻断性硬门：目前只有 gender（置信度 < admission_min_confidence 时阻断确认）。 */
const HARD_GATE_FIELDS = Object.freeze(['gender']);

const IMMUTABLE_AFTER_CONFIRM_FIELDS = Object.freeze(['gender']);

/** 派生字段：不是 12 字段，不落库为画像字段，由 birth_date 计算。 */
const DERIVED_FIELDS = Object.freeze([
  Object.freeze({
    key: 'age_band', label: '年龄段', derivedFrom: 'birth_date',
    sensitivity: SENSITIVITY.MEDIUM, defaultVisibility: VISIBILITY.MATCH_CARD,
    examples: Object.freeze(['18-24', '25-29', '30-34', '35-39', '40-44', '45-49', '50-54', '55-59', '60+'])
  })
]);

const MATCH_STATUSES = Object.freeze({
  PENDING_DIALOGUE: 'pending_dialogue',
  DIALOGUE_RUNNING: 'dialogue_running',
  AWAITING_DECISION: 'awaiting_decision',
  MUTUAL_YES: 'mutual_yes',
  DECLINED: 'declined',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
  COMPLETED: 'completed'
});

const MATCH_STATUS_LIST = Object.freeze([
  MATCH_STATUSES.PENDING_DIALOGUE,
  MATCH_STATUSES.DIALOGUE_RUNNING,
  MATCH_STATUSES.AWAITING_DECISION,
  MATCH_STATUSES.MUTUAL_YES,
  MATCH_STATUSES.DECLINED,
  MATCH_STATUSES.EXPIRED,
  MATCH_STATUSES.CANCELLED,
  MATCH_STATUSES.COMPLETED
]);

const MATCH_TERMINAL_STATUSES = Object.freeze([
  MATCH_STATUSES.DECLINED,
  MATCH_STATUSES.EXPIRED,
  MATCH_STATUSES.CANCELLED,
  MATCH_STATUSES.COMPLETED
]);

const MATCH_ACTIVE_STATUSES = Object.freeze([
  MATCH_STATUSES.PENDING_DIALOGUE,
  MATCH_STATUSES.DIALOGUE_RUNNING,
  MATCH_STATUSES.AWAITING_DECISION,
  MATCH_STATUSES.MUTUAL_YES
]);

// 终态（declined 等）配对一个月后可再配一次：同一对不做永久排除。
const MATCH_RETRY_COOLDOWN_DAYS = 30;

const DECISIONS = Object.freeze(['accept', 'decline']);

const DECISION_STATES = Object.freeze(['pending', 'accept', 'decline', 'expired']);

const DATE_STATUSES = Object.freeze({
  PROPOSED: 'proposed',
  SELECTED: 'selected',
  CONFIRMED: 'confirmed',
  COMPLETED: 'completed',
  NO_SHOW: 'no_show',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired'
});

const DATE_STATUS_LIST = Object.freeze([
  DATE_STATUSES.PROPOSED,
  DATE_STATUSES.SELECTED,
  DATE_STATUSES.CONFIRMED,
  DATE_STATUSES.COMPLETED,
  DATE_STATUSES.NO_SHOW,
  DATE_STATUSES.CANCELLED,
  DATE_STATUSES.EXPIRED
]);

const DATE_PROPOSAL_STATUSES = Object.freeze(['proposed', 'selected', 'rejected']);

const FEEDBACK_SAFETY = Object.freeze(['safe', 'unsafe']);
const WOULD_MEET_AGAIN = Object.freeze(['yes', 'maybe', 'no']);

const REPORT_REASONS = Object.freeze([
  'harassment',
  'fraud',
  'impersonation',
  'sexual_content',
  'hate',
  'minor',
  'spam',
  'off_platform',
  'no_show',
  'other'
]);

const REPORT_STATUSES = Object.freeze(['open', 'reviewing', 'actioned', 'dismissed']);

const REPORT_ACTIONS = Object.freeze(['warn', 'suspend', 'ban', 'dismiss']);

/**
 * 复核队列（P0 占位）：人工复核项的来源 / 状态 / 决定。
 * 权威 SQL：supabase/p4_mvp/005_review_item.sql（枚举值必须逐字一致）。
 * 只做「收集 + 人审」，不自动封禁、不自动改匹配状态。
 */
const REVIEW_ITEM_SOURCES = Object.freeze(['decision_support', 'moderation', 'report']);
const REVIEW_ITEM_STATUSES = Object.freeze(['pending', 'reviewed', 'dismissed', 'escalated']);
const REVIEW_ITEM_DECISIONS = Object.freeze(['review', 'dismiss', 'escalate']);
const REVIEW_ITEM_SEVERITIES = Object.freeze(['low', 'medium', 'high']);
/** decision → status 的唯一映射，memory / supabase / API 共用。 */
const REVIEW_ITEM_DECISION_STATUS = Object.freeze({
  review: 'reviewed',
  dismiss: 'dismissed',
  escalate: 'escalated'
});

const BAN_SCOPES = Object.freeze(['login', 'matching', 'all']);
const BAN_STATUSES = Object.freeze(['active', 'expired', 'lifted']);

const CHECKIN_STATUSES = Object.freeze(['safe', 'need_help', 'cancel']);

const USER_ROLES = Object.freeze(['user', 'ops', 'admin']);
const USER_STATUSES = Object.freeze(['active', 'suspended', 'deletion_pending', 'deleted']);
const REVIEW_STATUSES = Object.freeze(['not_required', 'pending', 'approved', 'rejected']);

const NOTIFICATION_TYPES = Object.freeze([
  'match_new',
  'decision_needed',
  'mutual_yes',
  'match_declined',
  'date_proposed',
  'date_selected',
  'date_confirmed',
  'date_reminder',
  'date_completed',
  'feedback_request',
  'safety_checkin',
  'moderation',
  'system'
]);

/* 城市→省份映射（主流城市覆盖；未收录城市回退为「市名即省名」，即退化为同城硬门槛）。
   匹配规则（产品确认 2026-12-06）：省份是硬门槛，城市只是软打分。 */
const CITY_PROVINCE = Object.freeze({
  '上海': '上海', '北京': '北京', '天津': '天津', '重庆': '重庆',
  '广州': '广东', '深圳': '广东', '珠海': '广东', '佛山': '广东', '东莞': '广东', '中山': '广东',
  '惠州': '广东', '江门': '广东', '肇庆': '广东', '汕头': '广东', '潮州': '广东', '揭阳': '广东',
  '汕尾': '广东', '梅州': '广东', '清远': '广东', '韶关': '广东', '河源': '广东', '云浮': '广东',
  '阳江': '广东', '茂名': '广东', '湛江': '广东',
  '成都': '四川', '绵阳': '四川', '德阳': '四川', '宜宾': '四川', '南充': '四川', '乐山': '四川',
  '泸州': '四川', '自贡': '四川', '攀枝花': '四川', '遂宁': '四川', '内江': '四川', '广元': '四川',
  '眉山': '四川', '资阳': '四川', '雅安': '四川', '巴中': '四川', '达州': '四川', '广安': '四川',
  '青岛': '山东', '济南': '山东', '烟台': '山东', '潍坊': '山东', '淄博': '山东', '临沂': '山东',
  '泰安': '山东', '威海': '山东', '德州': '山东', '聊城': '山东', '菏泽': '山东', '滨州': '山东',
  '枣庄': '山东', '日照': '山东', '东营': '山东', '济宁': '山东',
  '杭州': '浙江', '宁波': '浙江', '温州': '浙江', '嘉兴': '浙江', '湖州': '浙江', '绍兴': '浙江',
  '金华': '浙江', '衢州': '浙江', '舟山': '浙江', '台州': '浙江', '丽水': '浙江',
  '南京': '江苏', '苏州': '江苏', '无锡': '江苏', '常州': '江苏', '镇江': '江苏', '南通': '江苏',
  '扬州': '江苏', '徐州': '江苏', '连云港': '江苏', '淮安': '江苏', '盐城': '江苏', '泰州': '江苏',
  '宿迁': '江苏',
  '武汉': '湖北', '长沙': '湖南', '郑州': '河南', '合肥': '安徽', '福州': '福建', '厦门': '福建',
  '西安': '陕西', '昆明': '云南', '贵阳': '贵州', '南宁': '广西', '海口': '海南', '三亚': '海南',
  '南昌': '江西', '太原': '山西', '石家庄': '河北', '哈尔滨': '黑龙江', '长春': '吉林',
  '沈阳': '辽宁', '大连': '辽宁', '呼和浩特': '内蒙古', '银川': '宁夏', '西宁': '青海',
  '兰州': '甘肃', '乌鲁木齐': '新疆', '拉萨': '西藏'
});

function provinceOf(city) {
  const key = String(city || '').trim();
  if (!key) return null;
  return CITY_PROVINCE[key] || key;
}

const EMAIL_DOMAIN_ALLOWLIST = Object.freeze([
  // 中国大陆主流
  'qq.com', 'foxmail.com', '163.com', '126.com', 'yeah.net', 'sina.com', 'sina.cn',
  'sohu.com', '139.com', '189.cn', '21cn.com', 'aliyun.com',
  // 国际主流
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'icloud.com', 'me.com', 'yahoo.com', 'proton.me', 'protonmail.com', 'zoho.com'
]);

const CONSENT_TYPES = Object.freeze([
  'terms',
  'privacy',
  'ai_dialogue',
  'photo_processing',
  'marketing'
]);

const LIMITS = Object.freeze({
  ONBOARDING_MAX_TURNS: 15,
  ONBOARDING_FAST_TURNS: 5,
  ONBOARDING_FIELD_COUNT: 12,
  /** 入池必答项数 = ENTRY_FIELDS.length；计数仅用于展示，准入规则要求 5 项全部有答案。 */
  ONBOARDING_MIN_ANSWERED: 5,
  HARD_GATE_MIN_CONFIDENCE: 0.8,
  ONBOARDING_CRITERIA_MIN: 3,
  ONBOARDING_CRITERIA_MAX: 5,
  /** 产品决策 2026-12-07：每次双分身对话至少 9 轮（默认也跑满 9 轮，最多 12）。 */
  DIALOGUE_MIN_ROUNDS: 9,
  DIALOGUE_MAX_ROUNDS: 9,
  DIALOGUE_ROUNDS_CAP: 12,
  DIALOGUE_CRITERIA_MIN: 3,
  DIALOGUE_CRITERIA_MAX: 5,
  MESSAGE_MAX_CHARS: 2000,
  DB_MESSAGE_MAX_CHARS: 4000,
  TEXT_FIELD_MAX_CHARS: 2000,
  DISPLAY_NAME_MAX_CHARS: 40,
  CITY_MAX_CHARS: 40,
  OCCUPATION_MAX_CHARS: 60,
  HEIGHT_MIN_CM: 100,
  HEIGHT_MAX_CM: 250,
  TAGS_MAX: 12,
  TAG_MAX_CHARS: 20,
  PHOTO_MAX: 6,
  PHOTO_MAX_BYTES: 10485760,
  DATE_PROPOSALS_MIN: 3,
  DATE_PROPOSALS_MAX: 5,
  DATE_DURATION_MIN_MINUTES: 30,
  DATE_DURATION_MAX_MINUTES: 240,
  DATE_LEAD_TIME_MIN_HOURS: 2,
  DECISION_TTL_HOURS: 72,
  MATCH_WEEKLY_QUOTA: 9,
  CHECKIN_WINDOW_HOURS: 24,
  REPORT_DETAIL_MAX_CHARS: 2000,
  IDEMPOTENCY_TTL_HOURS: 24,
  REQUEST_BODY_MAX_BYTES: 65536,
  NOTIFICATION_PAGE_SIZE: 20,
  LIST_PAGE_SIZE: 20,
  LIST_PAGE_SIZE_MAX: 50
});

/**
 * 产品默认值（演示配置）。
 * 写入 public.app_config 后可由运营修改；不代表产品已确认。
 * key 与 p2_onboarding/001_onboarding.sql 的 app_config 约定保持一致。
 */
const PRODUCT_DEFAULTS = Object.freeze({
  'onboarding.max_turns': Object.freeze({
    value: Object.freeze({ max: LIMITS.ONBOARDING_MAX_TURNS }),
    description: '本人消息条数达到后强制进入 S4；演示值'
  }),
  'onboarding.admission_min_answered': Object.freeze({
    value: Object.freeze({ min: LIMITS.ONBOARDING_MIN_ANSWERED }),
    description: '入池必答项数；ENTRY_FIELDS 共 5 项，全部有答案才可入池'
  }),
  'onboarding.admission_min_confidence': Object.freeze({
    value: Object.freeze({ min: LIMITS.HARD_GATE_MIN_CONFIDENCE }),
    description: 'hard_gate 字段最低置信度；演示值 0.8，未产品确认'
  }),
  'onboarding.min_criteria_answered': Object.freeze({
    value: Object.freeze({ min: LIMITS.ONBOARDING_CRITERIA_MIN, max: LIMITS.ONBOARDING_CRITERIA_MAX }),
    description: '进入确认页前至少覆盖的判据数；3-5 条'
  }),
  'matching.cadence': Object.freeze({
    value: Object.freeze({ kind: 'weekly', dayOfWeek: 1, hour: 9, timezone: 'Asia/Shanghai' }),
    description: '每周匹配一次的调度；MVP 默认每周一 09:00（Asia/Shanghai）'
  }),
  'matching.weekly_quota': Object.freeze({
    value: Object.freeze({ count: LIMITS.MATCH_WEEKLY_QUOTA }),
    description: '每用户每周最多发布的匹配数；产品确认 2026-12-07 定为 9（同一时间仍只允许 1 个进行中的匹配）'
  }),
  'matching.male_requires_review': Object.freeze({
    value: Object.freeze({ enabled: true }),
    description: '男性用户资料确认后进入人工审核，审核通过才可入池；演示值'
  }),
  'matching.strict_gender_gate': Object.freeze({
    value: Object.freeze({ enabled: true }),
    description: '双向性别硬门：双方 gender 必须在对方 gender_preference 内，置信度 >= 阈值'
  }),
  'decision.ttl_hours': Object.freeze({
    value: Object.freeze({ hours: LIMITS.DECISION_TTL_HOURS }),
    description: '匹配发布后用户未表态的过期时间；超时按 declined 处理'
  }),
  'date.proposals_min': Object.freeze({
    value: Object.freeze({ min: LIMITS.DATE_PROPOSALS_MIN }),
    description: '一次约会至少提供的可选方案数'
  }),
  'date.proposals_max': Object.freeze({
    value: Object.freeze({ max: LIMITS.DATE_PROPOSALS_MAX }),
    description: '一次约会最多提供的可选方案数'
  }),
  'date.confirm_ttl_hours': Object.freeze({
    value: Object.freeze({ hours: 24 }),
    description: '选择方案后，提案方确认的时限；超时约会过期，可重新提案'
  }),
  'safety.checkin_window_hours': Object.freeze({
    value: Object.freeze({ hours: LIMITS.CHECKIN_WINDOW_HOURS }),
    description: '约会开始前后可安全签到的窗口'
  }),
  'notifications.email_enabled': Object.freeze({
    value: Object.freeze({ enabled: false }),
    description: 'MVP 只做站内通知；邮件/短信不在本轮范围'
  }),
  'privacy.min_candidate_projection': Object.freeze({
    value: Object.freeze({
      fields: Object.freeze(['display_name', 'age_band', 'city']),
      note: '候选卡只读投影；照片另行授权'
    }),
    description: '匹配对象可见的最小字段集合'
  })
});

/**
 * 统一错误码。HTTP 状态映射是契约的一部分，API 层不得自行发明。
 */
const API_ERRORS = Object.freeze({
  AUTH_REQUIRED: Object.freeze({ http: 401, message: '需要登录' }),
  AUTH_INVALID: Object.freeze({ http: 401, message: '登录凭证无效或已过期' }),
  FORBIDDEN: Object.freeze({ http: 403, message: '无权访问' }),
  NOT_FOUND: Object.freeze({ http: 404, message: '资源不存在' }),
  METHOD_NOT_ALLOWED: Object.freeze({ http: 405, message: '方法不允许' }),
  CONFLICT: Object.freeze({ http: 409, message: '资源状态冲突' }),
  IDEMPOTENCY_CONFLICT: Object.freeze({ http: 409, message: '幂等键被用于不同请求' }),
  STATE_INVALID: Object.freeze({ http: 409, message: '当前状态不允许该操作' }),
  MATCH_NOT_ACTIVE: Object.freeze({ http: 409, message: '匹配不在可操作状态' }),
  DECISION_CLOSED: Object.freeze({ http: 409, message: '该匹配已结束或已表态' }),
  ADMISSION_BLOCKED: Object.freeze({ http: 409, message: '当前不满足入池条件' }),
  PROFILE_INCOMPLETE: Object.freeze({ http: 409, message: '资料未完成' }),
  CONSENT_REQUIRED: Object.freeze({ http: 403, message: '缺少必要授权' }),
  BLOCKED_PAIR: Object.freeze({ http: 403, message: '双方存在拉黑关系' }),
  DATE_INVALID: Object.freeze({ http: 422, message: '约会方案不合法' }),
  VALIDATION_ERROR: Object.freeze({ http: 422, message: '请求参数不合法' }),
  PAYLOAD_TOO_LARGE: Object.freeze({ http: 413, message: '请求体过大' }),
  RATE_LIMITED: Object.freeze({ http: 429, message: '请求过于频繁' }),
  UPSTREAM_LLM: Object.freeze({ http: 502, message: '模型服务暂不可用' }),
  UPSTREAM_AUTH: Object.freeze({ http: 502, message: '账号服务暂不可用' }),
  UPSTREAM_DB: Object.freeze({ http: 503, message: '数据服务暂不可用' }),
  NOT_IMPLEMENTED: Object.freeze({ http: 501, message: '该能力尚未实现' }),
  INTERNAL: Object.freeze({ http: 500, message: '服务内部错误' })
});

const ERROR_HTTP_STATUS = Object.freeze(
  Object.keys(API_ERRORS).reduce((acc, code) => {
    acc[code] = API_ERRORS[code].http;
    return acc;
  }, Object.create(null))
);

const API_ERROR_CODES = Object.freeze(Object.keys(API_ERRORS));

/**
 * 本周匹配窗口的周键：**产品时区（Asia/Shanghai，UTC+8）周一** 的 YYYY-MM-DD。
 * 产品决策：每周一 00:00（北京时间）清空匹配池——旧周键自然失效，不需要删除数据。
 * 注意：不能用 UTC 周，否则北京时间周一 00:00~08:00 之间周键仍指向上周。
 * @param {Date} [now]
 * @param {{utcOffsetMinutes?:number}} [opts]
 * @returns {string}
 */
function isoWeekKey(now, opts) {
  const offsetMinutes = opts && Number.isFinite(opts.utcOffsetMinutes)
    ? Number(opts.utcOffsetMinutes)
    : 8 * 60;
  const source = now instanceof Date ? now : new Date();
  const at = new Date(source.getTime() + offsetMinutes * 60 * 1000);
  const day = at.getUTCDay(); // 0=Sun
  const diff = (day + 6) % 7;
  at.setUTCDate(at.getUTCDate() - diff);
  at.setUTCHours(0, 0, 0, 0);
  return at.toISOString().slice(0, 10);
}

/**
 * 派生年龄段。仅用于投影，不落库。
 * 18-24 / 25-29 / ... / 55-59 / 60+；日期非法或未满 18 岁返回 null。
 * @param {string|Date} birthDate
 * @param {Date} [now]
 * @returns {string|null}
 */
function deriveAgeBand(birthDate, now) {
  const born = birthDate instanceof Date ? birthDate : new Date(String(birthDate) + 'T00:00:00Z');
  const at = now instanceof Date ? now : new Date();
  if (Number.isNaN(born.getTime()) || Number.isNaN(at.getTime())) return null;
  let age = at.getUTCFullYear() - born.getUTCFullYear();
  const monthDelta = at.getUTCMonth() - born.getUTCMonth();
  if (monthDelta < 0 || (monthDelta === 0 && at.getUTCDate() < born.getUTCDate())) age -= 1;
  if (age < 18) return null;
  if (age < 25) return '18-24';
  if (age >= 60) return '60+';
  const lower = Math.floor(age / 5) * 5;
  return lower + '-' + (lower + 4);
}

function isFieldKey(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(FIELD_BY_KEY, value);
}

function isOnboardingState(value) {
  return ONBOARDING_STATE_LIST.includes(value);
}

module.exports = Object.freeze({
  ONBOARDING_STATES,
  ONBOARDING_STATE_LIST,
  ONBOARDING_TERMINAL_STATES,
  ONBOARDING_ACTIVE_STATES,
  ONBOARDING_MODES,
  FIELD_TYPES,
  SENSITIVITY,
  FIELD_STATUSES,
  FIELD_SOURCES,
  VISIBILITY,
  GENDERS,
  EDUCATION_LEVELS,
  RELATIONSHIP_STATUSES,
  WANTS_KIDS,
  FIELDS,
  FIELD_KEYS,
  FIELD_BY_KEY,
  ENTRY_FIELDS,
  HARD_GATE_FIELDS,
  IMMUTABLE_AFTER_CONFIRM_FIELDS,
  DERIVED_FIELDS,
  MATCH_STATUSES,
  MATCH_STATUS_LIST,
  MATCH_TERMINAL_STATUSES,
  MATCH_ACTIVE_STATUSES,
  MATCH_RETRY_COOLDOWN_DAYS,
  DECISIONS,
  DECISION_STATES,
  DATE_STATUSES,
  DATE_STATUS_LIST,
  DATE_PROPOSAL_STATUSES,
  FEEDBACK_SAFETY,
  WOULD_MEET_AGAIN,
  REPORT_REASONS,
  REPORT_STATUSES,
  REPORT_ACTIONS,
  REVIEW_ITEM_SOURCES,
  REVIEW_ITEM_STATUSES,
  REVIEW_ITEM_DECISIONS,
  REVIEW_ITEM_SEVERITIES,
  REVIEW_ITEM_DECISION_STATUS,
  BAN_SCOPES,
  BAN_STATUSES,
  CHECKIN_STATUSES,
  USER_ROLES,
  USER_STATUSES,
  REVIEW_STATUSES,
  NOTIFICATION_TYPES,
  CONSENT_TYPES,
  EMAIL_DOMAIN_ALLOWLIST,
  CITY_PROVINCE,
  provinceOf,
  LIMITS,
  PRODUCT_DEFAULTS,
  API_ERRORS,
  ERROR_HTTP_STATUS,
  API_ERROR_CODES,
  isoWeekKey,
  deriveAgeBand,
  isFieldKey,
  isOnboardingState
});
