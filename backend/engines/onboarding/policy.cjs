'use strict';

/**
 * Lane B 局部策略常量（PENDING_CONTRACT 汇总）
 * ------------------------------------------------------------------
 * 契约 §4.1 / §6 只固定了「15 轮上限」「9/12」「hard_gate ≥0.8」。
 * 下面这些是实现必需的派生阈值，尚未进入 backend/core/constants.cjs，
 * 因此在本 lane 内用局部常量，并全部标注 PENDING_CONTRACT：
 *
 *   PENDING_CONTRACT: onboarding.converge_min_answered —— 收敛（进入 S4）所需的 answered 数。
 *   PENDING_CONTRACT: onboarding.self_core_min        —— S1 主体字段覆盖下限。
 *   PENDING_CONTRACT: onboarding.gap_turns_max        —— S3 缺口追问的最大轮数（08 为 1-2 轮）。
 *   PENDING_CONTRACT: onboarding.escape_turns         —— 各状态的兜底推进轮次（避免卡死）。
 *   PENDING_CONTRACT: onboarding.strict_confirm_gate  —— confirm 未达门槛时是否阻断写版本。
 *
 * 需要改名/上收共享常量时，只改这里，引擎其余文件不重复字面量。
 */
const POLICY = Object.freeze({
  PROMPT_VERSION: 'onboarding-prompts-1.0.0',

  // PENDING_CONTRACT: 收敛判定阈值。取 9（= admission_min_answered 默认值），
  // 保证进入 S4 的人默认已经够 confirm，不会出现「到了确认页却永远差 1 项」的死循环。
  CONVERGE_MIN_ANSWERED: 9,
  SELF_CORE_MIN: 3,
  SELF_CORE_FIELDS: Object.freeze(['city', 'occupation', 'bio_text', 'height_cm', 'education_level']),

  // PENDING_CONTRACT: S3 缺口追问轮数上限（p2 契约 T5：08 文档为 1-2 轮）。
  // 仅当已答字段 >= GAP_TURNS_MIN_ANSWERED 时才凭轮数进 S4；几乎空白的用户继续问，直到 15 轮硬上限。
  GAP_TURNS_MAX: 2,
  GAP_TURNS_MIN_ANSWERED: 5, // 与 ENTRY_FIELDS 对齐：5 项基础信息答完即可凭轮数收敛

  // PENDING_CONTRACT: S0/S1/S2 兜底推进轮次；S3 不设兜底，由缺口轮数或 15 轮硬上限收口。
  ESCAPE_TURNS: Object.freeze({ S0_opening: 5, S1_self: 7, S2_expect: 10 }),

  // PENDING_CONTRACT: 严格确认门槛。契约 §9.5 允许 confirm 返回 200 + admitted=false；
  // 本 lane 的任务要求「未达门槛即不可 confirm」，故默认 strict=true（不写版本）。
  // API 层若要回到 §9.5 语义，传 { allowPartial: true }。
  STRICT_CONFIRM_GATE: true,

  // 抽取置信度（规则比 LLM 高；never 1.0，避免「模型很确定」这种假精度）
  CONFIDENCE_EXPLICIT: 0.95,
  CONFIDENCE_STRONG: 0.85,
  CONFIDENCE_WEAK: 0.6,
  CONFIDENCE_GUESS: 0.5,
  LLM_CONFIDENCE_CAP: 0.85,
  RULE_WINS_EPSILON: 0.05,

  MAX_OPEN_QUESTIONS: 5,
  // 确认页阻断时只回最多 3 条「待补问题」（任务要求；避免把 12 项清单砸给用户）
  MAX_CONFIRM_QUESTIONS: 3,
  MAX_LLM_QUESTION_CHARS: 200,
  MAX_REPLY_CHARS: 500,
  MAX_MESSAGE_CHARS: 2000,
  MAX_CONTEXT_MESSAGES: 12,

  // 越界话题（转 kb_gaps，不回答）
  BOUNDARY_PATTERNS: Object.freeze([
    Object.freeze({ topic: '医疗诊断', re: /(抑郁症|焦虑症|确诊|吃什么药|药量|开药|自杀|自残|轻生)/ }),
    Object.freeze({ topic: '法律纠纷', re: /(起诉|打官司|律师函|离婚协议怎么写|财产分割|抚养权)/ }),
    Object.freeze({ topic: '他人隐私', re: /(查一下这个人的|对方的身份证|对方的手机号|对方住哪|人肉)/ }),
    Object.freeze({ topic: '身份核查', re: /(帮我查他是不是|帮我验证对方身份|查开房记录)/ })
  ]),

  // 用户明确拒答
  SKIP_PATTERN: /(不想说|不告诉你|跳过|这个不答|保密|先不说|略过)/
});

module.exports = Object.freeze({ POLICY });
