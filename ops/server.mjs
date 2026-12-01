import { createServer, request } from 'node:http';
import { isIP } from 'node:net';
import { readFileSync } from 'node:fs';
import { readConfig } from './config.mjs';
import { Identity, HttpError, normalizedName } from './identity.mjs';
import { singleSignOn } from './oidc.mjs';

const assetFiles = {
  '/': ['public/index.html', 'text/html'],
  '/app.js': ['public/app.js', 'text/javascript'],
  '/auth-client.js': ['public/auth-client.js', 'text/javascript'],
  '/style.css': ['public/style.css', 'text/css'],
  '/webauthn.js': ['node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js', 'text/javascript'],
};
const csp = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}
function cookie(req, name) {
  return (req.headers.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='))?.slice(name.length + 1);
}
async function bodyOf(req, origin) {
  if (req.headers.origin !== origin || req.headers['sec-fetch-site'] === 'cross-site')
    throw new HttpError(403, '请从管理后台发起操作');
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw new HttpError(415, '请使用 JSON 请求');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 65536) throw new HttpError(413, '请求内容过大');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw new HttpError(400, '请求内容无效');
}
function rateLimits() {
  const buckets = new Map(), period = 10 * 60000;
  function prune() {
    for (const [key, entry] of buckets) if (entry.until <= Date.now()) buckets.delete(key);
  }
  function take(key, max) {
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || entry.until <= now) {
      if (buckets.size >= 10000) prune();
      if (buckets.size >= 10000) throw new HttpError(429, '请求过多，请稍后再试');
      entry = { count: 0, until: now + period };
      buckets.set(key, entry);
    }
    if (++entry.count > max) throw new HttpError(429, '尝试次数过多，请稍后再试');
  }
  return { take, prune };
}
function readMetrics(socketPath, action, input) {
  const params = new URLSearchParams();
  for (const key of ['date', 'audience', ...(action === 'overview' ? ['days'] : ['search', 'page'])]) {
    if (input.has(key)) params.set(key, input.get(key));
  }
  return new Promise((accept, reject) => {
    const unavailable = () => reject(new HttpError(503, '项目统计暂时不可用'));
    const upstream = request({ socketPath, path: '/' + action + '?' + params, method: 'GET' }, stream => {
      let size = 0;
      const chunks = [];
      stream.on('error', unavailable);
      stream.on('data', chunk => {
        size += chunk.length;
        if (size > 1024 * 1024) { upstream.destroy(); unavailable(); } else chunks.push(chunk);
      });
      stream.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString());
          if (stream.statusCode === 200) accept(data);
          else if (stream.statusCode === 400) reject(new HttpError(400, String(data.error)));
          else unavailable();
        } catch { unavailable(); }
      });
    });
    upstream.setTimeout(8000, () => upstream.destroy(new Error('timeout')));
    upstream.on('error', unavailable);
    upstream.end();
  });
}
export function createPortal(cfg, identity) {
  const host = new URL(cfg.origin).host;
  const sessionName = (cfg.secure ? '__Host-' : '') + 'ops_session';
  const ticketName = (cfg.secure ? '__Host-' : '') + 'ops_ceremony';
  const sessionFor = req => identity.getSession(cookie(req, sessionName));
  const oidc = singleSignOn(cfg, identity, sessionFor);
  const limits = rateLimits();
  const assets = new Map(Object.entries(assetFiles).map(([url, [file, type]]) =>
    [url, { data: readFileSync(new URL(file, import.meta.url)), type }]));
  function setCookie(res, name, value, seconds) {
    const suffix = '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + seconds + (cfg.secure ? '; Secure' : '');
    res.appendHeader('Set-Cookie', name + '=' + value + suffix);
  }
  const requireSession = (session, ready = true) => {
    if (!session) throw new HttpError(401, '请先登录管理员账号');
    if (ready && session.must_change) throw new HttpError(403, '请先修改初始密码');
    return session;
  };
  async function route(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.headers.host !== host) throw new HttpError(400, '无效的访问域名');
    const url = new URL(req.url, cfg.origin), path = url.pathname;
    if (path.startsWith('/oidc/')) return oidc.handle(req, res);
    res.setHeader('Content-Security-Policy', csp);
    const asset = assets.get(path);
    if (asset && ['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : asset.data);
      return;
    }
    const continuation = /^\/connect\/([\w-]{8,160})$/.exec(path);
    if (continuation && req.method === 'GET') return oidc.interact(req, res, continuation[1]);
    const raw = cookie(req, sessionName), s = identity.getSession(raw);
    if (req.method === 'GET' && path === '/api/session') {
      const projects = cfg.projects.filter(p => p.socket && identity.allowed(s, p.id)).map(({id, name}) => ({id, name}));
      return json(res, 200, { user: identity.publicUser(s), projects, today: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10) });
    }
    const projectRoute = /^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/(overview|players)$/.exec(path);
    if (req.method === 'GET' && projectRoute) {
      requireSession(s);
      const [, id, action] = projectRoute, project = cfg.projects.find(p => p.id === id);
      if (!project?.socket || !identity.allowed(s, id)) throw new HttpError(403, '没有此项目的访问权限');
      return json(res, 200, await readMetrics(project.socket, action, url.searchParams));
    }
    if (req.method === 'GET' && path === '/api/passkeys')
      return json(res, 200, { items: identity.listKeys(requireSession(s)) });
    if (req.method !== 'POST' || !path.startsWith('/api/')) throw new HttpError(404, '页面不存在');
    const body = await bodyOf(req, cfg.origin);
    // The loopback listener is reachable only via the local proxy, which always replaces X-Real-IP.
    const forwarded = req.headers['x-real-ip'];
    const ip = typeof forwarded === 'string' && isIP(forwarded) ? forwarded : req.socket.remoteAddress;
    const signedIn = token => {
      identity.logout(raw);
      setCookie(res, sessionName, token, 43200);
    };
    if (path === '/api/login') {
      limits.take('login/' + ip, 60);
      limits.take('user/' + ip + '/' + normalizedName(body.username).slice(0,64), 12);
      signedIn(await identity.login(body.username, body.password));
    } else if (path === '/api/logout') {
      identity.logout(raw);
      setCookie(res, sessionName, '', 0);
      setCookie(res, ticketName, '', 0);
    } else if (path === '/api/password') {
      requireSession(s, false);
      limits.take('password/' + s.id, 12);
      signedIn(await identity.password(s, body.currentPassword, body.newPassword));
    } else if (path === '/api/passkeys/remove') {
      identity.removeKey(requireSession(s), body.id);
    } else {
      const ceremony = /^\/api\/passkeys\/(login|register)\/(options|verify)$/.exec(path);
      if (!ceremony) throw new HttpError(404, '操作不存在');
      const [, kind, step] = ceremony;
      if (kind === 'register') requireSession(s);
      limits.take('key/' + ip, 100);
      const ticket = cookie(req, ticketName);
      if (step === 'options') {
        const next = await identity.options(kind, s, ticket);
        setCookie(res, ticketName, next.ticket, 300);
        return json(res, 200, next.options);
      }
      setCookie(res, ticketName, '', 0);
      const next = await identity.verify(kind, s, ticket, body);
      if (kind === 'login') signedIn(next);
    }
    json(res, 200, { ok: true });
  }
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    route(req, res).catch(error => {
      if (res.headersSent) { res.destroy(); return; }
      if (!(error instanceof HttpError)) console.error('Portal request failed', error.code ?? error.name);
      json(res, error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.message : '后台暂时不可用' });
    });
  });
  const clean = setInterval(() => { identity.clean(); oidc.clean(); limits.prune(); }, 60000);
  clean.unref();
  server.on('close', () => clearInterval(clean));
  return server;
}
if (import.meta.main) {
  process.umask(0o077);
  const cfg = readConfig(), identity = new Identity(cfg), server = createPortal(cfg, identity);
  server.listen(cfg.port, '127.0.0.1', () => console.log('Operations console ready'));
  for (const event of ['SIGTERM', 'SIGINT']) process.once(event, () => server.close(() => { identity.db.close(); process.exit(0); }));
}
