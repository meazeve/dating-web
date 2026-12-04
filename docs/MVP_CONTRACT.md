# MVP 契约（端到端地基）

版本：1.0（2026-12-04）
状态：**本轮施工唯一依据**。四条后端工作流 + 前端只能按本文件实现；与本文件冲突的实现视为缺陷。
本文件不实现业务代码，只固定：范围、目录归属、枚举、字段与隐私、配置默认值、HTTP API、仓储/引擎接口、测试与证据等级、禁止事项。

---

## 0. 权威顺序

出现冲突时按以下顺序裁决：

1. `supabase/p2_onboarding/字段.schema.json`：12 字段的权威 schema。
2. `supabase/p2_onboarding/001_onboarding.sql`：S0-S5 状态机、表名、准入规则的权威来源。
3. `docs/MVP_CONTRACT.md`（本文件）：本轮 API、枚举、默认值、目录归属。
4. `backend/core/constants.cjs`：上述内容的机器可读镜像。
5. `docs/DECISIONS.md`：有争议项的默认决策与理由。
6. 其他历史文档（`agent协作/08`、`09`、`21` 等）：只作背景，不作为施工依据；已知差异见 §14。

任何 agent 发现本文件与 1/2 冲突，必须先在回报中标注，不得自行改字段或状态机。

---

## 1. 本轮范围与非目标

### 1.1 本轮范围（P0）

- 认证：Supabase Auth 邮箱密码登录已存在；产品 API 接受 Supabase access token，服务端校验。
- 资料收集：S0-S5 对话式收集，12 字段抽取、草稿、确认、准入判定；两种仓储实现（memory / supabase）。
- 匹配：L0 硬门 + 双向打分（复用现有 `backend/matching/score.cjs`）+ 双分身对话（3-5 轮）+ 每周发布 + 双方 decision。
- 约会：3-5 个方案、选择、确认、完成、安全签到。
- 反馈、举报、拉黑、封禁、站内通知、授权记录、账号删除申请。
- 产品 HTTP API：H5 只通过 `http://127.0.0.1:8787` 访问业务数据；Supabase 仅用于 Auth 与照片 Storage。
- 前端：现有 H5 副本接入真实接口，打通“登录 → 资料收集 → 匹配 → 分身对话 → 决定 → 约会 → 反馈”闭环。

### 1.2 明确非目标（本轮不做）

| 项 | 处理 |
|---|---|
| 支付 / 会员 / 收费 | 不做，不建表、不写接口 |
| 短信登录 / 微信登录 / 第三方 OAuth | 不做；只保留现有邮箱密码 |
| 生产部署、域名、HTTPS 证书、监控告警 | 不做；只做本地 `127.0.0.1` |
| 真实内容安全服务商（如数美、阿里云内容安全） | 不做；用本地规则 + 人工审核占位 |
| 真实邮件 / 短信服务商 | 不做；通知只落站内表 |
| 云端 Supabase 迁移 | **云端阻塞**：当前环境无 Supabase 密钥环境变量，禁止猜密钥、禁止连接云端 |
| 向量检索 / pgvector 召回 | 不做；KB 直接作为提示词上下文 |
| 小程序 / App 打包 | 不做；只交付 Web |
| 管理员前端页面 | 不做；只交付 admin API，现有两套 admin 代码保持不动 |
| 真实内容审核自动封禁 | 不做；举报先进人工队列 |

---

## 2. 工作流与文件归属（谁只能改哪些目录）

四条后端工作流 + 一条前端工作流。**只允许修改自己 lane 的目录**；共享目录只读。需要改共享契约时，在回报中提出，不得直接改。

| Lane | 负责 | 只能新增/修改 | 只读（不得改） |
|---|---|---|---|
| A 数据层 | P4 表、RLS、仓储实现、seed | `supabase/p4_mvp/**`、`backend/repositories/**` | `supabase/p1_standalone/**`、`supabase/p2_onboarding/**`、`supabase/p3_profile/**`、`supabase/migrations/**` |
| B 资料收集引擎 | S0-S5、抽取、草稿、确认 | `backend/engines/onboarding/**`、`backend/prompts/onboarding/**` | `backend/repositories/**`、`backend/api/**`、`backend/core/**` |
| C 匹配/对话引擎 | L0/L1/L2、双向打分、双分身对话、decision | `backend/engines/matching/**`、`backend/engines/dialogue/**`、`backend/prompts/dialogue/**` | `backend/matching/**`（现有只复用）、`backend/repositories/**` |
| D 产品 API + 安全 | HTTP 服务、认证、错误码、举报/拉黑/签到/通知/删除 | `backend/api/**`、`backend/auth/**`、`backend/engines/safety/**`、`backend/scripts/**` | `backend/core/**`、各 engine 内部 |
| E 前端 | H5 接真实接口 | `web/**`（`web/README.md` 可改） | `docs/**`、`backend/**`、`supabase/**` |
| 地基（本轮） | 契约、常量、文档、根脚本、前端副本 | `docs/**`、`backend/core/**`、根 `package.json`、`.gitignore`、`README.md`、`web/`（仅初始化） | 其余 |

补充规则：

- 同一文件只能有一个 owner。跨 lane 需要字段时，通过 `backend/core/constants.cjs` 已导出的枚举/常量；不得在业务文件里重新定义。
- `backend/core/constants.cjs` 由地基维护。Lane B/C/D 需要新增枚举时，先在本 lane 内用局部常量并标注 `PENDING_CONTRACT`，在回报中列出；不得改共享文件。
- 现有 `backend/matching/*.cjs`、`backend/llm/*.cjs`、`backend/admin/*` 是已验证/已存在资产，本轮只允许复用，不得重写或删除。
- 前端只能改 `web/`，不得直接改 `supabase` 迁移，也不得把 service_role key 放进任何前端文件。

---

## 3. 术语与数据真源

| 概念 | 真源 | 说明 |
|---|---|---|
| 身份 | `auth.users` | 只由 Supabase Auth 写；产品表用 `user_id uuid` 引用 |
| 当前资料 | `public.p1_profiles` | p1 建表，p3 扩展 12 字段 + tags；P4 追加 `profile_version`、`age_band` 生成列（或视图） |
| 照片 | `public.profile_photos` + Storage | p3 已建；API 只返回签名 URL 或受控公开 URL |
| 资料收集会话 | `onboarding_session` / `onboarding_message` / `onboarding_profile_draft` / `onboarding_profile_version` / `kb_gaps` | p2 已建，本轮不改表结构；只通过仓储读写 |
| 字段登记/配置 | `p2_field_registry` / `app_config` | p2 已建；P4 只做 demo 激活与默认值 upsert |
| 匹配/约会/反馈/安全/通知 | `mvp_*` 新表 | P4 新建；**不得复用**旧 `0001_init.sql` 的 `matches`、`reports`、`blocked_pairs` 等表 |
| KB 判据/话题 | `kb/data/criteria.json`、`kb/data/topics.json` | 只读；32 判据、26 话题 |

### 3.1 P4 物理表（Lane A 必须按此命名）

> 所有新表在 `public`，统一 `mvp_` 前缀，避免与旧 `0001_init.sql` 的 `matches/reports/ban_records/blocked_pairs` 冲突。P4 文件：`supabase/p4_mvp/001_mvp.sql`。

| 表 | 关键列（最小集） | 约束/说明 |
|---|---|---|
| `mvp_app_user` | `user_id uuid pk -> auth.users`, `role text`, `status text`, `review_status text`, `review_reason text`, `created_at`, `updated_at` | role/status/review 取值见常量；`ensureUser` 幂等 |
| `mvp_consent` | `id uuid`, `user_id`, `type`, `version`, `granted bool`, `granted_at`, `revoked_at` | 同一 user+type 只有最新一条有效；保留历史 |
| `mvp_matching_run` | `id`, `scope`, `status`, `requested_by`, `counts jsonb`, `error text`, `started_at`, `finished_at` | status: `running/succeeded/failed` |
| `mvp_match` | `id`, `run_id`, `user_a`, `user_b`, `status`, `score numeric`, `reasons jsonb`, `criteria jsonb`, `created_at`, `published_at`, `decision_due_at`, `closed_at` | 无序对唯一：`unique (least(user_a,user_b), greatest(user_a,user_b))`；user_a < user_b 强制 |
| `mvp_match_decision` | `match_id`, `user_id`, `decision`, `reason`, `decided_at`, `expires_at` | pk(match_id,user_id)；decision 先 `pending` 后 `accept/decline` |
| `mvp_dialogue_session` | `id`, `match_id unique`, `status`, `round_count`, `plan jsonb`, `verdict jsonb`, `started_at`, `ended_at` | status: `pending/running/done/failed` |
| `mvp_dialogue_message` | `id bigserial`, `session_id`, `round int`, `speaker`, `content`, `created_at` | speaker: `a_agent/b_agent/moderator` |
| `mvp_date` | `id`, `match_id unique`, `status`, `selected_proposal_id`, `note`, `completion_note`, `created_at`, `confirmed_at`, `completed_at`, `cancelled_at`, `cancel_reason` | 一个 match 同时最多一个未终态 date；`note` 是提案备注，`completion_note` 是完成备注 |
| `mvp_date_proposal` | `id`, `date_id`, `proposer_id`, `start_at`, `end_at`, `timezone`, `place_name`, `place_area`, `place_note`, `status` | status: `proposed/selected/rejected` |
| `mvp_date_checkin` | `id`, `date_id`, `user_id`, `status`, `note`, `created_at` | status: `safe/need_help/cancel` |
| `mvp_feedback` | `id`, `date_id`, `user_id`, `met bool`, `safety`, `would_meet_again`, `rating`, `note`, `created_at` | unique(date_id,user_id) |
| `mvp_report` | `id`, `reporter_id`, `target_user_id`, `match_id`, `date_id`, `reason`, `detail`, `evidence jsonb`, `status`, `resolution`, `created_at`, `updated_at` | 同一 reporter+target 的 open 举报去重；`evidence` 只存消息 ID 等引用，不存原文 |
| `mvp_block` | `id`, `blocker_id`, `blocked_id`, `reason`, `created_at`, `revoked_at` | unique(blocker_id,blocked_id)；不物理删除 |
| `mvp_ban` | `id`, `user_id`, `scope`, `reason`, `status`, `starts_at`, `ends_at`, `created_at`, `lifted_at` | 一个用户可有历史多条，最多一条 active |
| `mvp_notification` | `id`, `user_id`, `type`, `title`, `body`, `payload jsonb`, `read_at`, `created_at` | 只站内 |
| `mvp_idempotency` | `scope`, `key`, `user_id`, `method`, `path`, `request_hash`, `response_json`, `status`, `created_at`, `expires_at` | pk(scope,key,user_id) |
| `mvp_audit_log` | `id`, `actor_id`, `action`, `target_type`, `target_id`, `meta jsonb`, `created_at` | 举报/封禁/删除/审核必须写 |

### 3.2 迁移顺序（Lane A 执行）

```
supabase/p1_standalone/001_profiles.sql
supabase/p2_onboarding/001_onboarding.sql
supabase/p2_onboarding/002_field_registry_seed.sql
supabase/p3_profile/001_profile_full.sql
supabase/p4_mvp/001_mvp.sql
```

