// 501 — запасной сервер на Node.js (например, для Render.com).
// Те же правила (game.js) и та же страница (page.html), что и в версии для Cloudflare.
// Запуск: ACCESS_KEY=ваш_ключ node server.js
import http from 'node:http';
import fs from 'node:fs';
import { WebSocketServer } from 'ws';
import { apply, cleanNick, newTable, seatFor, viewFor } from './game.js';

const PAGE = fs.readFileSync(new URL('./page.html', import.meta.url), 'utf8');
const KEY = process.env.ACCESS_KEY || '';
const PORT = +process.env.PORT || 8787;
const DATA = process.env.DATA_FILE || './tables.json';
const MAX_TABLES = 30, TABLE_TTL = 14 * 24 * 3600e3, MAX_MSG = 600, MAX_SOCKETS = 12, RATE_N = 30, RATE_WIN = 10e3;
const CODE_RE = /^[a-z0-9]{5}$/, TOKEN_RE = /^[0-9a-f]{32}$/;

if (KEY.length < 16) { console.error('Задайте переменную ACCESS_KEY (не короче 16 символов)'); process.exit(1); }

// ---------- хранение столов (в памяти + файл, чтобы пережить перезапуск) ----------
const tables = new Map(); // code → {S, created, sockets:Set}
try {
  for (const [c, t] of Object.entries(JSON.parse(fs.readFileSync(DATA, 'utf8'))))
    if (CODE_RE.test(c)) tables.set(c, { S: t.S, created: t.created, sockets: new Set() });
} catch (e) {}
let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const o = {};
    for (const [c, t] of tables) o[c] = { S: t.S, created: t.created };
    fs.writeFile(DATA + '.tmp', JSON.stringify(o), e => { if (!e) fs.rename(DATA + '.tmp', DATA, () => {}); });
  }, 500);
}
function prune() {
  const now = Date.now();
  for (const [c, t] of tables) if (now - (t.S?.active || t.created) > TABLE_TTL) { for (const w of t.sockets) w.close(1000, 'expired'); tables.delete(c); }
}
setInterval(prune, 3600e3).unref();

// ---------- HTTP ----------
function sameStr(a, b) {
  a = String(a ?? ''); b = String(b ?? '');
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
function reqUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return new URL(req.url, `${proto}://${req.headers.host || 'localhost'}`);
}
const isLocal = u => u.hostname === 'localhost' || u.hostname === '127.0.0.1';
function guard(req, res) {               // общая проверка: https, ключ, источник
  const u = reqUrl(req);
  if (u.protocol !== 'https:' && !isLocal(u)) {
    if (res) { u.protocol = 'https:'; res.writeHead(301, { location: u.href }).end(); }
    return null;
  }
  if (!sameStr(u.searchParams.get('k'), KEY)) { res?.writeHead(404, { 'content-type': 'text/plain' }).end('Not found'); return null; }
  const origin = req.headers.origin;
  if (origin && origin !== u.origin) { res?.writeHead(403).end('Forbidden'); return null; }
  return u;
}
const server = http.createServer((req, res) => {
  const u = guard(req, res);
  if (!u) return;
  if (u.pathname === '/' && req.method === 'GET') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'strict-transport-security': 'max-age=31536000',
      'content-security-policy': `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self' wss://${u.host} ws://${u.host}; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
    });
    return res.end(PAGE);
  }
  if (u.pathname === '/api/create' && req.method === 'POST') {
    prune();
    res.setHeader('content-type', 'application/json; charset=utf-8');
    if (tables.size >= MAX_TABLES) return res.writeHead(429).end(JSON.stringify({ error: 'Слишком много столов. Подождите или используйте старый стол.' }));
    const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
    let code;
    do code = Array.from(crypto.getRandomValues(new Uint8Array(5)), x => abc[x % abc.length]).join(''); while (tables.has(code));
    tables.set(code, { S: null, created: Date.now(), sockets: new Set() });
    persist();
    return res.end(JSON.stringify({ code }));
  }
  res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG });
server.on('upgrade', (req, socket, head) => {
  const u = guard(req, null);
  const room = u?.searchParams.get('room') || '';
  if (!u || u.pathname !== '/ws' || !CODE_RE.test(room)) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
  const t = tables.get(room);
  if (t && t.sockets.size >= MAX_SOCKETS) { socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n'); return; }
  wss.handleUpgrade(req, socket, head, ws => {
    if (!t) { ws.send(JSON.stringify({ t: 'gone', m: 'Стол не найден: проверьте код или создайте новый.' })); ws.close(1000); return; }
    onSocket(t, ws);
  });
});

function online(t, except) {
  const on = [false, false, false];
  if (!t.S) return on;
  for (const w of t.sockets) if (w !== except && w.readyState === 1 && w.token) {
    const i = t.S.players.findIndex(p => p.token === w.token);
    if (i >= 0) on[i] = true;
  }
  return on;
}
function broadcast(t, except) {
  if (!t.S) return;
  const on = online(t, except);
  for (const w of t.sockets) if (w !== except && w.readyState === 1 && w.token) {
    const i = t.S.players.findIndex(p => p.token === w.token);
    w.send(JSON.stringify({ t: 'view', v: viewFor(t.S, i, on) }));
  }
}
function onSocket(t, ws) {
  t.sockets.add(ws);
  ws.token = null; ws.rate = { n: 0, t: Date.now() };
  ws.on('message', (data, isBinary) => {
    if (isBinary || data.length > MAX_MSG) { ws.close(1009); return; }
    const now = Date.now();
    if (now - ws.rate.t > RATE_WIN) ws.rate = { n: 0, t: now };
    if (++ws.rate.n > RATE_N) { ws.close(1008); return; }
    const msg = data.toString();
    if (msg === 'ping') { ws.send('pong'); return; }
    let m; try { m = JSON.parse(msg); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hello') {
      if (typeof m.token !== 'string' || !TOKEN_RE.test(m.token)) { ws.close(1008); return; }
      const nick = cleanNick(m.nick);
      for (const w of t.sockets) if (w !== ws && w.token === m.token) w.close(4000, 'replaced');
      if (!t.S) t.S = newTable(nick, m.token);
      else seatFor(t.S, m.token, nick, online(t, ws), m.take);
      ws.token = m.token; t.S.active = now; persist(); broadcast(t);
      return;
    }
    if (m.t === 'act' && ws.token && t.S) {
      const p = t.S.players.findIndex(x => x.token === ws.token);
      const n = apply(t.S, p, m.a, m.x);
      if (!n) { ws.send(JSON.stringify({ t: 'err', m: 'Этот ход сейчас невозможен' })); broadcast(t); return; }
      t.S = n; t.S.active = now; persist(); broadcast(t);
    }
  });
  ws.on('close', () => { t.sockets.delete(ws); broadcast(t); });
  ws.on('error', () => {});
}

server.listen(PORT, () => console.log(`501 слушает порт ${PORT}`));
