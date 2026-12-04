# 决策记录（MVP 地基）

更新：2026-12-04
范围：本轮端到端 MVP 的地基默认决策。每条都写明“决策 / 理由 / 可逆性 / 受影响方”。
这些决策不替代产品确认；标注“演示值”的项，产品确认后通过 `app_config` 或字段登记调整，不改 API 形状。

---

## D1. 12 字段以 `字段.schema.json` 为准；`gender_preference` 标 draft，但 demo 中作为硬门启用

**决策**

- 12 字段名、类型、枚举、长度、敏感级，以 `gitee/supabase/p2_onboarding/字段.schema.json` 为唯一来源。
- `gender_preference` 在 schema 中保留 `draft` 标记（来源无正式产品出处，是推导字段），但本轮 demo 把它和 `gender` 一起作为**双向硬门**启用。
- 12 字段名单不再增删；需要新增字段时，先改 schema、再改常量、再改契约，版本号递增。

**理由**

- 已有 p2 SQL、`002_field_registry_seed.sql`、前端契约层都按这 12 个字段写，换名单会让数据层/引擎/前端同时返工。
- `gender_preference` 虽是推导字段，但没有它就无法做“双向性别硬门”，而双向硬门是本产品与滑卡产品的核心差异之一；demo 先启用，产品可随时降级为 soft_pref。
- 保留 draft 标记，避免把“未产品确认”伪装成“已确认”。

**可逆性**

- 降级为 `soft_pref`：改 `app_config.matching.strict_gender_gate.enabled=false`，并把 `p2_field_registry.field_type` 改为 `soft_pref`；API 不变。
- 删除字段：需要 schema 迁移 + 常量迁移 + 数据清理，成本高；本轮不做。

**受影响方**：数据层（字段登记）、资料收集（抽取）、匹配（硬门）、前端（确认页/资料页）。

---

## D2. 高敏感字段默认只暴露 `age_band` + `city`，不暴露 `birth_date` / `gender`

**决策**

- 匹配对象默认只能看到：`display_name`、派生 `age_band`（如 `25-29`）、`city`、已授权照片、匹配理由。
- `birth_date`、`gender`、`gender_preference` **永不直接返回**给匹配对象；`birth_date` 只以 `age_band` 形式出现。
- 其他中敏感字段（身高、学历、职业、关系状态、要孩子、bio、expect、tags）在 match 进入 `mutual_yes` 后才可见。
- 本人 `GET /api/profile` 可见全部原值；admin/ops 因处置需要可见 `gender` 时必须写审计。

**理由**

- `birth_date` + `city` 组合可被用于反查身份；精确年龄也没有产品价值，5 岁分段足够表达匹配偏好。
- `gender` 在本产品只用于硬门，不是展示字段；暴露它会让“双向硬门”变成“按性别筛人”的滑卡逻辑。
- `gender_preference` 暴露会暗示对方“你被选中的原因”，也容易被用于推断性取向；默认隐藏。
- 先给最小投影，mutual_yes 后再逐层揭示，符合“先分身对话、后真人决定”的产品节奏，也降低隐私风险。

**可逆性**

- `app_config.privacy.min_candidate_projection` 可调整最小投影（但不能把 `birth_date/gender/gender_preference` 加回去）。
- 若产品决定展示精确年龄，只改投影层，不改存储；需重新做隐私评估。

**受影响方**：数据层（投影查询）、匹配/对话（prompt 不含敏感字段）、API（序列化）、前端（候选卡）。

---

## D3. 准入阈值 9/12 + 0.8 只是演示配置，写入 `app_config` 可改，未产品确认

**决策**

- `onboarding.admission_min_answered = 9`（12 字段中至少 9 个 answered）。
- `onboarding.admission_min_confidence = 0.8`（hard_gate 字段最低置信度）。
- 两个值作为 demo 默认写入 `app_config`，并在 `docs/MVP_CONTRACT.md` 标注“演示值、未产品确认”。
- p2 的准入函数仍是唯一判定者；API 只透传 `admitted/reason`，不自己算。
- 未达阈值时 confirm 返回 200 + `admitted=false`，不抛错；前端显示“还差几项”。

**理由**