- 不得把以上文件并入 `supabase/migrations/0001_init.sql`，不得修改 `0001_init.sql`。
- P4 还必须给 `p1_profiles` 增加 `profile_version int not null default 1`（供 `PUT /api/profile` 乐观锁）；`age_band` 可用生成列/视图/应用层派生，但不得把 `birth_date` 明文复制到其他表。
- P4 必须包含 demo 激活（见 §6.3）：把 `p2_field_registry.confirmed_at` 从 null 置为时间，并 upsert `app_config` 默认值。否则 p2 准入函数永远返回 `field_set_unconfirmed` / `admission_rule_unconfirmed`。
- 本地 Supabase 栈启动用 `supabase start -x edge-runtime,imgproxy`；当前机器 Docker daemon 可达（ServerVersion 29.7.2），但 Supabase CLI 未安装，本地栈与云端均标注阻塞。

---

## 4. 域枚举（机器可读镜像：`backend/core/constants.cjs`）

### 4.1 onboarding 状态（S0-S5）

| 值 | 含义 | 允许进入 | 可写入消息 |
|---|---|---|---|
| `S0_opening` | 开场、称呼、性别锁定 | 创建会话 | 是 |
| `S1_self` | 我是谁：经历/现状/价值观/生活方式 | S0 | 是 |
| `S2_expect` | 我想见谁：硬门槛 + 软偏好 | S1 | 是 |
| `S3_gaps` | 缺口追问 1-2 轮 | S2 | 是 |
| `S4_confirm` | 展示结构化画像，可改可补 | S3 或达到 15 轮 | **否**；只能 confirm |
| `S5_confirmed_not_eligible` | 已确认但未入池 | confirm | 否 |
| `S5_pool_eligible` | 已确认且入池 | confirm | 否 |
| `abandoned` | 用户放弃/被新会话替代 | 任意非终态 | 否 |

规则：

- 状态只前进，不回退；终态不可复活（p2 触发器）。
- 每个用户同时最多一个活跃会话（S0-S4），数据库部分唯一索引保证。
- 15 轮按“用户消息条数”计；达到上限由引擎强制进入 `S4_confirm`。
- 消息角色：`agent` / `user`；用户消息必须带 `clientMessageId`（UUID）用于幂等。
- 字段状态：`unknown` / `skipped` / `pending` / `answered`；`answered` 必须有 `value`，其余不得有 `value`。

### 4.2 match 生命周期

```
pending_dialogue ──► dialogue_running ──► awaiting_decision ──► mutual_yes ──► completed
                                              │                    │
                                              ├─► declined          └─► cancelled
                                              ├─► expired
                                              └─► cancelled
```

| 值 | 含义 | 可进入条件 |
|---|---|---|
| `pending_dialogue` | 已通过 L0/L1/L2，等待双分身对话 | 匹配运行创建 |
| `dialogue_running` | 双分身对话中 | dialogue engine 开始 |
| `awaiting_decision` | 匹配结果已发布，等待真人表态 | 对话完成且生成推荐理由 |
| `mutual_yes` | 双方 accept | 两个 decision 都 accept |
| `declined` | 任一方 decline | 任一 decision = decline |
| `expired` | 超过 `decision.ttl_hours` 未表态 | 定时任务/读取时惰性过期 |
| `cancelled` | 拉黑、举报处置、安全原因 | safety engine |
| `completed` | 约会完成（或 no_show 结案） | date complete |

规则：

- 同一无序用户对只能有一条非终态 match。
- 不给用户看对方 decision，直到本人已表态或 match 终态；避免相互影响。
- 每周只发布一个新匹配（`matching.weekly_quota`，MVP 默认 1）；历史匹配保留。

### 4.3 decision

| 值 | 含义 |
|---|---|
| `pending` | 尚未表态（数据库初始） |
| `accept` | 愿意见面 |
| `decline` | 不愿意见面 |
| `expired` | 超时未表态，由系统写入 |

API 只接受 `accept` / `decline`；`pending` / `expired` 由系统产生。

### 4.4 date / proposal

| 对象 | 值 |
|---|---|
| date.status | `proposed` / `selected` / `confirmed` / `completed` / `no_show` / `cancelled` / `expired` |
| proposal.status | `proposed` / `selected` / `rejected` |
| checkin.status | `safe` / `need_help` / `cancel` |

规则：

- 只有 `mutual_yes` 的 match 可以提案。
- 一次提案 3-5 个方案；每个方案 30-240 分钟；开始时间至少晚于当前 2 小时；必须有地点名与区域。
- 提案方可提案；对方 `select`；提案方 `confirm`。select 后 24 小时未 confirm → `expired`，可重新提案。
- `complete` 由任一方在约会开始后调用；`occurred=false` 记为 `no_show`。
- `date` 终态后 match 进入 `completed`；双方仍可各自提交 feedback。

### 4.5 feedback

| 字段 | 值 |
|---|---|
| `met` | boolean |
| `safety` | `safe` / `unsafe` |
| `wouldMeetAgain` | `yes` / `maybe` / `no`（`met=false` 时为 null） |
| `rating` | 1-5 整数，可空 |
| `note` | 0-2000 字符，可空 |

每个用户对每个 date 只能提交一次；提交后只读。`safety=unsafe` 会创建内部 `moderation` 通知并进入人工队列，不自动封禁。

### 4.6 report / ban / block

| 对象 | 值 |
|---|---|
| report.reason | `harassment` / `fraud` / `impersonation` / `sexual_content` / `hate` / `minor` / `spam` / `off_platform` / `no_show` / `other` |
| report.status | `open` / `reviewing` / `actioned` / `dismissed` |
| report.action | `warn` / `suspend` / `ban` / `dismiss` |
| ban.scope | `login` / `matching` / `all` |
| ban.status | `active` / `expired` / `lifted` |

规则：

- 举报对象不能是自己；`minor`、`fraud`、`harassment` 优先级最高，进入人工队列。
- 拉黑立即生效：取消双方非终态 match，阻止未来配对；不删除历史记录。
- 封禁只由 admin/ops 执行；`matching` 封禁阻止入池，`login` 封禁阻止登录后的 API 访问。
- 所有举报/封禁/解封/删除写 `mvp_audit_log`。

### 4.7 notification

类型固定为：`match_new`、`decision_needed`、`mutual_yes`、`match_declined`、`date_proposed`、`date_selected`、`date_confirmed`、`date_reminder`、`date_completed`、`feedback_request`、`safety_checkin`、`moderation`、`system`。

只做站内通知；`notifications.email_enabled=false`。`payload` 只放 ID 与路由提示，不放敏感字段（birth_date/gender/聊天原文）。

### 4.8 consent / user

| 对象 | 值 |
|---|---|
| consent.type | `terms` / `privacy` / `ai_dialogue` / `photo_processing` / `marketing` |
| user.role | `user` / `ops` / `admin` |
| user.status | `active` / `suspended` / `deletion_pending` / `deleted` |
| user.reviewStatus | `not_required` / `pending` / `approved` / `rejected` |

规则：

- `terms` + `privacy` 是 confirm 的前置；`ai_dialogue` 是进入 L3 双分身对话的前置。
- 男性用户（gender=male）在 `matching.male_requires_review=true` 时，确认资料后 `reviewStatus=pending`，admin 审核通过前不得入池、不得被匹配。
- 账号删除：先 `deletion_pending`，30 天后物理清理；期间不可匹配、不可登录业务 API（Auth 侧由运营处理）。

---

## 5. 12 字段登记与隐私投影

完整 schema 以 `supabase/p2_onboarding/字段.schema.json` 为准。下表是本轮 API 契约使用的登记表；`defaultVisibility` 是产品默认值，可由 `app_config` 覆盖，但**高敏感字段的 `never` 不允许前端覆盖**。

| # | 字段 | 类型 | 敏感级 | 默认可见性 | 硬门 | 说明 |
|---|---|---|---|---|---|---|
| 1 | `display_name` | string 1-40 | low | match_card | 否 | 称呼 |
| 2 | `gender` | enum female/male/nonbinary/undisclosed | high | never | 是 | 确认后不可改；只用于双向硬门 |
| 3 | `birth_date` | date YYYY-MM-DD | high | never | 否 | 只派生 `age_band` 给对方 |
| 4 | `city` | string 1-40 | medium | match_card | 否 | 常住城市 |
| 5 | `height_cm` | integer 100-250 | medium | after_mutual | 否 | 双方 accept 后可见 |
| 6 | `education_level` | enum | medium | after_mutual | 否 | 同上 |
| 7 | `occupation` | string 1-60 | medium | after_mutual | 否 | 同上 |
| 8 | `relationship_status` | enum array 1-5 | medium | after_mutual | 否 | 同上 |
| 9 | `wants_kids` | enum yes/maybe/no/undecided | medium | after_mutual | 否 | 同上 |
| 10 | `bio_text` | string 0-2000 | medium | after_mutual | 否 | 同上 |
| 11 | `expect_text` | string 0-2000 | medium | after_mutual | 否 | 同上 |
| 12 | `gender_preference` | enum array 1-4 | high | never | 是（demo） | schema 标 draft；demo 作为硬门启用 |

### 5.1 投影规则（服务端强制）

- **候选卡（match_card）最小投影**：`display_name`、`age_band`、`city`、照片（已授权）、匹配理由。`display_name` 是低敏称呼，默认展示；若产品要求更严格，可把它也延后到 `mutual_yes`，但 MVP 默认展示。
- **高敏感字段**：`gender`、`birth_date`、`gender_preference` 永不直接返回给匹配对象；`birth_date` 只能返回派生 `age_band`（`18-24`、`25-29`、…、`60+`）。
- **after_mutual**：只有 match 进入 `mutual_yes` 后，双方才能看到 `height_cm`、`education_level`、`occupation`、`relationship_status`、`wants_kids`、`bio_text`、`expect_text` 与 tags。
- **本人读取**：`GET /api/profile` 返回自己全部 12 字段原值 + 派生 `age_band`；这是唯一的原值出口（另有 admin 审计接口，需 role）。
- **日志/通知/错误**：不得打印或回传 `birth_date`、`gender`、`gender_preference`、聊天原文；错误 details 只放字段名，不放值。
- **前端**：候选卡不得缓存或推测未授权字段；不得把 `birth_date` 转成精确年龄展示。

### 5.2 双向性别硬门（demo 规则）

- A 的 `gender` 必须在 B 的 `gender_preference` 中；B 的 `gender` 必须在 A 的 `gender_preference` 中。
- 两个 hard_gate 字段置信度都必须 ≥ `onboarding.admission_min_confidence`（默认 0.8）；否则不匹配。
- `gender=undisclosed`：不自动入池（无法满足任何偏好），进入人工审核；`nonbinary` 只有在对方偏好显式包含 `nonbinary` 时才匹配。
- `gender_preference` 在 schema 中标 draft：若产品决定降级为 `soft_pref`，只改 `app_config.matching.strict_gender_gate` 与字段登记，不改 API 形状。

---

## 6. 产品默认值（演示配置，写入 `app_config` 可改）

### 6.1 默认值表

