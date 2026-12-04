# 匹配评分后台试验

这里使用现有 Supabase / PostgreSQL，不需要导入第三方用户数据库。`score.cjs` 计算双向门槛和几何平均；`worker.cjs` 处理已有任务；`supabase.cjs` 使用仅供服务端保存的密钥访问 PostgREST，并以 pending 条件更新结果，避免重复覆盖。

`supabase/p1_standalone/002_matching_jobs.sql` 是独立测试脚本，尚未应用到共享 Supabase 栈或云端。它不提供浏览器访问策略。只在全新隔离测试项目核对身份和数据后使用，不能直接用于已有用户的数据环境。

已准备好可信任务时，可在服务端设置 `SUPABASE_URL` 和 `SUPABASE_SECRET_KEY`，运行 `node backend/matching/run.cjs <任务 UUID>`。不要将密钥放进前端、命令参数或仓库。节点与条件数据必须由可信服务创建；当前项目尚未实现候选生成、真实画像准入、确认门槛、任务创建、结果发布或 H5 展示，因此这不是可供用户使用的匹配功能。

运行 `node --test backend/matching/*.test.cjs` 验证评分、工作进程与 HTTP 适配。模拟 PostgreSQL 权限测试不能替代真实 Supabase API、两账号隔离和端到端验证；未连接云端或真实用户数据。分数不是成功概率。
