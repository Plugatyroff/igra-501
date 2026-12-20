// 501 — правила игры. Этот файл выполняется только на сервере.
// Состояние стола S хранится на сервере; игрокам уходит viewFor(S, место).

export const SU = ['h', 'd', 'c', 's'];
export const SYM = { h: '♥', d: '♦', c: '♣', s: '♠' };
export const RK = ['9', 'J', 'Q', 'K', '10', 'A'];
export const RN = { '9': '9', J: 'В', Q: 'Д', K: 'К', '10': '10', A: 'Т' };
export const PTS = { '9': 0, J: 2, Q: 3, K: 4, '10': 10, A: 11 };
export const STR = { '9': 0, J: 1, Q: 2, K: 3, '10': 4, A: 5 };
export const MAR = { h: 100, d: 80, c: 60, s: 40 };
export const MN = { h: 'черви', d: 'буби', c: 'крести', s: 'пики' };
export const GOAL = 501;
const LOG_MAX = 40;

export const cs = c => c.slice(-1);
export const cr = c => c.slice(0, -1);
export const deck = () => SU.flatMap(s => RK.map(r => r + s));
const ALL = new Set(deck());
export const isCard = c => typeof c === 'string' && ALL.has(c);

export function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    // равномерное случайное число 0..i без перекоса
    const lim = Math.floor(0x100000000 / (i + 1)) * (i + 1);
    let x;
    do { x = crypto.getRandomValues(new Uint32Array(1))[0]; } while (x >= lim);
    const j = x % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
export const sortHand = h => h.slice().sort((a, b) => SU.indexOf(cs(a)) - SU.indexOf(cs(b)) || STR[cr(b)] - STR[cr(a)]);
export const marIn = h => SU.reduce((t, s) => t + (h.includes('K' + s) && h.includes('Q' + s) ? MAR[s] : 0), 0);
export const maxBid = h => 120 + marIn(h);
export const r5 = x => Math.round(x / 5) * 5;
const nm = (st, i) => st.players[i]?.nick || 'Игрок ' + (i + 1);
const ctxt = c => RN[cr(c)] + SYM[cs(c)];
function log(st, m) { st.log = (st.log || []).concat(m).slice(-LOG_MAX); }

export function newTable(nick, token) {
  return {
    v: 1, phase: 'lobby', players: [{ token, nick }], scores: [0, 0, 0],
    dealer: 0, deal: 1, history: [], log: [`${nick} создал(а) стол`], winners: []
  };
}

function newDeal(st) {
  const d = shuffle(deck());
  st.hands = [d.slice(0, 7), d.slice(7, 14), d.slice(14, 21)].map(sortHand);
  st.prikup = d.slice(21);
  const f = (st.dealer + 1) % 3;
  st.bid = { cur: 100, by: f, passed: [false, false, false], turn: (st.dealer + 2) % 3 };
  Object.assign(st, {
    phase: 'bid', declarer: null, contract: 0, trump: null, trick: [], taken: [0, 0, 0],
    marr: [0, 0, 0], tricks: [0, 0, 0], trickNo: 0, last: null, gave: [], turn: null, res: null
  });
  log(st, `Раздача ${st.deal}. Сдаёт ${nm(st, st.dealer)}. ${nm(st, f)} обязан(а) 100.`);
}

export function trickWinner(tr, trump) {
  let b = tr[0];
  for (const t of tr.slice(1)) {
    const a = t.c, x = b.c;
    if (cs(a) === cs(x) ? STR[cr(a)] > STR[cr(x)] : (trump && cs(a) === trump)) b = t;
  }
  return b.p;
}
export function legal(st, p) {
  const h = st.hands[p];
  if (!st.trick.length) return h.slice();
  const led = cs(st.trick[0].c);
  let f = h.filter(c => cs(c) === led);
  if (f.length) return f;
  if (st.trump) { f = h.filter(c => cs(c) === st.trump); if (f.length) return f; }
  return h.slice();
}
export const isMar = (st, p, c) => !st.trick.length && st.trickNo > 0 && (cr(c) === 'K' || cr(c) === 'Q') &&
  st.hands[p].includes((cr(c) === 'K' ? 'Q' : 'K') + cs(c));

function endDeal(st) {
  const d = st.declarer, tot = [0, 1, 2].map(i => st.taken[i] + st.marr[i]), made = tot[d] >= st.contract;
  const delta = [0, 1, 2].map(i => i === d ? (made ? st.contract : -st.contract) : r5(tot[i]));
  st.scores = st.scores.map((s, i) => s + delta[i]);
  st.history = (st.history || []).concat([delta]);
  st.res = { tot, delta, made };
  log(st, `${nm(st, d)} ${made ? 'сыграл(а)' : 'не сыграл(а)'}: ${tot[d]} из ${st.contract}`);
  const top = Math.max(...st.scores);
  if (top >= GOAL) {
    st.phase = 'over';
    st.winners = [0, 1, 2].filter(i => st.scores[i] === top);
    log(st, st.winners.length > 1 ? `Ничья: ${st.winners.map(i => nm(st, i)).join(' и ')}` : `Победа: ${nm(st, st.winners[0])}!`);
  } else st.phase = 'end';
}

const isInt = x => Number.isInteger(x);