| app_config key | 默认值 | 含义 | 是否产品确认 |
|---|---|---|---|
| `onboarding.max_turns` | `{"max":15}` | 本人消息上限，达到进 S4 | 否，08 文档来的演示值 |
| `onboarding.admission_min_answered` | `{"min":9}` | 入池所需 answered 字段数（9/12） | **否，演示值** |
| `onboarding.admission_min_confidence` | `{"min":0.8}` | hard_gate 最低置信度 | **否，演示值** |
| `onboarding.min_criteria_answered` | `{"min":3,"max":5}` | 确认前覆盖判据数 | 否，演示值 |
| `matching.cadence` | `{"kind":"weekly","dayOfWeek":1,"hour":9,"timezone":"Asia/Shanghai"}` | 每周匹配 | 是（方向），具体时刻可改 |
| `matching.weekly_quota` | `{"count":1}` | 每用户每周发布数 | 否，MVP 先 1（Ditto 参考 3） |
| `matching.male_requires_review` | `{"enabled":true}` | 男性需审核入池 | 是（产品方向） |
| `matching.strict_gender_gate` | `{"enabled":true}` | 双向性别硬门 | 是（demo） |
| `decision.ttl_hours` | `{"hours":72}` | 匹配表态时限 | 否，演示值 |
| `date.proposals_min` | `{"min":3}` | 约会方案下限 | 否，演示值 |
| `date.proposals_max` | `{"max":5}` | 约会方案上限 | 否，演示值 |
| `date.confirm_ttl_hours` | `{"hours":24}` | 选择后确认时限 | 否，演示值 |
| `safety.checkin_window_hours` | `{"hours":24}` | 安全签到窗口 | 否，演示值 |
| `notifications.email_enabled` | `{"enabled":false}` | 只站内通知 | 是（本轮范围） |
| `privacy.min_candidate_projection` | `{"fields":["display_name","age_band","city"]}` | 候选卡最小投影 | 是（demo） |
| `dialogue.decision_support_enabled` | `{"enabled":true}` | 决策辅助（`decisionSupport`）开关；关闭时该字段为 `null` | 否，默认开、可随时关 |
| `dialogue.max_inferences` | `{"max":3}` | 决策辅助推断条数上限 | 否，演示值 |
| `dialogue.max_tradeoffs` | `{"max":2}` | 决策辅助权衡条数上限 | 否，演示值 |

所有 key 由 `backend/core/constants.cjs` 的 `PRODUCT_DEFAULTS` 导出。读取顺序：`app_config` 表 > 环境变量 > 代码默认值；**不得让前端读 `app_config` 全表**。

### 6.2 阈值语义（重要）

- `onboarding.admission_min_answered` 与 `onboarding.admission_min_confidence` 是**入池阈值**，不是“进入 S4 的收敛条件”。08 文档里的 9/12 + 0.8 原本是收敛条件；本轮按用户拍板把它们当入池默认值，但仍标注“演示值、未产品确认”。
- 准入判定仍以 p2 的 `private.p2_onboarding_admission` 为准；API 不重写规则，只读结果。
- 未达到阈值时 confirm 仍返回 200，但 `admitted=false` + `admissionReason`（`insufficient_fields` / `low_confidence_gates` 等），前端显示“资料还不够，继续补”而不是报错。

### 6.3 Demo 激活（P4 必须做）

```sql
-- 仅 demo：让 12 字段登记被视为已确认
update public.p2_field_registry set confirmed_at = now() where confirmed_at is null;

-- 仅 demo：写入默认阈值（confirmed_at 置为 now）
insert into public.app_config (key, value, description, confirmed_at)
values (...)
on conflict (key) do update set value = excluded.value, confirmed_at = now();
```

- 必须把“demo 激活”单独放在 `supabase/p4_mvp/002_demo_bootstrap.sql`，不要混在表结构里，便于产品确认后撤销。
- 生产/真实用户环境不得执行 demo bootstrap；产品确认后由运营逐项确认。

---

## 7. 认证与授权

### 7.1 传输

- 所有 `/api/*`（除 `GET /healthz`）要求 `Authorization: Bearer <supabase_access_token>`。
- 服务端校验：`GET {SUPABASE_URL}/auth/v1/user`，带 `apikey: SUPABASE_ANON_KEY` 与 Bearer；返回 `{id,email,app_metadata,user_metadata}` 视为有效。
- 校验结果按 token 哈希缓存 60 秒；401/403 不缓存。`SUPABASE_URL` 或 `SUPABASE_ANON_KEY` 缺失时，只能走 dev auth，否则所有受保护接口 401。

### 7.2 调试头（严格限定）

仅当同时满足以下条件才接受：

1. `ALLOW_DEV_AUTH=1`；
2. `NODE_ENV !== 'production'`；
3. 请求来源是 loopback（`127.0.0.1` / `::1` / `localhost`）；
4. 提供合法 UUID 的 `x-dev-user-id`。

满足时以该 UUID 作为当前用户；可额外接受 `x-dev-role: user|ops|admin` 用于本地 admin 测试，并在日志中打 `WARN dev-auth`。任一条件不满足，忽略调试头；没有 Bearer 则 401。**生产环境绝不接受调试头**；启动时若 `NODE_ENV=production` 且 `ALLOW_DEV_AUTH=1`，直接拒绝启动。

### 7.3 角色与权限

- 角色真源：`mvp_app_user.role`。JWT 的 `app_metadata.role` 只作为首次建行时的提示，不单独授权。
- **admin/ops 初始化**：只能由 DBA/运营执行 SQL 把 `mvp_app_user.role` 置为 `admin/ops`；不提供任何自助提权 API，也不接受前端传入 role。
- `admin`：匹配运行、审核、举报处置、封禁。
- `ops`：审核、举报处置、查看队列；本契约允许 ops 运行匹配（运营需要），admin 亦可。
- `user`：只能操作自己的会话、资料、匹配、约会、反馈、举报、拉黑、签到、通知、授权。
- 任何路径参数中的 `userId` 与当前用户不一致时，非 admin 一律 403；不要用“前端传的 user_id”做归属。

### 7.4 用户初始化

- 首次认证成功后，API 调 `repos.users.ensureUser({userId,email})` 幂等建 `mvp_app_user`；默认 `role=user`、`status=active`、`reviewStatus=not_required`。
- 资料确认时若 gender=male 且 `matching.male_requires_review=true`，置 `reviewStatus=pending`；admin 审核后 `approved/rejected`。
- `status=suspended` 且存在 active `login`/`all` 封禁：所有受保护接口 403 `FORBIDDEN`（`/api/me` 可读但标记 suspended，便于提示）。

### 7.5 CORS

- 允许来源由 `CORS_ORIGINS` 配置，默认 `http://127.0.0.1:8000,http://localhost:8000,http://127.0.0.1:8787`。
- 允许方法：GET/POST/PUT/DELETE/OPTIONS；允许头：`Authorization, Content-Type, X-Request-Id, Idempotency-Key, x-dev-user-id, x-dev-role`。
- 预检 204；不在白名单返回 403，不返回 `*` 与 credentials 组合。

---

## 8. HTTP 通用约定

### 8.1 响应包络

成功：

```json
{
  "ok": true,
  "data": {},
  "error": null,
  "requestId": "6f1c2a9e-8f0b-4a6e-9f2c-2f4f1f0d9a11"
}
```

失败：

```json
{
  "ok": false,
  "data": null,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "字段 birth_date 不是合法日期",
    "details": { "field": "birth_date" }
  },
  "requestId": "6f1c2a9e-8f0b-4a6e-9f2c-2f4f1f0d9a11"
}
```

- `requestId`：优先复用合法 UUID 的 `X-Request-Id`，否则服务端生成；响应头也返回 `X-Request-Id`。
- 所有时间 ISO 8601 UTC（`2026-12-04T10:00:00.000Z`）；约会另带 `timezone`（默认 `Asia/Shanghai`）。
- 金额本轮没有；不定义。
- 分页：`?limit=20&cursor=<opaque>`；响应 `{items, nextCursor}`；`limit` 上限 50。
- 空结果用 200 + `null` 或空数组，不用 404 冒充“没有数据”；只有资源不存在/无权知道是否存在才 404。
- 除 `GET /healthz` 外全部 `Cache-Control: no-store`。
- `Content-Type: application/json; charset=utf-8`；请求体上限 64 KiB；超过 413 `PAYLOAD_TOO_LARGE`。
- 所有写操作先校验 `Content-Type`；非 JSON 返回 422 `VALIDATION_ERROR`（本契约不单列 415 错误码，避免两套）。

### 8.2 幂等

- 支持 `Idempotency-Key` 头（UUID）的写接口：onboarding messages、confirm、decision、proposals、feedback、reports、blocks、checkins、consents、DELETE /api/me。
- 同 key + 同 user + 同 method + 同 path + 同 body hash：重放第一次响应（可加 `replayed:true`）。
- 同 key 但 body 不同：409 `IDEMPOTENCY_CONFLICT`。
- 无 key 时，业务自然幂等（如同一 match 同一 decision 重复提交相同值返回 200）。
- `clientMessageId` 是消息级幂等键，与 `Idempotency-Key` 独立；重复 `clientMessageId` 返回首次结果。

### 8.3 错误码

| code | HTTP | 使用场景 |
|---|---|---|
| `AUTH_REQUIRED` | 401 | 无 Bearer / 无 dev 头 |
| `AUTH_INVALID` | 401 | token 无效、过期、用户不存在 |
| `FORBIDDEN` | 403 | 非本人、非 admin、被封禁、性别/授权限制 |
| `NOT_FOUND` | 404 | 资源不存在或无权知道存在 |
| `METHOD_NOT_ALLOWED` | 405 | 路径存在但方法不支持 |
| `CONFLICT` | 409 | 通用状态冲突 |
| `IDEMPOTENCY_CONFLICT` | 409 | 幂等键复用但 body 不同 |
| `STATE_INVALID` | 409 | 会话/匹配/约会状态不允许 |
| `MATCH_NOT_ACTIVE` | 409 | 匹配不在可操作状态 |
| `DECISION_CLOSED` | 409 | 已表态/已过期 |
| `ADMISSION_BLOCKED` | 409 | 明确要求入池但未满足（confirm 不抛此错，返回 admitted=false） |
| `PROFILE_INCOMPLETE` | 409 | 匹配/提案前资料不完整 |
| `CONSENT_REQUIRED` | 403 | 缺 terms/privacy/ai_dialogue |
| `BLOCKED_PAIR` | 403 | 拉黑关系 |
| `DATE_INVALID` | 422 | 方案数量/时间/时长/地点不合法 |
| `VALIDATION_ERROR` | 422 | 字段、枚举、长度、JSON 形状 |
| `PAYLOAD_TOO_LARGE` | 413 | 请求体 > 64 KiB |
| `RATE_LIMITED` | 429 | 限流 |
| `UPSTREAM_LLM` | 502 | 模型超时/失败/输出不可解析 |
| `UPSTREAM_DB` | 503 | 数据库/PostgREST 失败 |
| `NOT_IMPLEMENTED` | 501 | 明确未实现的能力 |
| `INTERNAL` | 500 | 兜底，不泄露堆栈 |

错误响应不得包含 SQL、堆栈、token、密钥、聊天原文、birth_date/gender 原值。

### 8.4 限流（MVP 最低要求）

| 范围 | 限制 | 超限 |
|---|---|---|
| 每用户 onboarding messages | 20 次/分钟 | 429 `RATE_LIMITED` |
| 每用户写接口 | 60 次/分钟 | 429 |
| 每 IP 认证失败 | 30 次/5 分钟 | 429 |
| 每用户 `/api/matching/run` | 仅 admin/ops，5 次/小时 | 429 |

限流在内存实现即可（单进程 MVP），不引入 Redis。

---

## 9. HTTP API 契约

> 基址：`http://127.0.0.1:8787`。所有路径区分大小写。JSON 字段一律 camelCase；数据库列 snake_case 由仓储转换。
> 下文的 `peer` 是投影对象，不是数据库行；`me` 是本人对象。

### 9.1 通用对象

```json
// PeerProjection（候选卡）
{
  "userId": "b3f2...",
  "displayName": "小林",
  "ageBand": "25-29",
  "city": "上海",
  "photos": [{ "id": "...", "url": "https://...", "isPrimary": true }],
  "revealed": false
}
```

