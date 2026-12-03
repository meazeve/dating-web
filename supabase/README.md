# dating-web 数据层（Supabase / Postgres 15 + pgvector）

本目录只放数据库层内容，与前端/算法层通过 Supabase 客户端或 Edge Functions 交互。

```
supabase/
├── migrations/
│   └── 0001_init.sql   # 建表 + RLS 初始化迁移（可重复执行）
└── seed.sql            # 仅测试用假数据（假手机号，无真实 PII）
```

## 1. 本地跑起来（Supabase CLI）

前提：本机已安装 Docker Desktop（Supabase 本地栈跑在 Docker 上）与 Supabase CLI。
在本仓库根目录（`gitee/`）执行：

```bash
# 一次性初始化（若尚无 supabase/config.toml，先生成）
supabase init          # 已存在则跳过

# 启动本地整个栈（Postgres / PostgREST / GoTrue / Studio 等）
supabase start

# 应用 migrations/0001_init.sql + seed.sql，并清空本地库重建
supabase db reset

# 只应用迁移（不重置数据）
supabase db push        # 本地开发一般用 db reset 即可
```

`supabase start` 成功后会打印：

- API URL（默认 `http://127.0.0.1:54321`）
- `anon key` / `service_role key`
- Studio URL（默认 `http://127.0.0.1:54323`），可在 Table Editor / SQL Editor 里查看表与策略。

本地库连接串（默认）：
`postgresql://postgres:postgres@127.0.0.1:54322/postgres`

### migration 文件用途

- `migrations/0001_init.sql`：**唯一建表脚本**。10 张业务表（users、profiles、search_preferences、compatibility_prompts、compatibility_answers、compatibility_scores、reports、ban_records、blocked_pairs、rejection_log）、pgvector 扩展、唯一约束/索引、10 张表全部 `enable row level security` 及逐表策略。
- 设计约束：可重复执行（`create ... if not exists` / `DO $$` 守卫 `pg_policies`）；不使用 `deleted_at`，用 `disabled boolean`；举报原因用 `reason_code` 枚举文本；永久封禁用 `ban_records.expires_at = null`；全库 snake_case；不建视图/触发器/存储过程；不含任何会员/付费/余额表。
- `compatibility_scores` 的"用户对无向唯一"用命名唯一索引 `compatibility_scores_pair_uniq`（`least/greatest` 表达式）实现，因为 Postgres 表级 `unique` 约束不接受表达式。
- 重复执行验证：`supabase db reset` 后，在 SQL Editor 再手动执行一次 `0001_init.sql` 全文，第二次应无报错（验收要求）。
- `seed.sql`：仅测试假数据，`supabase db reset` 时自动加载；**不要放真实手机号或任何真实 PII**。

## 2. 验证 RLS（两个测试账号 A、B）

在 Studio → Authentication → Users 里 Add user 两个测试账号（或 SQL Editor 直接插 `auth.users`，但用 UI 最省事），记下各自的 UUID（即 `auth.uid()`）；本数据层的 `users.id` 就是该 UUID 的 text 形式。

用 `seed.sql` 或 SQL Editor 以 `service_role`（绕过 RLS）为两人建 `public.users` / `public.profiles` 行；再用 SQL Editor 的两个不同 JWT 会话分别测试。测试时用 `anon` key + 用户的 access token 作为 `Authorization: Bearer <access_token>` 调 REST，或在 SQL Editor 里 `set local role authenticated; set local request.jwt.claim.sub = '<A 的 uuid>';`。

### 用例 1：A 读不到 B 的 compatibility_answers

1. 以 B 的身份插入一行：
   ```sql
   insert into public.compatibility_answers (creator_id, question_id, answer, importance)
   values ('<B 的 uuid>', 1, '"喜欢宠物"'::jsonb, 2);
   ```
2. 切换到 A 的身份执行：
   ```sql
   select * from public.compatibility_answers where creator_id = '<B 的 uuid>';
   ```
   预期：**0 行**（策略 `compatibility_answers_select_self` 只放行 `creator_id = auth.uid()::text`）。
3. A 查自己的 `select * from public.compatibility_answers;` 应能看到自己那一行（若有）。

### 用例 2：A 被 B 屏蔽后读不到 B 的 profile

1. 确认 A、B 的 profiles 均为 `disabled = false`，此时 A 能查到 B：
   ```sql
   select user_id from public.profiles where user_id = '<B 的 uuid>';
   ```
   预期：1 行。
2. 以 B 的身份插入屏蔽：
   ```sql
   insert into public.blocked_pairs (blocker_id, blocked_id)
   values ('<B 的 uuid>', '<A 的 uuid>');
   ```
3. 再以 A 的身份执行同样的 select，预期：**0 行**。
   `profiles_select_others` 策略里显式排除了双向 `blocked_pairs` 关系（A 屏蔽 B 或 B 屏蔽 A 都不可见）。
4. 反向确认：B 查 A 的 profile 也应 0 行；A 查自己的 profile 始终可见（`profiles_select_self` 放行）。

### 关于 users 的列级控制（重要边界）

提示词要求"其他登录用户只能读 name/username/avatar_url 三个字段，用 view 或 RPC 实现列级控制"，但**本任务边界明确禁止创建视图/存储过程**，所以本迁移只做到行级：登录用户可选择自己的整行，也可 select 其他用户行。
**前端/Edge Functions 必须约束查询只读取 `name / username / avatar_url` 三列**，绝不 `select *`，以免读到 phone / ban_reason。若后续主智能体决定放开视图/RPC 边界，可追加一个只暴露三列的 view 或 security definer 函数，本目录未擅自实现。

## 3. 字段口径对齐打分算法

- `compatibility_prompts.question / answer_type / multiple_choice_options / importance_score / answer_count` ←→ 算法文档第 6 节"问题库"。
- `compatibility_answers.importance ∈ [-1,3]`、`pref_choices`、`explanation` ←→ "某用户对某问题的回答"。
- `compatibility_scores` 含 `desire_a2b / desire_b2a / willing_a2b / willing_b2a / gate_status`（`pass/fail_a/fail_b/both`）←→ 双向打分结果 `S = gate(A→B)·gate(B→A)·√(desire(A→B)·desire(B→A))`。
- `rejection_log` ←→ 算法文档要求的 `rejection_list`（"谁拒绝了谁"，防止重复推送）；表名按提示词定为 `rejection_log`。
