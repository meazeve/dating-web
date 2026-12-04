# 匹配评分后台试验（P1）

> **状态：已冻结（2026-12-04）**
>
> 本目录是 P1 时期的评分后台试验（`matching_jobs` 表 + worker + 纯打分核心），
> **不是生产的匹配链路**。生产匹配引擎是 `backend/engines/matching/`：
> API 通过 `/api/matching/run` 注入它，候选生成 / 硬门 / 对话 / 结果发布都在那里。
>
> 两者关系：`engines/matching` 内部复用本目录的 `score.cjs` 作为纯打分核心（双向门槛 + 几何平均）。
> `run.cjs` / `worker.cjs` / `supabase.cjs` 只服务 `matching_jobs` 这张 P1 独立试验表。
>
> **请勿在本目录继续扩展匹配功能**；新增能力一律落在 `backend/engines/matching/`。
> 本目录只保留为评分内核与历史回归测试。

这里使用现有 Supabase / PostgreSQL，不需要导入第三方用户数据库。`score.cjs` 计算双向门槛和几何平均；`worker.cjs` 处理已有任务；`supabase.cjs` 使用仅供服务端保存的密钥访问 PostgREST，并以 pending 条件更新结果，避免重复覆盖。

`supabase/p1_standalone/002_matching_jobs.sql` 是独立测试脚本，尚未应用到共享 Supabase 栈或云端。它不提供浏览器访问策略。只在全新隔离测试项目核对身份和数据后使用，不能直接用于已有用户的数据环境。

已准备好可信任务时，可在服务端设置 `SUPABASE_URL` 和 `SUPABASE_SECRET_KEY`，运行 `node backend/matching/run.cjs <任务 UUID>`。不要将密钥放进前端、命令参数或仓库。节点与条件数据必须由可信服务创建。候选生成、真实画像准入、确认门槛、任务创建、结果发布与 H5 展示由 `backend/engines/matching/` + `backend/api/` 承担。

运行 `node --test backend/matching/*.test.cjs` 验证评分、工作进程与 HTTP 适配。模拟 PostgreSQL 权限测试不能替代真实 Supabase API、两账号隔离和端到端验证；未连接云端或真实用户数据。分数不是成功概率。