```json
// PeerProjection（mutual_yes 后追加；不出现 gender/birthDate/genderPreference）
{
  "userId": "b3f2...",
  "displayName": "小林",
  "ageBand": "25-29",
  "city": "上海",
  "photos": [],
  "heightCm": 168,
  "educationLevel": "master",
  "occupation": "产品经理",
  "relationshipStatus": ["long_term"],
  "wantsKids": "maybe",
  "bioText": "……",
  "expectText": "……",
  "tags": ["看展", "徒步"],
  "revealed": true
}
```

```json
// FieldState
{ "status": "answered", "value": "上海", "confidence": 0.93, "type": "fact", "source": "agent_extract", "quote": "我平时在上海" }
```

```json
// Profile（本人）
{
  "userId": "a1...",
  "version": 3,
  "onboardingCompleted": true,
  "fields": { "display_name": { "status": "answered", "value": "阿岚" } },
  "derived": { "ageBand": "25-29" },
  "tags": ["看展"],
  "photos": [],
  "admission": { "eligible": true, "reason": "pass", "reviewStatus": "not_required" },
  "updatedAt": "2026-12-04T10:00:00.000Z"
}
```

```json
// MatchSummary
{
  "id": "m1...",
  "status": "awaiting_decision",
  "createdAt": "2026-12-01T09:00:00.000Z",
  "publishedAt": "2026-12-01T09:03:00.000Z",
  "decisionDueAt": "2026-12-04T09:03:00.000Z",
  "peer": { "userId": "...", "displayName": "小林", "ageBand": "25-29", "city": "上海", "photos": [], "revealed": false },
  "myDecision": "pending",
  "peerDecision": null,
  "score": 0.78,
  "reasons": ["作息相近", "都想在两年内结婚", "对周末安排偏好一致"],
  "dialogue": { "status": "done", "rounds": 4, "summary": "双方在生活节奏上高度一致，对生育时间表存在温和分歧。" },
  "date": null
}
```

### 9.2 健康检查

#### GET /healthz

- 认证：无。
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "status": "ok",
    "version": "0.1.0",
    "time": "2026-12-04T10:00:00.000Z",
    "driver": "memory",
    "dependencies": { "db": "unknown", "auth": "unknown", "llm": "not_configured" }
  },
  "error": null,
  "requestId": "..."
}
```

- `status`：`ok` / `degraded`；依赖不可用时为 `degraded`，HTTP 仍 200（供探活）。
- 不返回任何密钥、连接串、用户数据。

### 9.3 当前用户

#### GET /api/me

- 认证：必需。
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "id": "a1...",
    "email": "a@example.com",
    "role": "user",
    "status": "active",
    "reviewStatus": "not_required",
    "onboarding": {
      "state": "S5_pool_eligible",
      "completed": true,
      "eligible": true,
      "admissionReason": "pass"
    },
    "profileVersion": 3,
    "consents": [
      { "type": "terms", "version": "2026-12-01", "granted": true },
      { "type": "privacy", "version": "2026-12-01", "granted": true },
      { "type": "ai_dialogue", "version": "2026-12-01", "granted": true }
    ],
    "createdAt": "2026-12-01T08:00:00.000Z"
  },
  "error": null,
  "requestId": "..."
}
```

- 错误：401。
- `email` 只返回本人；不返回 `app_metadata` 原样。

#### DELETE /api/me

- 认证：必需；`Idempotency-Key` 建议。
- 请求：

```json
{ "confirm": "DELETE", "reason": "不想继续使用" }
```

- 响应 200：

```json
{
  "ok": true,
  "data": {
    "status": "deletion_pending",
    "requestedAt": "2026-12-04T10:00:00.000Z",
    "purgeAfter": "2027-01-03T10:00:00.000Z"
  },
  "error": null,
  "requestId": "..."
}
```

- 规则：`confirm` 必须精确为 `DELETE`，否则 422。设 `status=deletion_pending`、取消非终态 match、写审计；30 天后物理清理。不立即删除 Auth 用户（避免误操作），运营按流程处理。
- 错误：401、409（已删除）、422。

### 9.4 资料

#### GET /api/profile

- 认证：必需。
- 响应 200：`Profile`（见 §9.1），`fields` 只含已登记 12 字段，每个含 `status/value/confidence/type/source`；未答字段也返回 `status`，不返回值。
- 错误：401。

#### PUT /api/profile

- 认证：必需；写本人资料。
- 请求：

```json
{
  "expectedVersion": 3,
  "fields": {
    "display_name": { "status": "answered", "value": "阿岚" },
    "city": { "status": "answered", "value": "上海" },
    "birth_date": { "status": "answered", "value": "1997-05-12" },
    "gender_preference": { "status": "answered", "value": ["male"] }
  },
  "tags": ["看展", "徒步"]
}
```

- 规则：
  - `expectedVersion` 必填；与当前 `profile_version` 不一致返回 409 `CONFLICT` + `details.currentVersion`。
  - `fields` 是**按键合并**：只更新出现的 key；不出现的 key 不变。删除值用 `{ "status": "unknown" }`。
  - 只接受 12 字段；未知 key 422；值按 `字段.schema.json` 校验；`answered` 必须有值，`unknown/skipped` 不得有值。
  - `gender` 在首次 confirm 后不可改（`immutable_after_confirm`）；返回 403 `FORBIDDEN` + `details.field="gender"`。
  - `birth_date` 不能是未来、未满 18 岁；返回 422。
  - 写成功 `profile_version += 1`，更新 `p1_profiles`，写审计；不自动改 onboarding 版本。
- 响应 200：`Profile`。
- 错误：401、403、409、422。

### 9.5 资料收集会话

#### POST /api/onboarding/sessions

- 认证：必需。
- 请求：

```json
{ "forceNew": false, "mode": "standard" }
```

- 规则：
  - 无活跃会话：创建 `S0_opening`，返回新会话。
  - 有活跃会话：返回该会话，`reused=true`。
  - `forceNew=true`：把当前活跃会话置 `abandoned`，创建新会话；用于“重新来过”。
  - `mode=standard|deep` 只影响前端提示与轮次目标；不改变 15 轮硬上限。
  - 创建前要求 `terms`/`privacy` 已授权？不强制在创建时，但在 confirm 前必须；创建时若缺，返回会话并在 `admission` 中提示。
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "session": {
      "id": "s1...",
      "state": "S0_opening",
      "turnCount": 0,
      "maxTurns": 15,
      "mode": "standard",
      "canConfirm": false,
      "progress": { "answered": 0, "minAnswered": 9, "total": 12 },
      "createdAt": "2026-12-04T10:00:00.000Z",
      "updatedAt": "2026-12-04T10:00:00.000Z"
    },
    "messages": [
      { "id": "1", "role": "agent", "content": "怎么称呼你？", "createdAt": "..." }
    ],
    "reused": false
  },
  "error": null,
  "requestId": "..."
}
```

- 错误：401。无活跃会话时总是新建，不返回旧的终态会话；需要历史用 `GET /api/me` 或匹配记录。

#### GET /api/onboarding/sessions/:id

- 认证：必需；只能读自己的会话。
- Query：`?afterMessageId=0&limit=50`（可选）。
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "session": { "id": "s1...", "state": "S1_self", "turnCount": 4, "maxTurns": 15, "canConfirm": false },
    "messages": [{ "id": "7", "role": "user", "content": "我在上海做产品", "createdAt": "..." }],
    "fields": { "city": { "status": "answered", "value": "上海", "confidence": 0.9, "type": "fact", "source": "agent_extract" } },
    "openQuestions": ["你理想中的周末是什么样的？"],
    "progress": { "answered": 5, "minAnswered": 9, "total": 12 },
    "admission": { "eligible": false, "reason": "insufficient_fields" }
  },
  "error": null,
  "requestId": "..."
}
```

- 错误：401、403、404。

#### POST /api/onboarding/sessions/:id/messages

- 认证：必需；`Idempotency-Key` 建议。
- 请求：

```json
{
  "clientMessageId": "c1e0...",
  "content": "我在上海做产品经理，平时喜欢看展和徒步。",
  "intent": "self_intro"
}
```

- 规则：
  - `clientMessageId` 必填 UUID；同一会话重复提交返回首次结果，`replayed=true`。
  - `content` 1-2000 字符（数据库允许 4000，API 收紧到 2000）；超长 422。
  - 只有 S0-S3 接受消息；S4 返回 409 `STATE_INVALID`（必须 confirm）；S5/abandoned 返回 409。
  - 服务端保存用户消息 → 调 onboarding engine 抽取 + 生成追问 → 保存 agent 消息 → 可能推进状态。
  - 达到 15 轮：强制 `S4_confirm`，返回 `session.canConfirm=true`。
  - 抽取结果写 `onboarding_message.extracted_fields` 与 `onboarding_profile_draft`；不得直接写 `p1_profiles`。
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "message": {
      "id": "8",
      "role": "agent",
      "content": "听起来你很看重周末的生活质量。那你理想中的两个人周末通常怎么过？",
      "createdAt": "..."
    },
    "session": { "id": "s1...", "state": "S1_self", "turnCount": 5, "maxTurns": 15, "canConfirm": false },
    "extracted": {
      "city": { "status": "answered", "value": "上海", "confidence": 0.95, "type": "fact" }
    },
    "draftVersion": 3,
    "nextQuestion": { "fieldKey": "bio_text", "question": "你理想中的两个人周末通常怎么过？" },
    "usage": { "model": "glm-4-flash", "latencyMs": 820 }
  },
  "error": null,
  "requestId": "..."
}
```

- 错误：401、403、404、409、413、422、429、502（LLM 失败；用户消息已保存，可重试）。

#### POST /api/onboarding/sessions/:id/confirm

- 认证：必需；`Idempotency-Key` 必填（p2 的 `confirm_idempotency_key`）。
- 请求：

```json
{
  "confirmIdempotencyKey": "9f0e...",
  "draftVersion": 7,
  "fields": {
    "display_name": { "status": "answered", "value": "阿岚", "confidence": 1, "type": "fact", "source": "user_edit" },
    "gender": { "status": "answered", "value": "female", "confidence": 1, "type": "fact", "source": "user_edit" },
    "gender_preference": { "status": "answered", "value": ["male"], "confidence": 1, "type": "hard_gate", "source": "user_edit" }
  },
  "openQuestions": ["你希望几年内结婚？"],
  "termsVersion": "2026-12-01"
}
```

- 规则：
  - 只有 `S4_confirm` 可确认；其他状态 409。
  - `draftVersion` 必须匹配当前草稿；不匹配 409 `CONFLICT`（`details.expected/actual`）。
  - `fields` 只接受 12 字段；未知字段忽略（与 p2 一致），但 API 会返回 `ignoredFields` 提示。
  - 必须已授予 `terms` 与 `privacy`；否则仍可 confirm，但 `admitted=false`、`admissionReason=term_not_accepted`（200，不报错）。
  - 性别硬门置信度 < 0.8 → `admitted=false`、`admissionReason=low_confidence_gates`。
  - 成功写 `onboarding_profile_version`（append-only）、`kb_gaps`、更新 `p1_profiles`、写审计；不暴露原始 SQL 错误。
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "profileVersionId": "v1...",
    "versionNo": 1,
    "admitted": false,
    "state": "S5_confirmed_not_eligible",
    "admissionReason": "insufficient_fields",
    "answeredFields": 8,
    "replayed": false
  },
  "error": null,
  "requestId": "..."
}
```

- 错误：401、403、404、409、422、503。

### 9.6 首页聚合

#### GET /api/home

