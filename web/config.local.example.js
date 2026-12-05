/*
 * 配置示例 —— 复制为 config.local.js 后填写。config.local.js 已被 .gitignore 忽略。
 *
 * 绝不写入 service_role key、JWT signing secret、数据库密码或任何云端密钥。
 * 这里只放 Supabase 项目的公开 anon / publishable key；
 * 它本来就会发到浏览器，不是秘密，但仍不应把真实项目的 key 提交进仓库。
 *
 * === 三套环境参考 ===
 *
 * 【本地隔离栈】（supabase start -x edge-runtime,imgproxy）
 *   Supabase API      http://127.0.0.1:54321
 *   产品 API          http://127.0.0.1:8787
 *   publishableKey    本地 stack 的 anon key（supabase status 可查）
 *
 * 【生产部署 · dating-web】（阿里云 60.205.221.103）
 *   Supabase URL      https://uzqhfkapnemrhsbhnghx.supabase.co   （东京 ap-northeast-1）
 *   产品 API          http://60.205.221.103:8787
 *   publishableKey    sb_publishable_UOFa465Qp6t_CmBdjm0TGQ_7iVjQFIs
 *   服务器文件位置    /opt/dating-web/config.local.js
 *   注意：Supabase Dashboard → Auth → URL Config 必须加允许 http://60.205.221.103:8080
 *
 * === 页面参数临时覆盖（不落盘） ===
 *   http://<host>/?supabase=<supabaseUrl>&datingApi=<apiBase>&anonKey=<anonKey>
 *   只认 ?datingApi= 作为产品 API 的覆盖键；?api= 由 api-client.js 自行解析。
 */
(function () {
  var params = new URLSearchParams(window.location.search);

  window.SUPABASE_CONFIG = Object.freeze({
    // 本地默认值；生产部署请改成 Supabase 项目 URL（https://...）
    url: params.get('supabase') || 'http://127.0.0.1:54321',
    publishableKey: '<LOCAL_ANON_OR_PUBLISHABLE_KEY>'
  });

  // 产品业务 API（backend/api/server.cjs）。所有业务数据走这里，不直接查业务表。
  // 只认 ?datingApi= 作为覆盖键；?api= 由 api-client.js 自行解析并过滤。
  window.DATING_API_BASE = params.get('datingApi') || 'http://127.0.0.1:8787';
})();