- 9/12 + 0.8 来自 `agent协作/08`，原意是“进入 S4 确认页的收敛条件”，不是“入池条件”；本轮用户拍板先按这个值把闭环跑通，但语义发生了变化，必须显式标注。
- 阈值直接决定供给量：太高没人入池，太低匹配质量崩；没有真实数据前不能当产品结论。
- 写入 `app_config` 而不是代码常量，运营/产品可改，不用改代码发版。

**可逆性**

- 改 `app_config` 两个 key 即可；`confirmed_at` 保持非空。回滚为“未确认”则把 `min` 置 null，p2 会返回 `admission_rule_unconfirmed`，所有账号不入池。
- demo 激活（`p2_field_registry.confirmed_at`）单独放 `supabase/p4_mvp/002_demo_bootstrap.sql`，可撤销。

**受影响方**：资料收集（进度提示）、匹配（入池）、运营（配置）、前端（确认页文案）。

---

## D4. 接受 `onboarding_message` 命名，并记录与 08 文档 `onboarding_utterance` 的映射

**决策**

- 数据库表名、API 资源名统一用 `onboarding_message` / `messages`。
- 08 文档的 `onboarding_utterance` 视为同一概念的历史命名；不建第二张表、不做视图别名。
- 文档与代码出现 `utterance` 时，必须标注“历史名，等同 onboarding_message”。

**映射**

| 08 文档（历史） | 本轮实现 | 说明 |
|---|---|---|
| `onboarding_utterance` | `public.onboarding_message` | 表名 |
| `utterance.id` | `onboarding_message.id`（bigserial） | 主键 |
| `utterance.session_id` | `onboarding_message.session_id` | 外键 |
| `utterance.role` | `onboarding_message.role`（agent/user） | 角色 |
| `utterance.content` | `onboarding_message.content` | 1-4000；API 收紧 2000 |
| `utterance.extracted_fields` | `onboarding_message.extracted_fields` | 本轮抽到的字段 |
| `utterance.created_at` | `onboarding_message.created_time` | p2 用 `created_time` |
| 前端 `messages` | `GET/POST .../messages` | API 资源名 |

**理由**

- `utterance` 在 Postgres 中不是保留字，但项目内已有 `onboarding_message` 的 SQL、测试与契约；改名会同时改表、索引、RLS、触发器、前端契约层，收益为零。
- `message` 对前端和 API 更直观；`utterance` 是语音/语言学色彩更重的词，容易让新 agent 误解为“语音消息”。

**可逆性**

- 若产品坚持 `utterance`：需新增表/重命名迁移 + 改 p2 SQL + 改前端 + 改文档；本轮不做。API 可保留 `messages`，存储层改名不影响前端。

**受影响方**：数据层、资料收集、API、前端、文档同步。

---

## 附：本轮其他默认值（不单列为决策，但同属演示配置）

| 项 | 默认 | 理由 | 可逆性 |
|---|---|---|---|
| 每周匹配 | `matching.cadence = weekly`，周一 09:00 Asia/Shanghai | 用户拍板“每周匹配”；Ditto 也是周节奏 | 改 `app_config` |
| 每周配额 | `matching.weekly_quota = 1` | MVP 单匹配闭环，避免同时多线；Ditto 参考 3 | 改 `app_config` |
| 男性审核 | `matching.male_requires_review = true` | 用户拍板“男性需审核入池”；降低冷启动骚扰风险 | 改 `app_config` |
| decision TTL | 72 小时 | 给双方周末决策窗口；超时按 declined | 改 `app_config` |
| 约会方案 | 3-5 个，30-240 分钟，提前 2 小时 | 与 H5 设计稿一致 | 改 `app_config` |
| 对话轮次 | onboarding 15 轮；双分身 3-5 轮 | 08 文档与算法文档 | 常量 + 配置；改常量需契约版本 |
| 站内通知 | 邮件/短信关闭 | 本轮非目标 | 改 `app_config` |
| 高敏感投影 | 候选卡只 `display_name/age_band/city` | 见 D2 | 仅可收紧，不可放宽敏感字段 |

所有默认值集中在 `backend/core/constants.cjs` 的 `PRODUCT_DEFAULTS`，与 `docs/MVP_CONTRACT.md` §6 一一对应。
