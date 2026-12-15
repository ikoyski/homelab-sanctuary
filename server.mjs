import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const PROMETHEUS_URL = (process.env.PROMETHEUS_URL || 'http://prometheus:9090').replace(/\/+$/, '');
const PASSWORD_HASH = (process.env.SANCTUARY_PASSWORD_HASH || '').trim().toLowerCase();
const SESSION_SECRET = (process.env.SANCTUARY_SESSION_SECRET || '').trim();
const COOKIE_NAME = 'sanctuary.sid';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const sessions = new Map();
const loginAttempts = new Map();

if (!/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(PASSWORD_HASH)) throw new Error('SANCTUARY_PASSWORD_HASH must be a 32-hex salt, a colon, and a 128-hex scrypt digest.');
if (SESSION_SECRET.length < 32) throw new Error('SANCTUARY_SESSION_SECRET must contain at least 32 characters.');
if (!/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(PROMETHEUS_URL)) throw new Error('PROMETHEUS_URL must be a fixed HTTP(S) origin, without a path.');

function passwordMatches(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 1024) return false;
  const parts = PASSWORD_HASH.split(':');
  const salt = Buffer.from(parts[0], 'hex');
  const expected = Buffer.from(parts[1], 'hex');
  const actual = crypto.scryptSync(candidate, salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
function signSessionId(id) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(id).digest('base64url');
}
function getSessionId(req) {
  const cookie = (req.headers.cookie || '').split(';').map((p) => p.trim()).find((p) => p.startsWith(COOKIE_NAME + '='));
  if (!cookie) return undefined;
  let value;
  try { value = decodeURIComponent(cookie.slice(COOKIE_NAME.length + 1)); } catch { return undefined; }
  const separator = value.lastIndexOf('.');
  if (separator <= 0) return undefined;
  const id = value.slice(0, separator);
  const supplied = Buffer.from(value.slice(separator + 1));
  const expected = Buffer.from(signSessionId(id));
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return undefined;
  const session = sessions.get(id);
  if (!session || session.expiresAt <= Date.now()) { sessions.delete(id); return undefined; }
  return id;
}
function setSessionCookie(res, id) {
  const value = encodeURIComponent(id + '.' + signSessionId(id));
  res.setHeader('Set-Cookie', COOKIE_NAME + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + (SESSION_TTL_MS / 1000));
}
function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', COOKIE_NAME + '=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
}
function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.host === host;
  } catch { return false; }
}
function clientKey(req) {
  return (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}
function rateLimitState(req) {
  const key = clientKey(req);
  const now = Date.now();
  let entry = loginAttempts.get(key);
  if (!entry || now - entry.windowStartedAt >= LOGIN_WINDOW_MS) {
    entry = { count: 0, windowStartedAt: now, blockedUntil: 0 };
    loginAttempts.set(key, entry);
  }
  return { key, entry, retryAfterSeconds: Math.max(0, Math.ceil((entry.blockedUntil - now) / 1000)) };
}
async function readJson(req, maxBytes = 2048) {
  let body = '';
  for await (const chunk of req) {
    body += chunk.toString('utf8');
    if (Buffer.byteLength(body) > maxBytes) throw new Error('Request body too large.');
  }
  return JSON.parse(body);
}
function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(payload));
}
function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}
function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cache-Control', 'no-store');
}
const mimeTypes = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon'
};
async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed.' });
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return sendJson(res, 400, { error: 'Invalid path.' }); }
  const relative = decoded.replace(/^\/+/, '') || 'index.html';
  const filePath = path.resolve(ROOT, relative);
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) return sendJson(res, 404, { error: 'Not found.' });
  try {
    const stat = await fs.stat(filePath);
    const target = stat.isDirectory() ? path.join(filePath, 'index.html') : filePath;
    let data = await fs.readFile(target);
    const ext = path.extname(target).toLowerCase();
    securityHeaders(res);
    res.setHeader('Content-Type', mimeTypes[ext] || 'application/octet-stream');
    if (ext === '.html' && path.basename(target) === 'index.html') {
      const signout = '<button id="sanctuary-signout" type="button" style="position:fixed;right:16px;top:16px;z-index:99999;padding:9px 13px;border:1px solid rgba(125,211,170,.4);border-radius:10px;background:rgba(10,18,33,.9);color:#e2e8f0;font:600 12px system-ui;cursor:pointer">Sign out ↗</button><script>document.getElementById("sanctuary-signout")?.addEventListener("click",async()=>{try{await fetch("/api/auth/logout",{method:"POST",headers:{"Content-Type":"application/json"}})}finally{window.location.replace("/login")}})</script>';
      data = Buffer.from(data.toString('utf8').replace('</body>', signout + '</body>'));
    }
    res.writeHead(200, { 'Content-Length': data.length });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return sendJson(res, 404, { error: 'Not found.' });
    return sendJson(res, 500, { error: 'Unable to serve this resource.' });
  }
}
async function proxyPrometheus(req, res, requestUrl) {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
  try {
    const upstreamUrl = new URL(requestUrl.pathname + requestUrl.search, PROMETHEUS_URL);
    const upstream = await fetch(upstreamUrl, { method: 'GET', headers: { Accept: req.headers.accept || 'application/json' }, signal: AbortSignal.timeout(10000) });
    const body = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(body);
  } catch { sendJson(res, 502, { error: 'Monitoring data is temporarily unavailable.' }); }
}
const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url || '/', 'http://localhost');
  const sessionId = getSessionId(req);
  if (requestUrl.pathname === '/login') {
    if (sessionId) return redirect(res, '/');
    try {
      const page = await fs.readFile(path.join(ROOT, 'login.html'));
      securityHeaders(res);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.writeHead(200, { 'Content-Length': page.length });
      return res.end(page);
    } catch { return sendJson(res, 500, { error: 'Login page unavailable.' }); }
  }
  if (requestUrl.pathname === '/api/auth/login') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
    if (!isSameOrigin(req)) return sendJson(res, 403, { error: 'Request origin rejected.' });
    const limit = rateLimitState(req);
    if (limit.retryAfterSeconds > 0) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      return sendJson(res, 429, { error: 'Too many attempts. Try again later.' });
    }
    let body;
    try { body = await readJson(req); } catch { return sendJson(res, 400, { error: 'Invalid request.' }); }
    if (!passwordMatches(body.password)) {
      limit.entry.count += 1;
      if (limit.entry.count >= MAX_LOGIN_ATTEMPTS) {
        limit.entry.count = 0;
        limit.entry.blockedUntil = Date.now() + LOGIN_WINDOW_MS;
      }
      return sendJson(res, 401, { error: 'The password was not accepted.' });
    }
    loginAttempts.delete(limit.key);
    const id = crypto.randomBytes(32).toString('base64url');
    sessions.set(id, { expiresAt: Date.now() + SESSION_TTL_MS });
    setSessionCookie(res, id);
    return sendJson(res, 200, { ok: true });
  }
  if (requestUrl.pathname === '/api/auth/logout') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
    if (!isSameOrigin(req)) return sendJson(res, 403, { error: 'Request origin rejected.' });
    if (sessionId) sessions.delete(sessionId);
    clearSessionCookie(res);
    return sendJson(res, 200, { ok: true });
  }
  if (requestUrl.pathname.startsWith('/api/v1/')) {
    if (!sessionId) return sendJson(res, 401, { error: 'Authentication required.' });
    return proxyPrometheus(req, res, requestUrl);
  }
  if (!sessionId) return redirect(res, '/login');
  return serveStatic(req, res, requestUrl.pathname);
});
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) if (session.expiresAt <= now) sessions.delete(id);
  for (const [key, attempt] of loginAttempts) {
    if (now - attempt.windowStartedAt >= LOGIN_WINDOW_MS && attempt.blockedUntil <= now) loginAttempts.delete(key);
  }
}, 60_000).unref();
server.listen(PORT, '0.0.0.0', () => console.log('Homelab Sanctuary listening on port ' + PORT));
