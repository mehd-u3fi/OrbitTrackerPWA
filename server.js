// Static file server for the PWA plus a small server-side proxy for the
// SatNOGS APIs, whose responses do not carry CORS headers a browser can use.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const MAX_PROXY_BYTES = 25 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.tle': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon'
};

const SATNOGS_HOSTS = {
  db: 'db.satnogs.org',
  network: 'network.satnogs.org'
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-cache',
    ...headers
  });
  res.end(body);
}

async function proxySatnogs(req, res, url) {
  // /api/satnogs/<db|network>/<path...?query>
  const match = url.pathname.match(/^\/api\/satnogs\/(db|network)\/(.*)$/);
  if (!match) {
    send(res, 404, 'Not found');
    return;
  }
  const [, source, rest] = match;
  const host = SATNOGS_HOSTS[source];
  if (!host || rest.includes('..') || rest.includes('//')) {
    send(res, 400, 'Bad SatNOGS path');
    return;
  }

  const target = `https://${host}/api/${rest}${url.search}`;
  try {
    const upstream = await fetch(target, {
      headers: {
        Accept: req.headers.accept || 'application/json, text/plain, */*',
        'User-Agent': 'OrbitTrackerPWA/1.0'
      },
      signal: AbortSignal.timeout(25000)
    });
    const buffer = Buffer.from(await upstream.arrayBuffer());
    if (buffer.length > MAX_PROXY_BYTES) {
      send(res, 502, 'SatNOGS response too large');
      return;
    }
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache'
    });
    res.end(buffer);
  } catch (error) {
    send(res, 502, `SatNOGS could not be reached (${error.name || 'error'}).`);
  }
}

function serveStatic(req, res, url) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/' || pathname === '') pathname = '/index.html';
  const relative = path.normalize(pathname).replace(/^([/\\])+/, '');
  const filePath = path.resolve(ROOT, relative);
  if (!filePath.startsWith(ROOT + path.sep) && filePath !== ROOT) {
    send(res, 403, 'Forbidden');
    return;
  }
  fs.stat(filePath, (statError, stats) => {
    if (statError || !stats.isFile()) {
      const fallback = path.join(ROOT, 'index.html');
      fs.readFile(fallback, (readError, data) => {
        if (readError) {
          send(res, 404, 'Not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(req.method === 'HEAD' ? undefined : data);
      });
      return;
    }
    const contentType = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const isAsset = /[.](jpg|jpeg|png|svg|ico)$/i.test(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stats.size,
      'Cache-Control': isAsset ? 'public, max-age=3600' : 'no-cache'
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).on('error', () => res.end()).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, 'Method not allowed');
    return;
  }
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    send(res, 400, 'Bad request');
    return;
  }
  if (url.pathname.startsWith('/api/satnogs/')) {
    proxySatnogs(req, res, url).catch(() => send(res, 502, 'SatNOGS could not be reached.'));
    return;
  }
  serveStatic(req, res, url);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`OrbitTrackerPWA listening on 0.0.0.0:${PORT}`);
});
