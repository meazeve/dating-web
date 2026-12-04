# 批量测试用户夹具（tools/fixtures）

> 状态：**只产出文件，未连任何库、未建任何账号**。生成器已在本机跑过 `--check-only` 自检并通过（见 §9）。
> 生成方案与数据口径以 `gen_test_users.py` 为准，本文只是它的说明书与边界声明。

---

## 1. 这是什么 / 不是什么

**是什么**：一个确定性脚本，按固定随机种子生成一批**虚构**用户画像、配对关系和 edge case 覆盖，**写到磁盘上的 `.sql` / `.jsonl` / `.json` 文件**，供算法单测、前端演示、隔离测试库导入使用。

**不是**：

| 不是 | 说明 |
|---|---|
| **不是真实用户导入** | 姓名、简介、"期待"全是模板句拼接；`big5` 是随机数；`traits` 没有训练值（见 §4） |
| **不是统计样本** | 权重是"为了让各分支都被覆盖"手调的，不代表任何真实人群分布 |
| **不建账号** | 脚本不调 GoTrue、不调 Admin API、不写 `auth.users` |
| **不连数据库** | 脚本只用 Python 标准库，没有任何网络或 DB 客户端依赖 |
| **不适用于生产** | 与之配套的 `0001_init.sql` 本身是冻结草稿（见 §6） |

一句话：**它生成"给测试吃的数据"，不是"给用户看的数据"。**

---

## 2. 产出文件结构

默认输出根目录 `<out>` = `tools/fixtures/fixtures-under-test/`（可用 `--out` 改）。

| 文件 | 目标库 | 写什么 | 可重复执行 |
|---|---|---|---|
| `main/01_test_users.main.sql` | 主栈（已执行 `migrations/0001_init.sql` 的隔离库） | `public.users` / `profiles` / `search_preferences` / `compatibility_prompts`(id 101–108) / `compatibility_answers` | 是，全部 `on conflict do nothing` |
| `main/02_compatibility_scores.main.sql` | 同上 | `public.compatibility_scores`，约 `2 × count` 对 | 是，冲突目标为 `(least(user_a,user_b), greatest(user_a,user_b))` |
| `main/03_matching_jobs.main.sql` | 表结构来自 `p1_standalone/002_matching_jobs.sql`（**不在** 0001 里），但 `user_a/user_b` 写的是裸 uuid，不是 `auth.users.id` | 至多 3 条 `pending` 任务，供 `backend/matching/run.cjs <uuid>` 消费 | 是，`on conflict (id) do nothing` |
| `standalone/00_reset.standalone.sql` | 独立 P1 栈（`local-p1` / `local-p1b`） | **不是 SQL**：建号操作清单（注释行），列出每个假邮箱与分工 A/B | 手工流程，见 §8 |
| `standalone/01_profiles_<tag>.standalone.sql` | 独立 P1 栈 | 按 `lower(email)` 反查 `auth.users.id` 回填 `public.p1_profiles(intro, expect)` | 是，账号不存在则跳过 |
| `users.jsonl` | 无（给测试代码直接读） | 每行一个用户画像，**已剔除 `email` / `phone_placeholder`** | 覆盖写 |
| `manifest.json` | 无 | 本次生成的规模、seed、traits、tag、统计、文件清单 | 覆盖写 |

`<tag>` 默认取 `sha1("<seed>:<traits>")` 前 6 位；默认参数（`--seed 20261204 --traits strict`）下为 **`8e58bf`**，`--traits demo` 下为 `92f32b`。

> ⚠ `03_matching_jobs.main.sql` 的表在 `p1_standalone/002_matching_jobs.sql` 里定义，`0001_init.sql` **没有**这张表。另外该表对 `auth.users(id)` 有外键，而夹具写的是占位 uuid —— 在没先建出这三个占位账号的库里执行会撞 `23503`。`test_sql_fixture.py` 对此**刻意放宽**了外键（见 §8）。
> ⚠ `main/` 这个名字容易误导：`01`、`02` 写的是 `0001_init.sql` 的表，`03` 写的是 P1 独立栈的表。两份 DDL 不要一起上同一个库（0001 是冻结草稿）。

---

## 3. 快速开始