- 认证：必需。
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "me": { "id": "...", "displayName": "阿岚", "role": "user" },
    "onboarding": { "state": "S5_pool_eligible", "completed": true, "eligible": true, "reason": "pass" },
    "eligibility": { "canMatch": true, "reason": "pass", "reviewStatus": "not_required" },
    "match": null,
    "dates": { "upcoming": [], "pendingFeedback": [] },
    "notifications": { "unread": 2 },
    "actions": [
      { "type": "view_current_match", "matchId": null },
      { "type": "complete_onboarding", "sessionId": "s1..." }
    ]
  },
  "error": null,
  "requestId": "..."
}
```

- 规则：`match` 只返回 `MatchSummary`（不返回 transcript）；`dates.upcoming` 只返回 `confirmed` 且未开始的约会摘要；`pendingFeedback` 返回已完成但本人未反馈的 date。
- 错误：401。

### 9.7 匹配

#### POST /api/matching/run（admin/ops）

- 认证：必需；role=admin 或 ops。
- 请求：

```json
{ "scope": "all", "userId": null, "limit": 50, "dryRun": false }
```

- 规则：
  - `scope=all`：扫描合格池；`scope=user`：只给指定 `userId` 跑一次（需 admin/ops）。
  - `limit` 1-50；`dryRun=true` 只返回候选数，不写 match/dialogue。
  - 幂等：同一时间窗口只允许一个 running run；并发返回 409 `CONFLICT`。
  - 同步执行（MVP）；超过 60 秒未完成由 server 超时返回 504？本契约不单列 504；返回 503 `UPSTREAM_DB` 或 500，并保留 run 记录。前端不轮询 admin 接口。
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "runId": "r1...",
    "status": "succeeded",
    "counts": {
      "candidates": 12,
      "gatedOut": 30,
      "dialoguesStarted": 5,
      "dialoguesFailed": 0,
      "matchesPublished": 3
    },
    "skipped": [
      { "userId": "...", "reason": "insufficient_fields" },
      { "userId": "...", "reason": "male_review_pending" }
    ],
    "startedAt": "...",
    "finishedAt": "..."
  },
  "error": null,
  "requestId": "..."
}
```

- 错误：401、403、409、422、502、503。

#### GET /api/matches/current

- 认证：必需。
- 响应 200：

```json
{ "ok": true, "data": { "match": null }, "error": null, "requestId": "..." }
```

或 `match` 为 `MatchSummary`。`current` 定义：最近一条非终态 match；若没有，返回最近 7 天内终态 match（用于展示“未能匹配”），并带 `status`。没有则 null。
- 错误：401。

#### GET /api/matches/:id

- 认证：必需；必须是参与者；admin/ops 可读但不返回聊天原文？**admin 可读 transcript 用于处置，必须写审计**。
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "match": { "id": "m1...", "status": "mutual_yes", "score": 0.78, "reasons": [], "decisionDueAt": null },
    "me": { "userId": "a1...", "decision": "accept" },
    "peer": { "userId": "b2...", "displayName": "小林", "ageBand": "25-29", "city": "上海", "photos": [], "revealed": true, "heightCm": 168, "educationLevel": "master", "occupation": "产品经理", "relationshipStatus": ["long_term"], "wantsKids": "maybe", "bioText": "……", "expectText": "……", "tags": [] },
    "dialogue": {
      "status": "done",
      "rounds": 4,
      "summary": "……",
      "messages": [
        { "round": 1, "speaker": "a_agent", "content": "……", "createdAt": "..." },
        { "round": 1, "speaker": "b_agent", "content": "……", "createdAt": "..." }
      ]
    },
    "date": null,
    "feedback": { "mine": null, "peerSubmitted": true },
    "decisionSupport": null
  },
  "error": null,
  "requestId": "..."
}
```

- 规则：`peerDecision` 在本人未表态前为 null；`peerDecision` 在终态可返回。`dialogue.messages` 双方可见；admin 读取写审计。`feedback.peerSubmitted` 只返回布尔，不返回对方内容。
- `decisionSupport`：决策辅助追加字段，形状与约束见 §11.4.1；未生成/已关闭/旧会话时为 `null`。它不改变本接口其它字段的含义。
- 错误：401、403、404。

#### GET /api/matches（补充，H5 记录页）

- 认证：必需。
- Query：`?status=all|active|closed&limit=20&cursor=...`
- 响应 200：`{items:[MatchSummary],nextCursor}`。
- 错误：401、422。

#### POST /api/matches/:id/decision

- 认证：必需；参与者。
- 请求：

```json
{ "decision": "accept", "reason": "想认识" }
```

- 规则：
  - 只有 `awaiting_decision` 可表态。
  - 重复提交相同 decision：200，`replayed=true`。
  - 已提交不同 decision 或 match 已终态：409 `DECISION_CLOSED`。
  - 双方 accept → `mutual_yes`，创建 `mvp_date`（status=proposed，尚未有方案）并通知双方；任一方 decline → `declined`，通知。
  - 不把本人 decision 泄露给对方，直到双方都表态或 match 终态。
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "matchId": "m1...",
    "status": "mutual_yes",
    "myDecision": "accept",
    "peerDecision": "accept",
    "mutual": true,
    "next": "date_proposals",
    "dateId": "d1..."
  },
  "error": null,
  "requestId": "..."
}
```

- 错误：401、403、404、409、422。

#### POST /api/matches/:id/dates/proposals

- 认证：必需；参与者；match=`mutual_yes`；已授予 `ai_dialogue`？约会不需要；需要 `terms/privacy`。
- 请求：

```json
{
  "proposals": [
    {
      "startAt": "2026-12-12T06:00:00.000Z",
      "endAt": "2026-12-12T08:00:00.000Z",
      "timezone": "Asia/Shanghai",
      "placeName": "静安嘉里中心 1F 公共咖啡区",
      "placeArea": "静安区南京西路",
      "placeNote": "靠窗，容易找"
    }
  ],
  "note": "周末下午都可以"
}
```

- 规则：
  - 3-5 个方案；少于/多于 422 `DATE_INVALID`。
  - 每个方案 30-240 分钟；`startAt` 至少晚于当前 2 小时；`endAt > startAt`。
  - 必须有 `placeName` 与 `placeArea`；`placeNote` 可选 0-200。
  - 一个 match 同时只能有一个未终态 date；若已有 date 且 `proposals` 非空（`proposed/selected/confirmed`）→ 409 `STATE_INVALID`。双方 accept 时创建的占位 date（`proposed`、0 个方案）允许本接口填充方案。
  - 任一方可提案；提案后对方 select。
- 响应 200：`Date` 对象（`status=proposed`，`proposals` 数组）。
- 错误：401、403、404、409、422。

```json
{
  "ok": true,
  "data": {
    "date": {
      "id": "d1...",
      "matchId": "m1...",
      "status": "proposed",
      "proposerId": "a1...",
      "proposals": [
        {
          "id": "p1...",
          "startAt": "2026-12-12T06:00:00.000Z",
          "endAt": "2026-12-12T08:00:00.000Z",
          "timezone": "Asia/Shanghai",
          "place": { "name": "静安嘉里中心 1F 公共咖啡区", "area": "静安区南京西路", "note": "靠窗，容易找" },
          "status": "proposed"
        }
      ],
      "selectedProposalId": null,
      "createdAt": "..."
    }
  },
  "error": null,
  "requestId": "..."
}
```

#### GET /api/dates（补充，H5 约会列表）

- 认证：必需。
- Query：`?scope=upcoming|completed|cancelled&limit=20&cursor=...`
- 响应 200：`{items:[Date],nextCursor}`；`Date` 含 `peer` 最小投影与 `matchId`。
- 错误：401。

#### GET /api/dates/:id（补充）

- 认证：必需；参与者。
- 响应 200：`{date, me:{checkin:null}, peer:{...}}`。
- 错误：401、403、404。

#### POST /api/dates/:id/select

- 认证：必需；非提案方参与者；date=`proposed`。
- 请求：`{ "proposalId": "p1..." }`
- 规则：`proposalId` 必须属于该 date；选中后其他方案 `rejected`，date=`selected`；通知提案方在 24 小时内确认。
- 响应 200：`Date`（status=selected，selectedProposalId）。
- 错误：401、403、404、409、422。

#### POST /api/dates/:id/confirm

- 认证：必需；提案方；date=`selected`。
- 请求：`{ "confirm": true }`
- 规则：`confirm=false` 等同取消（date=`cancelled`，match 回到 `mutual_yes` 可重新提案）。成功后 date=`confirmed`，`confirmedAt`，通知双方，创建 `date_reminder`/`safety_checkin` 通知（在窗口内）。
- 响应 200：`Date`（status=confirmed）。
- 错误：401、403、404、409、422。

#### POST /api/dates/:id/complete

- 认证：必需；参与者；date=`confirmed` 且 `startAt <= now`。
- 请求：

```json
{ "occurred": true, "note": "聊得不错" }
```

- 规则：`occurred=false` → `no_show`；`true` → `completed`；写 `completedAt`；match → `completed`；给双方创建 `feedback_request` 通知。`note` 0-500，可空。
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "date": { "id": "d1...", "status": "completed", "completedAt": "..." },
    "feedbackDueAt": "2026-12-19T10:00:00.000Z"
  },
  "error": null,
  "requestId": "..."
}
```

- 错误：401、403、404、409、422。

### 9.8 反馈

#### POST /api/feedback

- 认证：必需；参与者；date=`completed` 或 `no_show`。
- 请求：

```json
{
  "dateId": "d1...",
  "met": true,
  "safety": "safe",
  "wouldMeetAgain": "maybe",
  "rating": 4,
  "note": "本人比照片更健谈"
}
```

- 规则：
  - 每个用户每个 date 只能一次；重复返回 409 `CONFLICT`。
  - `met=false` 时 `wouldMeetAgain` 必须 null；`safety` 必填。
  - `rating` 1-5 或 null；`note` 0-2000。
  - `safety=unsafe`：写反馈 + 创建 `moderation` 通知给 ops + 进人工队列；不自动封禁。
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "feedback": { "id": "f1...", "dateId": "d1...", "met": true, "safety": "safe", "wouldMeetAgain": "maybe", "rating": 4, "createdAt": "..." }
  },
  "error": null,
  "requestId": "..."
}
```

- 错误：401、403、404、409、422。

#### GET /api/feedback（补充，H5 反馈列表）

- 认证：必需。
- Query：`?limit=20&cursor=...`
- 响应 200：`{items:[{feedback,date,matchId,peerDisplayName}],nextCursor}`。
- 错误：401。

### 9.9 安全

#### POST /api/reports

- 认证：必需；`Idempotency-Key` 建议。
- 请求：

```json
{
  "targetUserId": "b2...",
  "matchId": "m1...",
  "dateId": null,
  "reason": "harassment",
  "detail": "对方在对话中反复施压见面",
  "evidence": ["msg-id-1"]
}
```

- 规则：
  - target 不能是自己；`reason` 必须在枚举内；`detail` 0-2000。
  - 同一 reporter+target 存在 `open/reviewing` 举报时，返回已有举报（200，`replayed=true`），不重复建。
  - 写 `mvp_report` + 审计；`minor/fraud/harassment` 创建高优先级 `moderation` 通知。
  - 举报不自动封禁；admin/ops 处置。
- 响应 200：

```json
{ "ok": true, "data": { "report": { "id": "rp1...", "status": "open", "reason": "harassment", "createdAt": "..." } }, "error": null, "requestId": "..." }
```

- 错误：401、403、404、422。

#### POST /api/blocks

- 认证：必需；`Idempotency-Key` 建议。
- 请求：

```json
{ "targetUserId": "b2...", "matchId": "m1...", "reason": "不想再联系" }
```

