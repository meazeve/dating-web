# P1 独立资料表测试草稿

`001_profiles.sql` 仅供全新隔离测试项目，不属于旧 `migrations/` 自动执行链；不要直接用于生产或与旧草稿混用。先确认现有数据库结构、备份和迁移策略。该表仅允许本人读、写自己的两段草稿，不定义匹配公开资料、确认画像或照片。

2026-12-04 在隔离 Docker PostgreSQL 17 中模拟 Supabase `auth.uid()` 和角色验证：A 无法读、插入或更新 B 的资料，不能更改归属，匿名无法读取，A 可插入、读取和更新本人资料，删除被拒绝，两项文本均拒绝超过 2000 字符。测试见 `test_rls.sql`。此模拟不代表真实 Supabase、认证、HTTP API 或两用户端到端测试。真实栈端到端验证见下段。
2026-12-04 在真实本地 Supabase 栈（docker 项目 local-p1，Postgres 17 + GoTrue Auth + PostgREST/Kong，地址 http://127.0.0.1:54321）上用**两个真实注册账号**端到端验证通过（27/27）。账号由 GoTrue 真实签发 JWT，非 SQL 模拟角色；只访问本机隔离栈，未连接任何云端项目，未执行旧 0001_init.sql。验证脚本与报告见 `gitee/local-p1/verify/`：
- Auth：邮箱注册返回真实会话、错误密码被拒、重复注册被拒、refresh_token 轮换、登出后旧 token 失效、重新登录身份不变。
- 资料 API（PostgREST + RLS）：匿名读不到/写不进；A/B 各自只能读、写本人行，跨账号读写返回 0 行/被拒；不能把归属改成他人；不能删除；intro/expect 超 2000 字符被数据库约束拒绝；service_role 可见真实行证明 0 行确由 RLS 造成。
- 运行方式（在 `gitee/local-p1` 目录）：`supabase status -o env` 取 ANON_KEY / SERVICE_ROLE_KEY，注入 P1_ANON_KEY / P1_SERVICE_ROLE_KEY 后 `python verify_p1_api.py`；每次用随机邮箱，可重复执行。
回滚仅限未使用的隔离测试环境：`drop table public.p1_profiles;`；真实数据环境先制定备份和恢复方案。

`updated_at` 当前由客户端提供，不应作为可信审计或并发版本。只提供最后写入覆盖的草稿语义，跨设备冲突解决尚未实现。脚本按一次性新建表设计，重复执行会报表已存在；不要以重复运行代替迁移管理。

策略参照 Supabase 官方文档： https://supabase.com/docs/guides/database/postgres/row-level-security 。