```powershell
$PY = "C:\Users\pyz86\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
$FX = "D:\Users\pyz86\Desktop\AI产品\dating APP\gitee\tools\fixtures\gen_test_users.py"

# 1) 只自检，不写任何文件（建议每次改完脚本先跑这个）
& $PY $FX --check-only

# 2) 默认：40 人 / seed=20261204 / traits=strict / 输出到 fixtures-under-test/
& $PY $FX

# 3) 指定规模与种子（seed 相同 = 数据相同）
& $PY $FX --count 200 --seed 7

# 4) 前端演示口径
& $PY $FX --traits demo --out D:/tmp/fx
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `--count` | 40 | 至少为 2（需要成对关系），否则退出码 2 |
| `--seed` | 20261204 | 随机种子；同 seed + 同 traits + 同 count = 同一批数据 |
| `--traits` | `strict` | `strict` / `demo`，见 §4 |
| `--tag` | 自动短哈希 | 邮箱与用户名的后缀，可手工指定以区分批次 |
| `--out` | `./fixtures-under-test` | 输出根目录，自动创建 `main/`、`standalone/` |
| `--check-only` | 关 | 只跑自检并打印统计 JSON，不写文件 |
| `--now` | 当前时间 | 固定基准时间（ISO8601），如 `2026-12-04T12:00:00+08:00`；传入后输出逐字节可复现 |

**确定性**：随机数全部来自按 `seed` 派生的 `random.Random`，与机器、系统时间和 Python 哈希种子无关。**时间列**（`users.created_time`、`profiles.created_time`、`birth_date`、文件头 `generated_at`）由基准时间倒推。**所以不传 `--now` 时 SQL 文件逐字节不稳定**（差异仅在时间列），`users.jsonl` 的画像字段稳定。

已执行验证：同一 `--seed --count --traits --now` 连跑两次，6 个产物文件哈希全部一致。

```powershell
# 需要逐字节可复现/做回归比对时，固定基准时间：
& $PY $FX --count 40 --now 2026-12-04T12:00:00+08:00
```

自检覆盖：用户名/手机号唯一、生日换算年龄落在 `{age-1, age}`、无未成年、traits 为 47 维、strict 下 traits 只有 1 种取值、`wants_kids`/BIG5/`importance` 不越界、`gender_ids` 非空数组（schema 要求 `null` 或至少 1 项）、邮箱域名合法、pair 不重复、`score` 恰为双向 desire 的几何平均、`gate_status` 与 `gate_a/gate_b` 互不矛盾、双 gate 通过才有分数。

---

## 4. 两种 traits 口径（关键取舍）

47 维中最后一维是**常量维 `1e-5`**（07 / 10 号文档口径）。

| | `strict`（默认） | `demo` |
|---|---|---|
| 前 46 维 | 全 `0.0` | 前 5 维 = `big5[k]/100`（0~1，4 位小数），6–46 维为 `0.0` |
| 常量维 | `1e-5` | `1e-5` |
| 名实是否相符 | 相符：明确表示"没有训练向量" | **不符**：自称 47 维人格向量，实际只有 5 维有意义且未归一化 |
| 余弦相似度 | 常量维对齐后**恰为 1.0**（不是 0） | 由前 5 维 BIG5 结构决定，另加 ±0.06 抖动 |
| desire | `sigmoid(2·w(n_target))`，**只由对方题量决定**，落在 **(0.5, 0.881)** | 由 BIG5 差异决定 |

**容易踩的坑（已修正，保留记录）**：早期版本的 docstring 与 `reason.detail` 文案写的是"全 0 时余弦为 0，desire 恒为 0.5"。这是错的——第 47 维常量维 `1e-5` 不为 0，所以 cosine 实际恒为 **1.0**，desire 落在 (0.5, 0.881)。当前代码与文案已按本表改正；如果你读到旧生成物里的 reason 文本，以本表为准。

**数学后果（已核对）**：`w(n) = ln(ln(n+1)+1)/ln(ln(251)+1)`，题量 1 时 `w≈0.281` → desire `≈0.637`，题量 250 时 `w=1` → desire `≈0.881`（`sigmoid(2)`）。`score = √(desire_a2b · desire_b2a)`。

**结论**：strict 口径能验证 gate 判定、题量权重 `w(n)`、双向几何平均这条聚合链路，**但分数不反映任何画像相似度**，不能当作真实匹配度，更不能当作成功概率解读。

**为什么默认 strict**：`agent协作/10` 号文档明确要求"不凭空生成 47 维向量"；strict 是唯一不违反这条的口径。demo 口径只为了一种真实需求——前端要在列表里看到**有区分度的分数**，全表都是 1.0 的 cosine 演示不了效果。所以：**后端 / 算法 / 单测用 strict，纯前端演示用 demo，两者产物不要混在同一份报告里解释。**

---

## 5. 数据口径与覆盖

| 维度 | 取值与权重 |
|---|---|
| 性别 | `female 47 / male 48 / nonbinary 3 / undisclosed 2` |
| 年龄 | 82% 取 `N(29, 3.5)` 四舍五入后夹到 [20, 48]，18% 取 [20, 48] 均匀；生日按"现在"回推到今年实岁等于 `age` |
| 身高 | female `N(163,5)`∈[150,182]；male `N(176,6)`∈[163,198]；其他 `N(170,7)`∈[155,195] |
| 城市 | 上海 30 / 北京 22 / 杭州 14 / 深圳 12 / 广州 8 / 成都 7 / 南京 4 / 武汉 3（时区均为 `Asia/Shanghai`） |
| 学历 | `bachelor 45 / master 27 / associate 12 / doctorate 6 / high_school 5 / prefer_not_to_say 5` |
| 恋爱状态 | 主状态 `long_term 55 / marriage 22 / short_term 12 / casual 7 / open 4`；**18% 额外叠加一个不同的次状态**（数组长度 2） |
| 子女意愿 | `1 是 35 / 0 否 33 / -1 还没想好 32` |
| 职业 | 按性别取列表随机（female / male 各 15 项，nonbinary 4 项，undisclosed 4 项） |
| BIG5 | 每维 `N(50,15)`，0~100 取整；**仅 demo 口径下进入 traits** |
| 题量 | `new 1–8 (30%) / mid 40–120 (45%) / veteran 150–250 (25%)` |

检索偏好（`search_preferences` 与 gate 判定共用）：

| 分支 | 覆盖 |
|---|---|
| 性别偏好 | 82% 按本人性别给出（异性向 / 非二元给三项）；18% 为 `null`（不限）；另有 6% 在已有基础上追加一项 |
| 年龄区间 | `age_min = max(18, age-1..7)`，`age_max = min(55, age+2..9)` |
| 身高门槛 | **约 45%** 设置；male/undisclosed 从 `[155,158,160,162,165,168,170]` 取，其他从 `[168,170,172,175,178,180,183]` 取 |
| 同城限制 | `city` 85% 等于本人城市，**15% 为 `null`**（不限同城） |
| 距离上限 | `[10,20,30,50,80,100,null]` 均匀取 |
| 双向开关 | `two_way_gender 90% / two_way_age 85% / two_way_height 60%` |

配对关系：在随机不重复的用户对上按模式表抽取，目标 `min(2×count, 实际可抽对数)`，模式含 `pass`（3 份权重）、`natural`、`fail_a`、`fail_b`、`fail_both`，以及单方向刻意失败 `fail_a_*` / `fail_b_*`（gender / age / height / city）。`gate_status` 四态覆盖：

| `gate_status` | 含义 |
|---|---|
| `pass` | 双向 gate 都通过，给 `score`、`score_low = 0.9×score`、`score_high = 1.1×score` |
| `fail_a` | 仅 A→B 方向失败，`score = null` |
| `fail_b` | 仅 B→A 方向失败，`score = null` |
| `both` | 双向都失败，`score = null` |

另有 `compatibility_answers`：每人只答 101/102/105 三道题（`willing`、共同回答数逻辑的最小样本），`shared_answers` 在配对里固定写 0。

---

## 5.1 manifest.json 里有什么

`summary` 只有计数，**不含任何身份信息**：`users`、`pairs`、按 `gate_status` / `answer_tier` / `gender` / `city` / `education` 的分组计数、`relationship_2states`、`no_gender_pref`、`height_gate_set`、`no_city_pref`、`score_stats{count,min,max,mean}`、`traits_mode`。断言应基于这些计数或 `users.jsonl`，**不要依赖目标库的全局表状态**（隔离栈被反复导入后历史数据会残留，硬编码"全表 N 行"必然失败——`agent协作/17` §5 已记过这个坑）。

---

## 6. 安全边界（必读）

1. **邮箱只用保留域** `example.test`；用户名 / 姓名统一 `p1-` 前缀（`p1-u00001-8e58bf`）便于事后按前缀清理。
2. **手机号只用 199 占位号段**（`199` + 8 位序号）；`users.jsonl` **不含** `email` 与 `phone_placeholder`，只给算法和接口测试用。
3. **`main/*.sql` 只用于隔离测试库**。`0001_init.sql` 自带警告：存在过宽授权（`users_select_others using(true)`、`users_update_self` 允许用户自改封禁字段等），`agent协作/18` 判定为"**风险确认、草稿冻结、不得直接部署**"。在任何已有真实用户的库上执行前，必须先备份。
4. **`local-p1` 栈当前有 1 个真实邮箱账号（所有者本人）**，**未**被本夹具读取或改动。往该栈导入 `standalone/*.sql` 前，先确认目标栈与目标库；导入只做"按邮箱 join"，不会碰其它账号的行。
5. **生成物默认写入 `fixtures-under-test/`**，当前 `.gitignore` **没有**忽略该目录，是否纳入由使用者决定。生成物含假邮箱与假手机号：虽非真实 PII，仍**不建议提交到公开仓库**（仓库同时推到 Gitee 与 GitHub）。要忽略可自行加一行 `tools/fixtures/fixtures-under-test/`。

---

## 7. 独立栈怎么落地账号

**不要直接 `insert into auth.users`。** GoTrue 的 `auth.users` 有一批非空 / 特殊类型列（加密口令、身份提供方、确认状态等），手写 insert 会造出**登录不了的坏账号**，而且后面很难修。正确做法是先让 GoTrue 真实建号，再回填业务表：

```text
A. 管理台：Studio → Authentication → Add user，邮箱照抄 00_reset 清单，勾选自动确认。
B. Admin API（需 service_role 密钥，只走环境变量、不落盘）：
   POST {SUPABASE_URL}/auth/v1/admin/users
   { "email": "<清单里的邮箱>", "password": "...", "email_confirm": true }
```

为什么必须走 Admin API 而不是批量注册：本地 `rate_limit.email_sent = 2`，一小时内只能发 2 封确认邮件，**批量注册会被限流卡死**（`agent协作/17` §5）。只有要专门验证邮件链路时才发 1 封。

`p1_profiles` 的主键是 `auth.users.id`（`p1_standalone/001_profiles.sql`），所以：

- `00_reset.standalone.sql` 列出全部邮箱，偶数号标 `A`（演示 / 被匹配方）、奇数号标 `B`，便于双账号隔离测试；
- `01_profiles_<tag>.standalone.sql` 建一张 `_fx_users` 临时表，`join auth.users u on lower(u.email) = f.email` 回填 `p1_profiles`，**账号不存在的行直接跳过、不报错**；末尾 `select 'MISSING_ACCOUNT: ' || email` 打印漏建的邮箱，**结果应为空**；
- `on conflict (user_id) do nothing`，可重复执行。

**邮箱小写坑**：GoTrue 会对邮箱做小写归一化。生成器已保证邮箱全小写、`example.test` 域，并在 standalone 脚本里额外 `lower()` 一次——**如果手工改了 tag 成大写字母，`join` 就会静默匹配不上**，`MISSING_ACCOUNT` 会把它暴露出来，但请直接别用大写。

---

## 8. 已知限制

| 限制 | 说明 |
|---|---|
| `00_reset.standalone.sql` 不是可执行 SQL | 只有注释行 + 清单，**是人工操作步骤**，`psql -f` 跑它不会有任何效果（这是设计如此，避免误写 `auth.users`） |
| 不建表、不装扩展 | `create extension vector` 与 `0001_init.sql` **不会**被本工具自动执行；`p1_profiles` / `matching_jobs` 也需你先跑对应脚本 |
| `compatibility_prompts` id 101–108 归夹具所有 | 这是夹具自己的题号段（`seed.sql` 用的是 1/2）。**不要假定真实题库用这些 id**，接入真实题库时需重新映射 |
| `matching_jobs` 与实际账号无映射 | `user_a` / `user_b` 是**确定性 uuid5**（命名空间 `JOB_NAMESPACE`，由 tag + username 派生，可复算），但**不等同**于任何环境里 `auth.users` 的真实 id（表上有 `references auth.users(id)`，若目标库没建这些账号，原样执行会 23503）。这些行只用于演练 worker 的 gate / desire 数学；要真跑 `run.cjs`，须先把这两个 uuid 换成目标环境真实账号 |
| `test_sql_fixture.py` 改写了库名与外键 | 它建一次性 schema `fx_verify`、把 `public.` 改写成 `fx_verify.`、并把 `matching_jobs` 的外键改指向空壳表 `fx_verify.auth_users_fx`。所以"通过"证明的是**语句与约束在隔离 schema 里成立**，不等于在 `public` 里原样可跑 |
| traits / desire 是参考值 | 来自公式，不是训练输出。`score_low/high` 只是 ±10% 机械缩放，不是置信区间 |
| 云端未验证 | `agent协作/19` 已实测：云端**拒绝** `@example.test`（`email_address_invalid`），必须真实可达域名。**本夹具未在云端跑过**，`main/*.sql` 也不应在云端执行 |
| `matching_jobs` 目标库混用风险 | `01`、`02` 写 `0001_init.sql` 的表，`03` 写 P1 独立栈的表 —— 分库导入，别合并成一包 |

---

## 9. 证据状态

| 项目 | 状态 |
|---|---|
| 生成器语法 / 参数 / 输出路径 | **静态检查**：逐行读 `gen_test_users.py`（982 行）与两份 DDL |
| 确定性口径（同 seed 同数据） | **已执行验证**：带 `--now` 连跑两次，6 个产物文件哈希全部一致；不带 `--now` 时时间列随运行时刻变化 |
| 生成器自检（含 birthday↔age 精确一致） | **已执行验证**：8 个不同基准日期（含 2028-02-29）各 40 人，`--check-only` 全部通过 |
| desire 上界 `sigmoid(2)≈0.881`、下界 `w(1)≈0.281 → 0.637` | **已执行验证**：独立复算 `w(n)` |
| 默认 tag = `8e58bf`（demo 为 `92f32b`） | **已执行验证**：独立复算 `sha1("<seed>:<traits>")[:6]` |
| `main/*.sql` 在真实 PostgreSQL 上执行、幂等 | **部分验证**：由 `test_sql_fixture.py` 在隔离 schema `fx_verify` 内验证（改写 schema 与外键）；**未**在 `public` 原样跑过 |
| `standalone/*.sql` 在 `local-p1` 落地 | **未验证**：本轮文档写作未连任何数据库、未建任何账号 |
| 云端可用性 | **未验证**：`example.test` 被云端拒绝 |

---

## 10. 相关文件

| 文件 | 作用 |
|---|---|
| `gen_test_users.py` | 生成器本体（标准库，Python 3.8+ 兼容） |
| `test_sql_fixture.py` | 在一次性 schema `fx_verify` 里真跑 `main/*.sql` 并核对幂等性（`--keep` 保留现场） |
| `../../supabase/migrations/0001_init.sql` | `main/01` `02` 的目标表结构（冻结草稿） |
| `../../supabase/p1_standalone/001_profiles.sql` | `standalone/01` 的目标表 `p1_profiles` |
| `../../supabase/p1_standalone/002_matching_jobs.sql` | `main/03` 的目标表 `matching_jobs` |
| `../../backend/matching/run.cjs` | 消费 `matching_jobs` 的 worker 入口 |
| `gitee/local-p1/verify/` | 测试账号的验证与清理脚本 |

> **收尾顺序**：先跑生成器 → 导入 → 测完用 `gitee/local-p1/verify/cleanup_test_accounts.py` 清理。该脚本默认 dry-run，必须显式 `--apply`，且只有"占位测试域 **且** 测试前缀"双命中才删除 —— 用本夹具建的 `p1-u*@example.test` 账号正是它唯一会碰的那一类。
