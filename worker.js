// 501 — сервер на Cloudflare Workers + Durable Objects.
// Один Durable Object «Table» = один игровой стол. «Registry» выдаёт коды столов и ограничивает их число.
import { DurableObject } from 'cloudflare:workers';
import PAGE from './page.html';
import { apply, cleanNick, newTable, seatFor, viewFor } from './game.js';

const MAX_TABLES = 30;                 // одновременно существующих столов
const TABLE_TTL = 14 * 24 * 3600e3;    // стол удаляется после 14 дней без игры
const MAX_MSG = 600;                   // максимальный размер сообщения от игрока, байт
const MAX_SOCKETS = 12;                // соединений на один стол
const RATE_N = 30, RATE_WIN = 10e3;    // не больше 30 сообщений за 10 секунд
const CODE_RE = /^[a-z0-9]{5}$/;
const TOKEN_RE = /^[0-9a-f]{32}$/;

function sameStr(a, b) {               // сравнение без утечки по времени
  a = String(a ?? ''); b = String(b ?? '');
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
const text = (s, status = 404) => new Response(s, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

function pageHeaders(host) {
  return {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'strict-transport-security': 'max-age=31536000',
    'content-security-policy': `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self' wss://${host}; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
  };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !local) {
      url.protocol = 'https:';
      return Response.redirect(url.href, 301);
    }
    const KEY = env.ACCESS_KEY;
    if (typeof KEY !== 'string' || KEY.length < 16) return text('Сервер не настроен: добавьте секрет ACCESS_KEY (не короче 16 символов).', 503);
    if (!sameStr(url.searchParams.get('k'), KEY)) return text('Not found');

    // запросы со страницы должны идти с этого же сайта
    const origin = req.headers.get('origin');
    if (origin && origin !== url.origin) return text('Forbidden', 403);

    if (url.pathname === '/' && req.method === 'GET') return new Response(PAGE, { headers: pageHeaders(url.host) });

    if (url.pathname === '/api/create' && req.method === 'POST') {
      const reg = env.REGISTRY.get(env.REGISTRY.idFromName('main'));
      const r = await reg.create();
      return r.code ? json({ code: r.code }) : json({ error: r.error }, 429);
    }

    if (url.pathname === '/ws' && req.method === 'GET') {
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return text('Expected WebSocket', 426);
      const room = url.searchParams.get('room') || '';
      if (!CODE_RE.test(room)) return text('Bad room', 400);
      return env.TABLES.get(env.TABLES.idFromName(room)).fetch(req);
    }
    return text('Not found');
  }
};

export class Registry extends DurableObject {
  async create() {
    const now = Date.now();
    const list = (await this.ctx.storage.get('tables')) || {};
    for (const [c, t] of Object.entries(list)) if (now - t > TABLE_TTL) delete list[c];
    if (Object.keys(list).length >= MAX_TABLES) return { error: 'Слишком много столов. Подождите или используйте старый стол.' };
    const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
    let code;
    do code = Array.from(crypto.getRandomValues(new Uint8Array(5)), x => abc[x % abc.length]).join('');
    while (list[code]);
    await this.env.TABLES.get(this.env.TABLES.idFromName(code)).init();
    list[code] = now;
    await this.ctx.storage.put('tables', list);
    return { code };
  }
}

export class Table extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.S = undefined;        // состояние стола (загружается из хранилища)
    this.rate = new Map();     // ws → {n, t} для ограничения частоты
    // «ping» от игрока получает «pong» без пробуждения объекта
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async init() {
    await this.ctx.storage.put('created', Date.now());
    await this.ctx.storage.setAlarm(Date.now() + TABLE_TTL);
  }
  async load() {
    if (this.S === undefined) this.S = (await this.ctx.storage.get('S')) ?? null;
    return this.S;
  }
  async save() {
    this.S.active = Date.now();
    await this.ctx.storage.put('S', this.S);
  }
  async alarm() {
    const S = await this.load();
    const last = S?.active || (await this.ctx.storage.get('created')) || 0;
    if (Date.now() - last >= TABLE_TTL) {
      for (const ws of this.ctx.getWebSockets()) { try { ws.close(1000, 'expired'); } catch (e) {} }
      await this.ctx.storage.deleteAll();
      this.S = null;
    } else await this.ctx.storage.setAlarm(last + TABLE_TTL);
  }

  async fetch(req) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    if (!(await this.ctx.storage.get('created'))) {
      server.accept();
      server.send(JSON.stringify({ t: 'gone', m: 'Стол не найден: проверьте код или создайте новый.' }));
      server.close(1000, 'no table');
      return new Response(null, { status: 101, webSocket: client });
    }
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS) return new Response('Too many connections', { status: 429 });
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ token: null });
    return new Response(null, { status: 101, webSocket: client });
  }

  sockets(except) { return this.ctx.getWebSockets().filter(w => w !== except && w.readyState === 1); }
  online(except) {
    const on = [false, false, false];
    const S = this.S;
    if (!S) return on;
    for (const w of this.sockets(except)) {
      const tok = w.deserializeAttachment()?.token;
      const i = tok ? S.players.findIndex(p => p.token === tok) : -1;
      if (i >= 0) on[i] = true;
    }
    return on;
  }
  broadcast(except) {
    const S = this.S;
    if (!S) return;
    const on = this.online(except);
    for (const w of this.sockets(except)) {
      const tok = w.deserializeAttachment()?.token;
      if (!tok) continue;
      const i = S.players.findIndex(p => p.token === tok);
      try { w.send(JSON.stringify({ t: 'view', v: viewFor(S, i, on) })); } catch (e) {}
    }
  }
  limited(ws) {
    const now = Date.now();
    let r = this.rate.get(ws);
    if (!r || now - r.t > RATE_WIN) { r = { n: 0, t: now }; this.rate.set(ws, r); }
    return ++r.n > RATE_N;
  }

  async webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > MAX_MSG) { ws.close(1009, 'too big'); return; }
    if (this.limited(ws)) { ws.close(1008, 'too many messages'); return; }
    let m;
    try { m = JSON.parse(msg); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    const S = await this.load();
    if (!S && m.t !== 'hello') return;

    if (m.t === 'hello') {
      if (typeof m.token !== 'string' || !TOKEN_RE.test(m.token)) { ws.close(1008, 'bad token'); return; }
      const nick = cleanNick(m.nick);
      // одна вкладка на игрока: старое соединение с тем же токеном закрываем
      for (const w of this.sockets(ws)) if (w.deserializeAttachment()?.token === m.token) { try { w.close(4000, 'replaced'); } catch (e) {} }
      if (!this.S) { this.S = newTable(nick, m.token); }
      else seatFor(this.S, m.token, nick, this.online(ws), m.take);
      ws.serializeAttachment({ token: m.token });
      await this.save();
      this.broadcast();
      return;
    }

    if (m.t === 'act') {
      const tok = ws.deserializeAttachment()?.token;
      if (!tok) return;
      const p = S.players.findIndex(x => x.token === tok);
      const n = apply(S, p, m.a, m.x);
      if (!n) { ws.send(JSON.stringify({ t: 'err', m: 'Этот ход сейчас невозможен' })); this.broadcast(); return; }
      this.S = n;
      await this.save();
      this.broadcast();
    }
  }

  async webSocketClose(ws) {
    this.rate.delete(ws);
    try { ws.close(1000, 'bye'); } catch (e) {}
    await this.load(); this.broadcast(ws);
  }
  async webSocketError(ws) { this.rate.delete(ws); await this.load(); this.broadcast(ws); }
}
