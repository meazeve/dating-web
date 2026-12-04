/*
 * 本地配置示例 —— 复制为 config.local.js 后填写。config.local.js 已被 .gitignore 忽略。
 *
 * 绝不写入 service_role key、JWT signing secret、数据库密码或任何云端密钥。
 * 这里只放「本地 Supabase 隔离栈」或「测试项目」的公开 anon / publishable key；
 * 它本来就会发到浏览器，不是秘密，但仍不应把真实项目的 key 提交进仓库。
 *
 * 默认本地地址（supabase start -x edge-runtime,imgproxy）：
 *   Supabase API      http://127.0.0.1:54321
 *   产品 API（Node）  http://127.0.0.1:8787
 *
 * 也可用页面参数临时覆盖：
 *   http://127.0.0.1:8000/?supabase=http://127.0.0.1:54321&api=http://127.0.0.1:8787
 *   ?datingApi= 是本文件的显式覆盖（优先）；
 *   ?api= 推荐留给 api-client.js 自行解析 —— 它会过滤掉等于 SUPABASE_CONFIG.url 的值，
 *   避免把 Supabase 地址误当产品 API。若要固定业务 API，请用 ?datingApi=。
 */
(function () {
  var params = new URLSearchParams(window.location.search);

  window.SUPABASE_CONFIG = Object.freeze({
    // 本地隔离栈的 anon key，或测试项目的 publishable key；不要填 service_role。
    url: params.get('supabase') || 'http://127.0.0.1:54321',
    publishableKey: '<LOCAL_ANON_OR_PUBLISHABLE_KEY>'
  });

  // 产品业务 API（backend/api/server.cjs）。所有业务数据走这里，不直接查业务表。
  // 只认 ?datingApi=；?api= 由 api-client.js 解析并过滤 Supabase 地址，这里不派生，避免把 Supabase 当成业务 API。
  window.DATING_API_BASE = params.get('datingApi') || 'http://127.0.0.1:8787';
})();