- 规则：不能拉黑自己；重复拉黑返回已有记录（200）；取消双方非终态 match（`cancelled`）与未终态 date；阻止未来配对；写审计。拉黑不通知对方具体原因，只显示“对方已结束匹配”。
- 响应 200：`{block:{id,targetUserId,createdAt}}`。
- 错误：401、403、404、422。

#### POST /api/safety/checkins

- 认证：必需；参与者；date=`confirmed`，且在 `safety.checkin_window_hours` 窗口内。
- 请求：

```json
{ "dateId": "d1...", "status": "safe", "note": null }
```

- 规则：
  - `safe`：记录，返回安全提示。
  - `need_help`：记录 + 给 ops 创建高优先级通知；返回本地求助提示（不自动报警、不暴露精确位置）。
  - `cancel`：记录 + 将 date 置 `cancelled` + match 回到 `mutual_yes`（可重新提案）+ 通知对方“约会已取消”。
  - 不存储精确经纬度；`note` 0-500。
- 响应 200：`{checkin:{id,status,createdAt}, guidance:"..."}`
- 错误：401、403、404、409、422。

### 9.10 通知

#### GET /api/notifications

- 认证：必需。
- Query：`?unread=true&limit=20&cursor=...`
- 响应 200：

```json
{
  "ok": true,
  "data": {
    "items": [
      { "id": "n1...", "type": "mutual_yes", "title": "你们都想见面", "body": "去商量第一次见面吧", "payload": { "matchId": "m1..." }, "readAt": null, "createdAt": "..." }
    ],
    "nextCursor": null,
    "unreadCount": 2
  },
  "error": null,
  "requestId": "..."
}
```

- 错误：401。

#### POST /api/notifications

- 认证：必需。只用于“标记已读”，不提供用户创建通知。
- 请求：

```json
{ "ids": ["n1..."], "markAll": false }
```

- 规则：`markAll=true` 忽略 `ids`；否则 `ids` 1-100。只操作本人通知。响应 `{updated, unreadCount}`。
- 错误：401、422。

### 9.11 授权

#### POST /api/consents

- 认证：必需；`Idempotency-Key` 建议。
- 请求：

```json
{ "type": "ai_dialogue", "version": "2026-12-01", "granted": true }
```

- 规则：type 必须在枚举内；version 1-40 字符；`granted=false` 时写 `revoked_at`。`terms/privacy` 撤回后禁止匹配与 confirm；`ai_dialogue` 撤回后禁止 L3 对话（已有 match 不自动取消，但不再发起新对话）。
- 响应 200：`{consent:{type,version,granted,updatedAt}}`。
- 错误：401、422。

### 9.12 管理接口（P0 最小，admin/ops）

#### GET /api/admin/reviews

- Query：`?status=pending&limit=20&cursor=...`
- 响应 200：`{items:[{userId,displayName,ageBand,city,gender,reviewStatus,createdAt}],nextCursor}`。admin 可见 gender；ops 同样可见，但必须写审计。
- 错误：401、403。

#### POST /api/admin/reviews/:userId

- 请求：`{ "decision": "approve", "reason": "资料完整" }`；decision=`approve|reject`。
- 规则：只对 `reviewStatus=pending`；approve → `approved` 并入池；reject → `rejected` + 通知；写审计。
- 响应 200：`{userId,reviewStatus,reviewedAt}`。
- 错误：401、403、404、409、422。

#### GET /api/admin/reports

- Query：`?status=open&limit=20&cursor=...`
- 响应 200：`{items:[Report],nextCursor}`。
- 错误：401、403。

#### POST /api/admin/reports/:id/resolve

- 请求：`{ "action": "warn|suspend|ban|dismiss", "reason": "...", "scope": "matching", "endsAt": "..." }`；`scope`/`endsAt` 可选。
- 规则：写 report.status=`actioned|dismissed`；`suspend/ban` 写 `mvp_ban`。默认：`suspend` → `scope=matching`、`endsAt=now+7d`；`ban` → `scope=all`、`endsAt=null`（永久，仅 admin 可用）。可传 `scope/endsAt` 覆盖。写审计；通知双方（脱敏）。
- 响应 200：`{reportId,status,action}`。
- 错误：401、403、404、409、422。

### 9.13 配置（补充）

#### GET /api/config

- 认证：必需；不返回敏感配置。
- 响应 200：`{onboarding:{maxTurns,minAnswered,minConfidence,criteriaMin,criteriaMax},matching:{cadence,weeklyQuota,maleRequiresReview},date:{proposalsMin,proposalsMax},safety:{checkinWindowHours},privacy:{candidateFields}}`。
- 不返回 `password`、密钥、`app_config` 全表、内部阈值之外的东西。
- 错误：无。

---

## 10. 仓储接口（Lane A 实现）

### 10.1 工厂与约定

```js
// backend/repositories/index.cjs
/**
 * @param {{driver:'memory'|'supabase', env:object, logger:object, clock?:object}} opts
 * @returns {RepositorySet}
 */
function createRepositories(opts) {}

module.exports = { createRepositories, RepositoryError };
```

- `backend/repositories/memory/index.cjs`：纯内存 Map，用于测试和 `REPOSITORY_DRIVER=memory`。
- `backend/repositories/supabase/index.cjs`：使用 `@supabase/supabase-js` 或零依赖 `fetch` 调 PostgREST；**只能用 service_role key，且只在服务端**。本轮零依赖优先：Node 内置 `fetch`。
- 所有方法 `async`；成功返回普通对象/数组/null；失败抛 `RepositoryError`（`code` 为 `NOT_FOUND`/`CONFLICT`/`VALIDATION_ERROR`/`UPSTREAM_DB` 等）。
- 仓储不做业务授权（授权在 API/engine）；但必须防跨用户误写：所有写方法显式带 `userId` 并由 SQL/Map 校验归属。
- 时间统一由 `clock.now()` 注入，默认 `() => new Date()`；禁止在仓储里直接 `Date.now()`（便于测试过期）。
- 不得在仓储层发 LLM 请求。

### 10.2 RepositorySet 方法签名（最小集）

```js
{
  users: {
    ensureUser({ userId, email, roleHint }),           // -> User
    getUser(userId),                                    // -> User|null
    setStatus({ userId, status }),                      // -> User
    setReviewStatus({ userId, reviewStatus, reason }),  // -> User
    listPendingReviews({ limit, cursor }),              // -> {items,nextCursor}
    requestDeletion({ userId, reason })                 // -> {status,purgeAfter}
  },
  profiles: {
    getOwn(userId),                                     // -> Profile
    getVersion({ userId, versionNo }),                  // -> ProfileVersion|null
    getLatestVersion(userId),                           // -> ProfileVersion|null
    saveProfile({ userId, expectedVersion, fields, tags, source }), // -> Profile
    getProjection({ viewerId, targetUserId, stage }),   // stage:'match_card'|'after_mutual' -> PeerProjection
    listEligible({ limit, excludeUserIds })             // -> UserProfileSummary[]
  },
  onboarding: {
    startOrResume({ userId, forceNew, mode }),          // -> {session,reused}
    getSession({ userId, sessionId }),                  // -> SessionBundle
    listMessages({ sessionId, afterMessageId, limit }), // -> Message[]
    appendMessage({ sessionId, userId, role, content, clientMessageId, intent, extractedFields }),
    getDraft(userId),                                   // -> {sessionId,versionNo,fields,openQuestions}
    saveDraft({ userId, sessionId, versionNo, fields, openQuestions }),
    confirm({ userId, sessionId, confirmIdempotencyKey, draftVersion, fields, openQuestions, termsVersion }),
    getLatestConfirmedVersion(userId)                   // -> ProfileVersion|null
  },
  matching: {
    createRun({ scope, requestedBy }),                  // -> Run
    updateRun({ runId, status, counts, error }),
    getRun(runId),
    listEligiblePool({ limit }),                        // -> ProfileSummary[]
    findExistingPair({ userId, candidateId }),          // -> Match|null
    createMatch({ runId, userA, userB, score, reasons, criteria }),
    getMatch(matchId),                                  // -> Match|null
    listMatches({ userId, status, limit, cursor }),     // -> {items,nextCursor}
    getCurrentMatch(userId),                            // -> Match|null
    updateMatchStatus({ matchId, status, reason }),     // -> Match
    listExpiredMatches(now),                            // -> Match[]
    setDecision({ matchId, userId, decision, reason, expiresAt }), // -> Decision
    getDecisions(matchId),                              // -> Decision[]
    countWeeklyPublished(userId, weekStart)             // -> number
  },
  dialogue: {
    createSession({ matchId, plan }),                   // -> DialogueSession
    getSession(matchId),
    appendMessage({ sessionId, round, speaker, content }),
    listMessages({ sessionId, limit }),
    finishSession({ matchId, status, rounds, verdict })
  },
  dates: {
    getByMatch(matchId),                                // -> Date|null
    createProposals({ matchId, proposerId, proposals, note }), // -> Date
    selectProposal({ dateId, userId, proposalId }),     // -> Date
    confirmDate({ dateId, userId }),                    // -> Date
    completeDate({ dateId, userId, occurred, note }),   // -> Date
    cancelDate({ dateId, reason }),                     // -> Date
    getDate(dateId),                                    // -> Date|null
    listDates({ userId, scope, limit, cursor }),        // -> {items,nextCursor}
    addCheckin({ dateId, userId, status, note })        // -> Checkin
  },
  feedback: {
    create({ dateId, userId, met, safety, wouldMeetAgain, rating, note }),
    getByDateAndUser({ dateId, userId }),
    listByUser({ userId, limit, cursor })
  },
  safety: {
    createReport({ reporterId, targetUserId, matchId, dateId, reason, detail, evidence }),
    getOpenReport({ reporterId, targetUserId }),
    listReports({ status, limit, cursor }),
    resolveReport({ reportId, action, reason, actorId }),
    createBlock({ blockerId, blockedId, matchId, reason }),
    getBlock({ blockerId, blockedId }),
    isBlocked({ userIdA, userIdB }),
    createBan({ userId, scope, reason, startsAt, endsAt, actorId }),
    getActiveBan(userId),
    listPendingReports({ limit, cursor })
  },
  notifications: {
    create({ userId, type, title, body, payload }),
    list({ userId, unread, limit, cursor }),
    markRead({ userId, ids, markAll }),
    countUnread(userId)
  },
  consents: {
    upsert({ userId, type, version, granted }),
    list(userId),
    has({ userId, type, version })
  },
  config: {
    get(key),                                           // -> value (parsed)
    getMany(keys),
    set({ key, value, description, confirmedAt }),
    getPublic()                                         // -> public config object
  },
  audit: {
    write({ actorId, action, targetType, targetId, meta })
  },
  idempotency: {
    get({ scope, key, userId }),
    put({ scope, key, userId, method, path, requestHash, response, status, expiresAt }),
    purgeExpired(now)
  }
}
```

### 10.3 数据层硬性要求

- `p1_profiles` 的 `profile_version` 用 `int not null default 1`；每次 `saveProfile` 原子 `+1`，用 `expectedVersion` 做乐观锁（`update ... where user_id=$1 and profile_version=$2`，0 行则 CONFLICT）。
- `mvp_match` 的 `user_a < user_b`；无序对唯一索引；创建前查 `findExistingPair` + 唯一冲突兜底。
- `mvp_notification` 的 `payload` 不得含敏感字段；`mvp_idempotency` 过期清理。
- 所有表 `enable row level security`；`revoke all from anon, authenticated`；只给 `service_role` 授权（API 服务端）。RLS 不是本轮业务授权的主要手段，API 代码必须自己判权。
- 照片：API 返回 `profile_photos` 的签名 URL（Storage `createSignedUrl`）或受控公开 URL；不得返回 storage key 给非本人。
- 迁移必须幂等（`if not exists` / `on conflict`）；不得删除/修改 p1-p3 已有表；`demo_bootstrap` 单独文件。

