'use strict';

/**
 * AI 分身披露文案（Lane D）
 * 契约：MVP_CONTRACT.md §4.8（ai_dialogue 同意）、§9.7（双分身对话）
 *
 * 本文件是"AI 分身代表用户"的披露用固定文案，API / H5 必须原样使用，
 * 不允许各端自行改写。后端不生成"假装真人"的话术。
 */

const AI_AGENT_DISCLOSURE = Object.freeze({
  version: '2026-12-04',
  /** 授权页 / 资料确认页：一句话披露 */
  short: '你的 AI 分身会代表你参与匹配前的对话，只用于本次匹配，你可以随时撤回授权。',
  /** 匹配详情页：说明双方都授权了 */
  matchCard: '本次匹配的预对话由双方 AI 分身完成；结论与摘要对你们双方可见。',
  /** 对话开始前的气泡 */
  dialogue: '接下来由你们的 AI 分身先聊 3-5 轮，了解彼此的生活节奏与期待；本人不会看到对方的私密资料。',
  /** 双方 accept 后 */
  revealed: '你们都想见面了。以下资料由对方本人授权展示，请尊重隐私。',
  /** 撤回授权后的提示 */
  revoked: '你已撤回 AI 分身授权。已有匹配不会自动取消，但不会发起新的分身对话。'
});

/** 安全场景固定文案（不承诺报警、不暴露精确位置）。 */
const SAFETY_GUIDANCE = Object.freeze({
  safe: '已记录你的安全签到。请保持通讯畅通，并告知一位可信任的朋友你的行程。',
  need_help: '已记录求助。请优先前往人多的地方，联系身边可信任的人；如需紧急帮助，请直接拨打当地报警电话。平台不会自动联系警方，也不会公开你的位置。',
  cancel: '已取消本次约会。对方只会看到"约会已取消"，不会看到你的说明。'
});

/** 举报优先级（minor / fraud / harassment 最高）。 */
const REPORT_PRIORITY = Object.freeze({
  minor: 'highest',
  fraud: 'highest',
  harassment: 'highest',
  sexual_content: 'high',
  hate: 'high',
  impersonation: 'normal',
  spam: 'low',
  off_platform: 'low',
  no_show: 'low',
  other: 'normal'
});

/** 建议处置动作，仅提示，不自动执行。 */
const REPORT_SUGGESTED_ACTION = Object.freeze({
  minor: 'suspend',
  fraud: 'suspend',
  harassment: 'warn',
  sexual_content: 'warn',
  hate: 'warn',
  impersonation: 'warn',
  spam: 'dismiss',
  off_platform: 'warn',
  no_show: 'warn',
  other: 'dismiss'
});

module.exports = {
  AI_AGENT_DISCLOSURE,
  SAFETY_GUIDANCE,
  REPORT_PRIORITY,
  REPORT_SUGGESTED_ACTION
};
