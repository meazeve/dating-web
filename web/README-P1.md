# P1 H5 本地配置

本目录使用 `@supabase/supabase-js` 2.120.0 的 jsDelivr UMD 构建（2026-12-04 核验）；需要网络加载 SDK。复制或修改 `config.js`，只填 Supabase 项目 URL 和 publishable/anon key，绝不填 service_role 或数据库密码。邮箱确认链接与站点 URL 在 Supabase Auth 控制台配置，地址必须匹配实际访问域名。必须在隔离测试项目先应用经审查的 `gitee/supabase/p1_standalone/001_profiles.sql`，不要直接对真实数据实例执行。

使用本地 HTTP 服务打开 index.html；不要使用 file://。例如 `python -m http.server 8000`。当前生产 **Confirm email 已关闭，注册即登录**（无需点确认邮件）；如需真实验证，见 `docs/注册与邮箱验证.md` 三种模式。只有真实邮件及云端 Supabase 会话测试通过后才能认定云端联调通过。测试命令 `node --test tests/cloud.test.cjs`。

首期仅支持邮箱密码及本人两段资料草稿。照片、匹配和约会未接入；本人资料并不等同对话收集、已确认画像或匹配资格。本地隔离栈已验证邮件确认及两个独立浏览器会话；云端邮件、云端双账号和真实设备浏览器尚未验证。已有 WorkBuddy 云端数据不自动迁移。

本地隔离联调：只有 H5 页面与 Supabase API 均位于 `localhost`、`127.0.0.1` 或 `[::1]` 时允许 HTTP；其他环境仍要求 HTTPS。将本地项目的公开 anon key 和 API 地址临时提供给本地测试环境，不要提交真实密钥。主栈配置与运行状态可能不同，独立 B 栈已启用确认；测试前核对实际 Auth 设置和站点地址。真实邮箱服务商的投递和确认仍须另行验证。