---

## 11. 引擎接口（Lane B/C/D 实现）

### 11.1 通用依赖

```js
// 所有引擎工厂统一形状
createXxx({ repos, llm, config, clock, logger, requestId })
```

- `repos`：§10 的 RepositorySet。
- `llm`：

```js
{
  /**
   * @param {{purpose:string, system:string, messages:Array<{role:'system'|'user'|'assistant',content:string}>,
   *          responseFormat?:'text'|'json', maxTokens?:number, temperature?:number, requestId?:string}} req
   * @returns {Promise<{text:string, json?:object, usage?:object, model:string}>}
   */
  complete(req)
}
```

  - 失败抛 `LlmError`（`code` 为 `UPSTREAM_LLM`）；引擎不得直接 `fetch`。
  - 现有 `backend/llm/client.cjs` 可被 adapter 包装；不要求本轮改它。
- `config`：`{get(key, fallback)}` 读 app_config；无 DB 时读 `PRODUCT_DEFAULTS`。
- `clock`：`{now():Date}`。
- `logger`：`{info,warn,error}`，自动脱敏。
- 所有引擎返回普通对象；不得返回数据库行原样（避免泄露列）。

### 11.2 onboarding engine（Lane B）

```js
// backend/engines/onboarding/index.cjs
function createOnboardingEngine({ repos, llm, config, clock, logger }) {
  return {
    startSession({ userId, forceNew, mode }),                 // -> {session,messages,reused}
    getSession({ userId, sessionId }),                        // -> SessionBundle
    postMessage({ userId, sessionId, clientMessageId, content, intent }), // -> MessageResult
    confirm({ userId, sessionId, confirmIdempotencyKey, draftVersion, fields, openQuestions, termsVersion }) // -> ConfirmResult
  };
}
```

要求：

- 状态推进只能按 §4.1；不得跳级（S0→S2）；不得回退。
- `postMessage`：先校验状态/长度/幂等 → 存用户消息 → 组 prompt（KB 判据/话题可选）→ 调 `llm.complete({responseFormat:'json'})` → 解析 `{reply, extractedFields, nextQuestion, openQuestions, stateHint}` → 存 agent 消息与草稿 → 推进状态。
- LLM 输出不可解析：保存用户消息，返回 502 `UPSTREAM_LLM`，不写脏草稿；同一 `clientMessageId` 重试应复用已保存用户消息但不重复计轮。
- 15 轮上限由引擎强制；不依赖前端。
- 确认只调用 `repos.onboarding.confirm`，不自己算准入；`admitted/reason` 原样返回。
- Prompt 文件放 `backend/prompts/onboarding/**`；不得把 12 字段名单写死在 prompt 之外（用 `constants.FIELDS`）。

### 11.3 matching engine（Lane C）

```js
// backend/engines/matching/index.cjs
function createMatchingEngine({ repos, dialogue, config, clock, logger }) {
  return {
    run({ scope, userId, limit, dryRun, requestId }),  // -> RunResult
    getCurrent({ userId }),                            // -> MatchSummary|null
    getMatch({ userId, matchId, viewerRole }),         // -> MatchDetail
    listMatches({ userId, status, limit, cursor }),     // -> {items,nextCursor}
    decide({ userId, matchId, decision, reason, idempotencyKey }), // -> DecisionResult
    expireStale({ now })                               // -> {expired:number}
  };
}
```

要求：

- L0 硬门：性别双向（§5.2）、年龄 18+、状态 active、未被拉黑、无 active matching 封禁、男性审核通过、资料 `admitted`、无当前非终态 match、每周配额。
- 软条件不硬筛；作为 dialogue criteria。
- 复用 `backend/matching/score.cjs` 的 `scoreMatch({gates,desires})` 计算几何平均；不得改该文件。
- 每对匹配创建 `mvp_match` + `mvp_dialogue_session`，调 `dialogue.runPair({matchId})`；对话失败不发布，match 置 `cancelled` 或留在 `pending_dialogue` 由重试处理（二选一，需在实现中固定并写测试）。
- 发布条件：对话 `done` 且生成 3-5 条理由；置 `awaiting_decision`，写 `decision_due_at = now + ttl`，创建通知。
- `decide`：委托 `repos.matching.setDecision`；双方 accept 时创建 date 占位并通知；并发用唯一约束/事务兜底。
- `expireStale`：把超时 pending decision 置 `expired`，match 置 `expired`；可由 admin run 或读取时惰性触发。

### 11.4 dialogue engine（Lane C）

```js
// backend/engines/dialogue/index.cjs
function createDialogueEngine({ repos, llm, config, clock, logger }) {
  return {
    runPair({ matchId, requestId }),        // -> {status,rounds,verdict,summary}
    getTranscript({ userId, matchId }),     // -> {messages,summary}
    evaluate({ matchId })                   // -> verdict（可复用于重跑）
  };
}
```

要求：

- 3-5 轮（`DIALOGUE_MAX_ROUNDS`）；每轮 A/B 两个 agent 各说一次，moderator 最多一次总结。
- 判据 3-5 条来自 `kb/data/criteria.json`；话题来自 `topics.json`；不得自造判据 ID。
- 输出 verdict 至少含 `{score:0..1, reasons:[string], risks:[string], criteria:[{id,result}]}`；`reasons` 给用户看，必须脱敏、不暴露对方隐私字段。
- 对话失败/超时：返回失败，不伪造 verdict；调用方决定重试。
- 双方 agent 的 system prompt 不包含对方 birth_date/gender/精确身份；只给必要资料投影。

### 11.4.1 决策辅助（追加，不改变主流程）

`decisionSupport` 是 match 详情/对话结论上的**追加字段**，只帮真人判断，不产生任何状态迁移。主流程仍是：分身 3–5 轮互聊 → 双方各自 `accept/decline` → `mutual_yes` 后真人提案 3–5 个时间地点 → 对方 `select` → 提案方 `confirm`。

```js
decisionSupport: {
  version: 1,
  disclaimer: string,        // 固定免责声明：以上为推断，不是事实，不影响是否见面
  source: 'llm' | 'heuristic',
  generatedAt: string,       // ISO8601
  viewerSide: 'a' | 'b',     // 当前视角；A 只看到 subject='b'，B 只看到 subject='a'
  inferences: [{
    id: string,
    subject: 'a' | 'b',      // 推断对象（原始侧）；不返回与 viewerSide 相同的推断
    label: string,           // 短标签，如 '表达方式'
    hypothesis: string,      // 推断结论，措辞必须是假设
    evidence: [{ round: number, speaker: string, quote: string }], // quote 必填
    confidence: 'low' | 'medium' | 'high',
    sensitivity: 'normal' | 'high',
    decisionUse: 'informational' | 'human_review_only',
    notFact: true            // 恒为 true
  }],
  tradeoffs: [{
    id: string,
    type: 'conflict' | 'information_gap' | 'compensating_strength',
    severity: 'low' | 'medium' | 'high',
    summary: string,
    criteriaIds: string[],
    evidence: [],
    notFact: true
  }]
}
```

约束：

- 不改变 `score` / `reasons` / `willingness` / `criteria`：口径与生成逻辑不变，本字段只追加。
- 不改变 accept/decline：表态仍走 `POST /api/matches/:id/decision` 的 `accept|decline`；AI 不代填、不预选、不代发。
- 不做日期锁定：`decisionSupport` 本身不创建/修改 `mvp_date` / `mvp_date_proposal`，不置 `confirmed`（`mutual_yes` 时既有的 date 占位行为不变）；提案与确认只能由真人调用。
- 不覆盖 L0 硬门：`gates` / `admitted` 仍由既有引擎唯一判定。
- 敏感推断（`sensitivity='high'`）必须 `decisionUse='human_review_only'`：只发给不是该推断主体的 viewer（附警示），不发给被推断者、不写 `score` / `reasons`、不作为 accept/decline 依据；管理员 `includeAll` 仅用于审计。
- 每条推断至少一条 `evidence[].quote`（引自有权限的原文）；无证据不得输出。
- 按 viewer 过滤：A 只收到关于 B 的推断，B 只收到关于 A 的推断；不返回关于本人的推断、不返回对方敏感原值；`includeAll` 仅限管理员审计。
- 旧会话、开关关闭或无对话原文：整个字段为 `null`（不是空对象/空数组），前端按“无决策辅助”渲染；LLM 失败或预算不足回退 `heuristic`，不阻断主对话。
- 数量上限：`max_inferences=3`、`max_tradeoffs=2`（见 §6 默认值）。

### 11.5 safety engine（Lane D）

```js
// backend/engines/safety/index.cjs
function createSafetyEngine({ repos, config, clock, logger }) {
  return {
    report({ userId, targetUserId, matchId, dateId, reason, detail, evidence }), // -> Report
    block({ userId, targetUserId, matchId, reason }),                            // -> Block
    checkin({ userId, dateId, status, note }),                                   // -> {checkin,guidance}
    assertCanMatch({ userIdA, userIdB }),                                        // -> void / throws BLOCKED_PAIR/FORBIDDEN
    assertCanInteract({ userId, matchId }),                                      // -> void / throws
    evaluateReport({ reportId }),                                                // -> {priority, suggestedAction}
    listPending({ limit, cursor })
  };
}
```

要求：

- 举报/拉黑/封禁/签到必须写审计。
- `assertCanMatch` 检查拉黑、封禁、deletion_pending、reviewStatus。
- `need_help` 只创建 ops 通知与返回本地求助文案；不自动联系警方、不存精确位置。
- 内容安全无真实服务商：只用关键词/规则 + 人工队列；不得声称已接入内容安全。

---

## 12. 产品 API 服务（Lane D）

### 12.1 文件与启动

- `backend/api/server.cjs`：零依赖 `node:http`；`node backend/api/server.cjs` 启动，默认 `127.0.0.1:8787`（`API_PORT` 可改）。
- 路由：手写表驱动，不引入 Express。路径参数只接受 UUID。
- 依赖注入：`createServer({repos, engines, auth, config, logger, clock})` 便于测试；`server.cjs` 只负责读 env、组装、listen。
- 中间件顺序：requestId → CORS → body 限制/JSON 解析 → auth → rate limit → 路由 → 统一错误处理 → 响应包络。
- 静态文件不由此服务提供；H5 用 `python -m http.server 8000` 或任意静态服务器。

### 12.2 环境变量（只从环境读，不写文件）

| 变量 | 必需 | 说明 |
|---|---|---|
| `SUPABASE_URL` | 云端/本地栈时需要 | 例 `http://127.0.0.1:54321` |
| `SUPABASE_ANON_KEY` | 同上 | 只用于校验 token；可公开级别 |
| `SUPABASE_SERVICE_ROLE_KEY` | supabase driver 必需 | **仅服务端**；绝不进前端/仓库 |
| `REPOSITORY_DRIVER` | 否 | `memory`（默认）或 `supabase` |
| `API_PORT` | 否 | 默认 8787 |
| `API_HOST` | 否 | 默认 127.0.0.1 |
| `CORS_ORIGINS` | 否 | 逗号分隔 |
| `ALLOW_DEV_AUTH` | 否 | 仅本地设为 1 |
| `LLM_*` | 否 | 复用 `backend/llm` 的既有变量 |
| `NODE_ENV` | 否 | `production` 时禁用 dev auth |

