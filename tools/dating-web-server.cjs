const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = '/opt/dating-web';
const PORT = 8080;
const HOST = '0.0.0.0';

// 北京 RDS Supabase 网关只对服务器出口 IP 开放，浏览器直连会 TLS 握手失败，
// 因此前端统一走本站 /sb 前缀由本机转发。
const UPSTREAM = process.env.SB_UPSTREAM || 'https://ra-fgmsv1jaczgd1d0-pb.rds.apsaradb.com';
const PROXY_PREFIX = '/sb';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.map': 'application/json; charset=utf-8',
};

/* 前端单页应用：所有静态资源都不缓存，保证部署后立即可见。
   图片/字体等二进制可以长缓存（用 hash 文件名时才适用，目前没加）。 */
const NO_CACHE_EXT = new Set(['.html', '.js', '.css', '.json']);

const DROP_RESP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade']);

function proxy(req, res) {
  const upstream = new URL(UPSTREAM);
  const targetPath = req.url.slice(PROXY_PREFIX.length) || '/';
  const headers = Object.assign({}, req.headers, { host: upstream.host });
  delete headers['x-forwarded-for'];
  delete headers['x-real-ip'];

  const upstreamReq = https.request(
    {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || 443,
      path: targetPath,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      const outHeaders = {};
      for (const [key, value] of Object.entries(upstreamRes.headers)) {
        if (!DROP_RESP_HEADERS.has(key.toLowerCase())) outHeaders[key] = value;
      }
      res.writeHead(upstreamRes.statusCode || 502, outHeaders);
      upstreamRes.pipe(res);
    },
  );

  upstreamReq.on('error', (err) => {
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'upstream_unreachable', message: String(err && err.message) }));
  });

  req.pipe(upstreamReq);
}

const server = http.createServer((req, res) => {
  let reqPath = decodeURIComponent(req.url.split('?')[0]);

  if (reqPath === PROXY_PREFIX || reqPath.startsWith(PROXY_PREFIX + '/')) {
    proxy(req, res);
    return;
  }

  if (reqPath === '/') reqPath = '/index.html';
  let filePath = path.join(ROOT, reqPath);
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end('Forbidden'); return; }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(ROOT, 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  const ct = MIME[ext] || 'application/octet-stream';
  const cache = NO_CACHE_EXT.has(ext)
    ? 'no-cache, no-store, must-revalidate'
    : 'public, max-age=3600';
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not Found'); return; }
    res.writeHead(200, {
      'Content-Type': ct,
      'Cache-Control': cache,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  });
});

server.listen(PORT, HOST, () => {
  console.log('[dating-web] serving ' + ROOT + ' on http://' + HOST + ':' + PORT + ' (proxy ' + PROXY_PREFIX + ' -> ' + UPSTREAM + ')');
});