// Действия: (state, seat, arg) → false, если ход недопустим. Меняют st на месте.
export const ACT = {
  start(st, p) {
    if (st.phase !== 'lobby' || st.players.length !== 3 || p < 0) return false;
    st.dealer = Math.floor(Math.random() * 3); newDeal(st);
  },
  leave(st, p) {
    if (st.phase !== 'lobby' || p <= 0) return false;
    const n = nm(st, p); st.players.splice(p, 1); log(st, `${n} встаёт из-за стола`);
  },
  bid(st, p, x) {
    const b = st.bid;
    if (st.phase !== 'bid' || p !== b.turn || !isInt(x)) return false;
    if (x) {
      if (x <= b.cur || x % 5 || x > maxBid(st.hands[p])) return false;
      b.cur = x; b.by = p; log(st, `${nm(st, p)}: ${x}`);
    } else { b.passed[p] = true; log(st, `${nm(st, p)}: пас`); }
    const alive = [0, 1, 2].filter(i => !b.passed[i]);
    if (alive.length === 1) {
      const d = alive[0];
      st.declarer = d; st.contract = b.cur; st.phase = 'prikup'; st.gave = [];
      st.hands[d] = sortHand(st.hands[d].concat(st.prikup));
      log(st, `Торговлю выиграл(а) ${nm(st, d)} на ${b.cur}. Прикуп: ${st.prikup.map(ctxt).join(' ')}`);
    } else { let n = (p + 1) % 3; while (b.passed[n]) n = (n + 1) % 3; b.turn = n; }
  },
  give(st, p, a) {
    if (!a || typeof a !== 'object') return false;
    const c = a.c, to = a.to;
    if (st.phase !== 'prikup' || p !== st.declarer || !isCard(c) || !st.hands[p].includes(c) ||
      !isInt(to) || to < 0 || to > 2 || to === p || st.gave.includes(to)) return false;
    st.hands[p] = st.hands[p].filter(x => x !== c);
    st.hands[to] = sortHand(st.hands[to].concat(c));
    st.gave.push(to);
    log(st, `${nm(st, p)} отдаёт карту игроку ${nm(st, to)}`);
  },
  go(st, p, x) {
    if (st.phase !== 'prikup' || p !== st.declarer || st.gave.length !== 2 || !isInt(x) ||
      x < st.bid.cur || x % 5 || x > Math.max(st.bid.cur, maxBid(st.hands[p]))) return false;
    st.contract = x; st.phase = 'play'; st.turn = p; st.trick = [];
    log(st, `${nm(st, p)} играет ${x}`);
  },
  play(st, p, c) {
    if (st.phase !== 'play' || st.turn !== p || !isCard(c) || !legal(st, p).includes(c)) return false;
    let note = '';
    if (isMar(st, p, c)) {
      st.trump = cs(c); st.marr[p] += MAR[cs(c)];
      note = ` — марьяж ${MN[cs(c)]} +${MAR[cs(c)]}, козырь ${SYM[cs(c)]}`;
    }
    st.hands[p] = st.hands[p].filter(x => x !== c);
    st.trick.push({ p, c });
    log(st, `${nm(st, p)}: ${ctxt(c)}${note}`);
    if (st.trick.length < 3) { st.turn = (p + 1) % 3; return; }
    const w = trickWinner(st.trick, st.trump), pts = st.trick.reduce((a, t) => a + PTS[cr(t.c)], 0);
    st.taken[w] += pts; st.tricks[w]++; st.last = { cards: st.trick, w };
    st.trick = []; st.trickNo++; st.turn = w;
    log(st, `Взятку берёт ${nm(st, w)} (${pts})`);
    if (st.trickNo === 8) endDeal(st);
  },
  next(st, p) {
    if (st.phase !== 'end' || p !== (st.dealer + 1) % 3) return false;
    st.dealer = (st.dealer + 1) % 3; st.deal++; newDeal(st);
  },
  newgame(st, p) {
    if (st.phase !== 'over' || p < 0) return false;
    st.scores = [0, 0, 0]; st.history = []; st.deal = 1; st.winners = [];
    st.dealer = Math.floor(Math.random() * 3);
    log(st, 'Новая партия'); newDeal(st);
  }
};

// Игрок садится за стол / возвращается на своё место. Возвращает номер места или -1 (зритель).
export function seatFor(st, token, nick, onlineSeats, takeSeat) {
  let i = st.players.findIndex(p => p.token === token);
  if (i >= 0) return i;
  if (st.phase === 'lobby' && st.players.length < 3) {
    st.players.push({ token, nick });
    log(st, `${nick} садится за стол`);
    return st.players.length - 1;
  }
  // Занять место игрока, который не в сети (например, друг сменил устройство)
  if (isInt(takeSeat) && takeSeat >= 0 && takeSeat < st.players.length && !onlineSeats[takeSeat]) {
    const old = st.players[takeSeat].nick;
    st.players[takeSeat].token = token;
    log(st, `${nick} занимает место игрока ${old}`);
    return takeSeat;
  }
  return -1;
}

// Что видит игрок p: только свои карты; прикуп закрыт во время торговли; чужих токенов нет.
export function viewFor(st, p, online) {
  const v = structuredClone(st);
  v.me = p;
  v.counts = (st.hands || []).map(h => h.length);
  if (st.hands) v.hands = st.hands.map((h, i) => (i === p ? h : []));
  if (st.phase === 'bid' || st.phase === 'lobby') v.prikup = null;
  v.players = st.players.map((x, i) => ({ nick: x.nick, online: !!online[i] }));
  return v;
}

// Применить действие к копии; вернуть новую копию или null, если ход недопустим.
export function apply(st, p, a, x) {
  if (typeof a !== 'string' || !Object.hasOwn(ACT, a)) return null;
  const n = structuredClone(st);
  if (ACT[a](n, p, x) === false) return null;
  return n;
}

export function cleanNick(s) {
  return String(s ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 20) || 'Гость';
}