缺少 `SUPABASE_URL`/`SUPABASE_ANON_KEY` 且 `ALLOW_DEV_AUTH!=1`：服务可启动，`/healthz` 返回 degraded，受保护接口 401，并在日志说明“云端阻塞”。

### 12.3 启动自检

- `NODE_ENV=production` 且 `ALLOW_DEV_AUTH=1`：拒绝启动。
- `REPOSITORY_DRIVER=supabase` 缺 service role：拒绝启动（避免半可用）。
- 端口占用：打印明确错误并退出码 1。
- 启动日志只打印 host/port/driver，不打印密钥、URL 中的密码。

---

## 13. 前端（Lane E）

### 13.1 目标形态

- `web/` 是现有 H5 原型副本（39 个 SCREEN，7 个真接后端）。保留目录结构、样式和交互；只替换数据层。
- 登录/注册/退出仍用 `supabase-js`（Auth）；业务数据全部走 `DATING_API_BASE`（默认 `http://127.0.0.1:8787`）。
- 照片上传/读取可继续用 supabase-js Storage（沿用 `cloud.js`），但业务元数据走 API 或在 API 返回中带签名 URL。
- 不再直接 `from('p1_profiles')` 读写业务数据；`cloud.js` 保留 Auth/Storage 能力，新增 `api.js` 封装 fetch + Bearer + 统一错误。
- 必须带 `Authorization: Bearer <access_token>`；401 时刷新 session 或回登录页。
- 删除假定时器：`matching` 页 6 秒自动跳 `dialogue`、`date-success` 1.6 秒自动跳 `dates-empty` 必须移除，改真实状态轮询/刷新。
- 屏幕到接口映射见 §13.3；未实现接口的页面保持 mock 或显示“准备中”，不得假装成功。

### 13.2 本地起服务

```bash
cd web
python -m http.server 8000
# 打开 http://127.0.0.1:8000/
```

- 复制 `web/config.local.example.js` 为 `web/config.local.js`，填本地 Supabase anon key 与 `DATING_API_BASE`。
- 不得用 `file://` 打开。
- 本地 Supabase：`supabase start -x edge-runtime,imgproxy` → API `http://127.0.0.1:54321`；产品 API `http://127.0.0.1:8787`。

### 13.3 页面到接口（P0）

| 页面 id | 接口 |
|---|---|
| `login` | Supabase Auth（不变） |
| `home` | `GET /api/home` |
| `onboard` / `onboard-profile` / `profile-edit` / `me` | `GET/PUT /api/profile`；`POST /api/onboarding/sessions` + messages + confirm |
| `matching` / `waiting` / `no-candidate` / `match-error` | `GET /api/matches/current`（轮询 3-5 秒） |
| `dialogue` / `recommendation` / `match-detail` | `GET /api/matches/:id` |
| `female-ready` / `male-waiting` / `waiting` | `POST /api/matches/:id/decision` |
| `date-edit` / `date-success` | `POST /api/matches/:id/dates/proposals` |
| `date-pick` | `POST /api/dates/:id/select` |
| `date-confirmed` / `date-today` | `POST /api/dates/:id/confirm`；`GET /api/dates/:id` |
| `date-attending` | `POST /api/safety/checkins` |
| `dates` / `dates-done` / `dates-cancelled` | `GET /api/dates?scope=...` |
| `feedback` / `feedback-no` / `feedback-saved` / `feedback-list` | `POST /api/feedback`；`GET /api/feedback` |
| `records` / `records-empty` / `declined-detail` | `GET /api/matches`；`GET /api/matches/:id` |
| `policy` | 静态；授权写 `POST /api/consents` |
| `demo` | 保持 mock 或后续接 KB；不阻塞闭环 |

---

## 14. 已知地基冲突与裁决

| # | 冲突 | 裁决 |
|---|---|---|
| 1 | 两套 admin：`backend/admin/*.cjs`（run/server/store）与 `*.mjs`（server/routes/store/tickets）并存 | **都不删**。本轮产品 API 不挂载旧 admin；旧 admin 继续独立运行。新管理能力走 `/api/admin/*`，Lane D 实现。 |
| 2 | 旧 `0001_init.sql` 的 `users/profiles/matches/reports/blocked_pairs` 与新 p1/p2/p3 表名冲突 | `0001_init.sql` 禁止修改/部署；新表一律 `mvp_*`；业务真源是 `auth.users + p1_profiles + onboarding_* + mvp_*`。 |
| 3 | `08` 文档叫 `onboarding_utterance`，p2 SQL 叫 `onboarding_message` | **接受 `onboarding_message`**；记录映射（见 DECISIONS）。API 用 `messages`。 |
| 4 | p2 种子 `p2_field_registry.confirmed_at` 全空、`app_config` 阈值为 null → 永远不入池 | P4 的 `002_demo_bootstrap.sql` 仅在 demo 置 `confirmed_at` 并写默认阈值；生产不执行。 |
| 5 | 男性审核无现成 API | 新增 `/api/admin/reviews*`；未审核男性不入池。 |
| 6 | H5 `cloud.js` 直接读写 `p1_profiles`，与“只走产品 API”冲突 | 前端迁移期可保留 Auth/Storage 直连；业务数据必须改走 API。保留 P1 登录能力，不删除 `cloud.js`。 |
| 7 | Ditto 每周 3 位 vs MVP 每周 1 位 | `matching.weekly_quota` 默认 1，可改；不把 3 写死。 |
| 8 | 12 字段“草案”与“demo 硬门启用”冲突 | `gender_preference` 标 draft 但 demo 启用；产品降级时只改配置，不改 API。 |
| 9 | Node 24.22.1 `node --test <目录>` 不按目录发现（会当模块加载失败） | 根脚本保持规定的 `node --test backend`；仓库提供 `backend/index.js` 测试入口 shim 递归加载测试。备用命令 `node --test "backend/**/*.test.cjs"`。 |
| 10 | `p3_profile` 依赖 `p1_profiles`，但 p1 初始脚本没有 12 字段 | 迁移顺序固定 §3.2；p4 不得假定 p3 已合并进 p1。 |
| 11 | H5 存在 6 秒/1.6 秒假跳转，会让演示“假成功” | 前端必须删除；API 未返回终态时不得跳成功页。 |
| 12 | 旧 `backend/package.json` 是 `type: module`，根 `package.json` 要求 `type: commonjs` | 根 package 只管根目录；`backend` 子树仍按自己的 package.json 作为 ESM；契约文件用 `.cjs` 避免歧义。 |

---

## 15. 测试、证据等级与验收命令

### 15.1 证据等级（所有 agent 回报必须标注）

| 等级 | 含义 | 允许写法 |
|---|---|---|
| **已执行验证** | 命令真实执行并给出通过/失败输出 | “npm test 通过 204/204” |
| **静态检查通过（未执行）** | 只做语法/结构/文本检查，未连数据库/网络 | “node --check 通过；迁移未执行” |
| **未验证** | 没有运行，也没有静态检查 | “未验证” |
| **云端阻塞** | 缺少密钥/环境，明确无法执行 | “云端阻塞：无 SUPABASE_URL/key 环境变量” |

规则：

- 本地通过不得写成云端通过；memory driver 通过不得写成 Supabase 通过。
- 任何“已验证”必须附命令与计数；没有计数就写“部分通过”。
- 失败必须写失败原因与下一步，不得只写“有问题”。

### 15.2 根命令

```bash
npm test                 # node --test backend（经 backend/index.js shim）
npm run test:web         # node --test web/tests（经 web/tests/index.js shim）
npm run api              # node backend/api/server.cjs（Lane D 创建后可用）
npm run e2e              # node backend/scripts/e2e.cjs（Lane D 创建后可用）
```

备用（若 shim 被移除或 Node 版本变化）：

```bash
node --test "backend/**/*.test.cjs"
node --test "web/tests/**/*.test.cjs"
```

### 15.3 分 lane 验收命令

| Lane | 必须执行 | 通过标准 |
|---|---|---|
| A 数据层 | `node --test "backend/repositories/**/*.test.cjs"`；`node --check` 所有 .cjs；本地栈可用时跑 §3.2 迁移与 RLS 用例 | memory 仓储单测全过；supabase 仓储至少静态通过；迁移真实执行需标注证据等级 |
| B 资料收集 | `node --test "backend/engines/onboarding/**/*.test.cjs"`；用 memory repo + fake llm 跑 S0→S5 | 状态不回退、15 轮强制 S4、confirm 幂等、低置信度不入池 |
| C 匹配/对话 | `node --test "backend/engines/matching/**/*.test.cjs" "backend/engines/dialogue/**/*.test.cjs"` | 硬门双向、几何平均、3-5 轮、失败不伪造、decision 并发 |
| D API+安全 | `node --test "backend/api/**/*.test.cjs" "backend/engines/safety/**/*.test.cjs"`；`node backend/scripts/e2e.cjs` | 统一包络、错误码、401/403、幂等、举报/拉黑/签到、e2e 闭环 |
| E 前端 | `node --test web/tests/*.test.cjs`；浏览器手测 | 7 个真接页面不回归；新闭环页面无假跳转；401 回登录 |
| 地基 | `npm test`、`npm run test:web`；`node -e require('./backend/core/constants.cjs')` | 见 STATUS.md |

### 15.4 E2E 场景（Lane D 的 `backend/scripts/e2e.cjs`）

memory driver + fake llm，不连云端：

1. 建 A/B 两个用户，`x-dev-user-id`；
2. 各自 `POST /api/onboarding/sessions`，发 15 轮消息，confirm，A/B 入池（B 若 male 先 admin approve）；
3. `POST /api/matching/run`（admin）；
4. A/B `GET /api/matches/current`，双方 `decision=accept`；
5. A 提案 3 个，B select，A confirm；
6. B checkin safe；A complete；双方 feedback；
7. 断言：无 5xx、状态逐步正确、通知生成、无敏感字段泄露（投影断言不含 birth_date/gender）。

---

## 16. 禁止事项（违反即视为交付失败）

1. 不得修改 `supabase/migrations/0001_init.sql`。
2. 不得删除现有 admin 两套代码（`backend/admin/*.cjs` 与 `*.mjs`）。
3. 不得把任何密钥、token、service_role、连接串写入仓库文件、文档、测试夹具、报告；只从环境变量读。
4. 不得在本轮 `git commit` / `git push`。
5. 不得连接云端 Supabase，不得猜密钥；云端一律标注阻塞。
6. 不得删除任何现有文件、表、数据；迁移只允许 `create ... if not exists` / `add column if not exists` / `on conflict`。
7. 不得把 `birth_date`、`gender`、`gender_preference` 原文返回给匹配对象/前端候选卡/通知/日志。
8. 不得让前端传的 `user_id` 决定归属；一律用 token 身份。
9. 不得在 API 未返回真实状态时让前端假装成功（假定时器、假 toast）。
10. 不得把未执行的事情写成“已验证”；不得把本地通过写成云端通过。

---

## 17. 交付完成定义（Definition of Done）

本轮 MVP 完成需同时满足：

- `npm test` 通过（或备用 glob 命令通过），`npm run test:web` 通过。
- memory driver 下 e2e 闭环通过；supabase driver 至少通过仓储单测与迁移静态检查；云端/本地真实栈情况在 STATUS 标注。
- H5 从登录到反馈的闭环可演示；所有写操作走产品 API；没有 6 秒/1.6 秒假跳转。
- 候选卡投影断言不含 `birth_date`、`gender`、`gender_preference`；日志抽查无敏感值。
- 文档更新：`docs/STATUS.md` 记录每条证据；`docs/DECISIONS.md` 记录新决策；本契约变更需版本号递增。
