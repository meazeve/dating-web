'use strict';

/**
 * 内容审核适配器（Lane D）
 * 契约：MVP_CONTRACT.md §11.5
 *
 * 关键约束：
 * - MVP 没有真实内容安全服务商。默认 mock 只做关键词/规则命中 + 转人工队列，
 *   不得对外声称"已接入内容安全"。
 * - 腾讯云适配器只保留接口形状，不实现网络调用（云端无密钥，本轮不碰云端）。
 * - 审核结果只用于优先级与人工队列，不自动封禁。
 *
 * 新枚举（类别、动作）不在 backend/core/constants.cjs 中：
 * PENDING_CONTRACT: 建议把 MODERATION_CATEGORIES / MODERATION_ACTIONS 提升为共享枚举。
 */

const MODERATION_CATEGORIES = Object.freeze([
  'harassment',
  'fraud',
  'sexual_content',
  'hate',
  'minor',
  'spam',
  'violence',
  'self_harm',
  'other'
]);

const MODERATION_ACTIONS = Object.freeze(['allow', 'review', 'block']);

/** 演示用关键词表：只做最小可运行规则，不代表真实审核能力。 */
const MOCK_RULES = Object.freeze([
  { category: 'minor', pattern: /(未成年|初中生|高中生|小学生|\b1[0-7]\s*岁\b)/i },
  { category: 'fraud', pattern: /(转账|汇款|投资|刷单|返利|借钱|博彩|下注)/i },
  { category: 'harassment', pattern: /(去死|杀了你|弄死|威胁|跟踪|骚扰)/i },
  { category: 'sexual_content', pattern: /(裸照|约炮|色情|援交)/i },
  { category: 'hate', pattern: /(人渣|低等|滚出去|劣等)/i },
  { category: 'spam', pattern: /(加微信|加vx|扫码|私域|推广)/i }
]);

function emptyResult(provider) {
  return { provider, flagged: false, categories: [], score: 0, action: 'allow' };
}

/** mock provider：纯本地规则，无网络。 */
function createMockModerationProvider(opts) {
  const options = opts || {};
  return {
    name: 'mock',
    async checkText(req) {
      const text = req && typeof req.text === 'string' ? req.text : '';
      if (text.trim() === '') return emptyResult('mock');
      const categories = [];
      for (const rule of MOCK_RULES) {
        if (rule.pattern.test(text) && !categories.includes(rule.category)) {
          categories.push(rule.category);
        }
      }
      const flagged = categories.length > 0;
      const context = (req && req.context) || 'generic';
      let action = flagged ? 'review' : 'allow';
      if (flagged && (categories.includes('minor') || categories.includes('sexual_content'))) {
        action = 'block';
      }
      if (!flagged && options.strict) action = 'review';
      return {
        provider: 'mock',
        flagged,
        categories,
        score: flagged ? Math.min(0.5 + categories.length * 0.15, 0.95) : 0,
        action,
        context
      };
    }
  };
}

/**
 * 腾讯云内容安全适配器（接口占位，不实现网络）。
 * 真实接入时需要：SecretId/SecretKey、Region、超时、重试、脱敏日志。
 */
function createTencentModerationProvider(opts) {
  const options = opts || {};
  return {
    name: 'tencent',
    configured: false,
    async checkText() {
      const error = new Error('腾讯云内容安全适配器未实现（本轮不接入云端）');
      error.code = 'NOT_IMPLEMENTED';
      error.details = { provider: 'tencent' };
      throw error;
    },
    // 显式占位：调用方需要显式实现
    async submit() {
      throw Object.assign(new Error('腾讯云内容安全适配器未实现'), { code: 'NOT_IMPLEMENTED' });
    },
    get region() {
      return options.region || null;
    }
  };
}

/**
 * 阿里云内容安全适配器（接口占位，不实现网络）。
 * 真实接入时需要：AccessKeyId/Secret、Region、超时、重试、脱敏日志。
 */
function createAliyunModerationProvider(opts) {
  const options = opts || {};
  return {
    name: 'aliyun',
    configured: false,
    async checkText() {
      const error = new Error('阿里云内容安全适配器未实现（本轮不接入云端）');
      error.code = 'NOT_IMPLEMENTED';
      error.details = { provider: 'aliyun' };
      throw error;
    },
    async submit() {
      throw Object.assign(new Error('阿里云内容安全适配器未实现'), { code: 'NOT_IMPLEMENTED' });
    },
    get region() {
      return options.region || null;
    }
  };
}

/**
 * @param {{provider?:'mock'|'tencent'|'aliyun', strict?:boolean}} [opts]
 */
function createModerationAdapter(opts) {
  const options = opts || {};
  let provider;
  if (options.provider === 'tencent') provider = createTencentModerationProvider(options);
  else if (options.provider === 'aliyun') provider = createAliyunModerationProvider(options);
  else provider = createMockModerationProvider(options);
  return {
    provider: provider.name,
    async checkText(req) {
      try {
        return await provider.checkText(req);
      } catch (error) {
        // 审核不可用时不要放行到"已审核"，标记 review 转人工
        return {
          provider: provider.name,
          flagged: false,
          categories: [],
          score: 0,
          action: 'review',
          degraded: true
        };
      }
    }
  };
}

module.exports = {
  MODERATION_CATEGORIES,
  MODERATION_ACTIONS,
  MOCK_RULES,
  createMockModerationProvider,
  createTencentModerationProvider,
  createAliyunModerationProvider,
  createModerationAdapter
};
