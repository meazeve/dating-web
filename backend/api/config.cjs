'use strict';

/**
 * 配置读取（Lane D）
 * 契约：MVP_CONTRACT.md §6.1 / §9.13
 * 读取顺序：app_config（仓储） > 环境变量 > 代码默认值（PRODUCT_DEFAULTS）。
 * 前端只拿 /api/config 的公开形状，绝不暴露 app_config 全表或密钥。
 */

const { PRODUCT_DEFAULTS, LIMITS } = require('../core/constants.cjs');

function defaultsMap() {
  const out = Object.create(null);
  for (const [key, entry] of Object.entries(PRODUCT_DEFAULTS)) out[key] = entry.value;
  return out;
}

function createConfigAccessor(opts) {
  const options = opts || {};
  const repos = options.repos || null;
  const env = options.env || process.env;
  const defaults = defaultsMap();

  function fromEnv(key) {
    const envKey = 'APP_CONFIG_' + key.replace(/[.]/g, '_').toUpperCase();
    const raw = env[envKey];
    if (typeof raw !== 'string' || raw === '') return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }

  async function get(key, fallback) {
    if (repos && repos.config && typeof repos.config.get === 'function') {
      try {
        const value = await repos.config.get(key);
        if (value !== null && value !== undefined) return value;
      } catch {
        // 配置表不可用时退回默认值，不让读配置失败拖垮请求
      }
    }
    const fromEnvValue = fromEnv(key);
    if (fromEnvValue !== undefined) return fromEnvValue;
    if (defaults[key] !== undefined) return defaults[key];
    return fallback;
  }

  async function getNumber(key, path, fallback) {
    const value = await get(key, null);
    if (value && typeof value === 'object' && typeof value[path] === 'number') return value[path];
    return fallback;
  }

  async function getBoolean(key, path, fallback) {
    const value = await get(key, null);
    if (value && typeof value === 'object' && typeof value[path] === 'boolean') return value[path];
    return fallback;
  }

  /** GET /api/config 的公开形状（§9.13）。 */
  async function getPublic() {
    if (repos && repos.config && typeof repos.config.getPublic === 'function') {
      try {
        const publicConfig = await repos.config.getPublic();
        if (publicConfig && typeof publicConfig === 'object') return friendlify(publicConfig);
      } catch {
        // fallthrough
      }
    }
    return friendlify({});
  }

  function friendlify(source) {
    const onboarding = source.onboarding || {};
    const matching = source.matching || {};
    const date = source.date || {};
    const safety = source.safety || {};
    const privacy = source.privacy || {};
    /* 注册/邮箱验证模式：只暴露布尔与模式名，不暴露任何密钥。
       auto-confirm = 后端自动确认（模式 B）；email-confirm = 需要点确认邮件（模式 C）。
       模式 A（Dashboard 关闭 Confirm email）同样落到 email-confirm，前端无需分支。 */
    const autoConfirm = Boolean(env) && env.AUTH_AUTO_CONFIRM === '1';
    return {
      onboarding: {
        maxTurns: numberOr(onboarding.maxTurns, LIMITS.ONBOARDING_MAX_TURNS),
        minAnswered: numberOr(onboarding.minAnswered, LIMITS.ONBOARDING_MIN_ANSWERED),
        minConfidence: numberOr(onboarding.minConfidence, LIMITS.HARD_GATE_MIN_CONFIDENCE),
        criteriaMin: numberOr(onboarding.criteriaMin, LIMITS.ONBOARDING_CRITERIA_MIN),
        criteriaMax: numberOr(onboarding.criteriaMax, LIMITS.ONBOARDING_CRITERIA_MAX)
      },
      auth: {
        autoConfirm,
        mode: autoConfirm ? 'auto-confirm' : 'email-confirm'
      },
      matching: {
        cadence: matching.cadence || { kind: 'weekly', dayOfWeek: 1, hour: 9, timezone: 'Asia/Shanghai' },
        weeklyQuota: numberOr(matching.weeklyQuota, LIMITS.MATCH_WEEKLY_QUOTA),
        maleRequiresReview: matching.maleRequiresReview !== false
      },
      date: {
        proposalsMin: numberOr(date.proposalsMin, LIMITS.DATE_PROPOSALS_MIN),
        proposalsMax: numberOr(date.proposalsMax, LIMITS.DATE_PROPOSALS_MAX)
      },
      safety: {
        checkinWindowHours: numberOr(safety.checkinWindowHours, LIMITS.CHECKIN_WINDOW_HOURS)
      },
      privacy: {
        candidateFields: Array.isArray(privacy.candidateFields)
          ? privacy.candidateFields
          : ['display_name', 'age_band', 'city']
      }
    };
  }

  return { get, getNumber, getBoolean, getPublic };
}

function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

module.exports = { createConfigAccessor };
