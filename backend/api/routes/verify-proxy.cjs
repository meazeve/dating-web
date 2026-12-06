'use strict';

/**
 * 代理：GET /auth/v1/verify
 *
 * 背景：Supabase 补发的「重置密码 / 确认 / 邀请 / 换邮箱 / 重新认证」邮件里的按钮，
 * 由 GoTrue 将链接 base 拼为 API 外部访问地址（API_EXTERNAL_URL=8787），形如
 *   http://60.205.221.103:8787/auth/v1/verify?token=...&type=recovery&redirect_to=...
 * 而 8787 是我们的产品 API，GoTrue 的 verify（校验 token）只在 Supabase 网关生效。
 * 这里原样把请求转发给 SUPABASE_URL 网关的 /auth/v1/verify，GoTrue 校验后会
 * 302/303 跳转到 redirect_to（网站前端 8080#...），我们把 Location 透传回浏览器。
 *
 * 安全约束：
 *   - 只转发 GET /auth/v1/verify（Cloudflare/浏览器直接打开链接产生的请求）；
 *   - 不透传任何凭据，只携带 anon key + 原 query；
 *   - 上游不可达时返回 502，不暴露能力细节。
 */

const { ApiError } = require('../errors.cjs');

const UPSTREAM_TIMEOUT_MS = 15_000;

function sendRedirect(res, status, location) {
  if (typeof res.setHeader === 'function') res.setHeader('Location', location);
  res.statusCode = status || 303;
  if (typeof res.end === 'function') res.end();
}

async function proxyVerify(req, res, ctx) {
  const env = ctx.env || {};
  const base = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
  const fetchImpl = ctx.fetch || (typeof fetch === 'function' ? fetch : null);
  if (!base || !fetchImpl) throw new ApiError('UPSTREAM_AUTH', '认证服务暂不可用');

  const target = base + (ctx.url.pathname || '/auth/v1/verify') + (ctx.url.search || '');

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS) : null;

  let upstream;
  try {
    upstream = await fetchImpl(target, {
      method: 'GET',
      redirect: 'manual', // 不跟随，由我们解析 3xx Location
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': req.headers['user-agent'] || 'Mozilla/5.0'
      },
      ...(controller ? { signal: controller.signal } : {})
    });
  } catch (error) {
    if (timer) clearTimeout(timer);
    if (ctx.logger && typeof ctx.logger.warn === 'function') {
      ctx.logger.warn('verify 代理上游请求失败', {
        requestId: ctx.requestId,
        reason: (error && error.name) || 'network'
      });
    }
    throw new ApiError('UPSTREAM_AUTH', '认证服务暂不可用');
  }
  if (timer) clearTimeout(timer);

  /* GoTrue 校验成功 → 303 带 Location（最终跳 siteUrl#...）；失败 → 303 带 error 查询。
   * 302/303 都原样透传；其它状态码记日志后人肉关注，但一律不回退到产品 404。 */
  if (upstream.status >= 300 && upstream.status < 400) {
    const location = upstream.headers && upstream.headers.get
      ? upstream.headers.get('location')
      : null;
    if (location) {
      sendRedirect(res, upstream.status, location);
      return;
    }
  }

  const text = await upstream.text().catch(() => '');
  if (upstream.ok) {
    res.statusCode = upstream.status || 200;
    res.setHeader('Content-Type', upstream.headers && upstream.headers.get
      ? upstream.headers.get('content-type') || 'text/html'
      : 'text/html');
    if (typeof res.end === 'function') res.end(text);
    return;
  }

  if (ctx.logger && typeof ctx.logger.warn === 'function') {
    ctx.logger.warn('verify 代理上游返回非预期状态', {
      requestId: ctx.requestId,
      status: upstream.status,
      body: String(text).slice(0, 200)
    });
  }
  throw new ApiError('UPSTREAM_AUTH', '认证服务暂不可用');
}

module.exports = { proxyVerify };