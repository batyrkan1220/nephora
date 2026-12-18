'use strict';
/* «Жарыс» — кликер-гонка для корпоратива.
   Экран (/game) показывает QR, игроки заходят с телефонов (/g), админ (/game/admin) жмёт «Старт» →
   отсчёт 5-4-3-2-1 → кто быстрее нажмёт GOAL раз, тот первым приезжает к финишу.
   Всё хранится в памяти процесса (игра живёт минуты, база не нужна).
   Транспорт: SSE вниз (экран — полное состояние 10 раз/с, телефон — только своё 5 раз/с) и
   короткие POST вверх (телефон шлёт накопленные нажатия пачкой раз в ~250 мс). */
const crypto = require('crypto');

const COLORS = ['#FF3B6B', '#FFD23F', '#3DDC97', '#3BA7FF', '#B66DFF', '#FF8A3D', '#29E3E3', '#FF6FD8', '#9BE15D', '#F2F2F2', '#FF5252', '#7C8CFF'];
const MAX_PLAYERS = 200;
const MAX_RATE = 16;          // нажатий в секунду — больше человек пальцами не делает; защита от автокликеров
const COUNTDOWN_MS = 5000;    // 5-4-3-2-1
const RACE_LIMIT_MS = 90e3;   // гонка не дольше 90 с, дальше — итоги по прогрессу

const G = {
  id: '', phase: 'lobby', goal: 120, startAt: 0, endAt: 0, round: 0,
  players: new Map(),   // id -> player
  byToken: new Map(),   // token -> id
  finished: [],         // id по порядку финиша
};
const screens = new Set(), phones = new Map(); // res -> playerId
const rid = n => crypto.randomBytes(n).toString('base64url');

function reset(keepPlayers) {
  G.id = rid(6); G.phase = 'lobby'; G.startAt = 0; G.endAt = 0; G.finished = []; G.round++;
  if (keepPlayers) for (const p of G.players.values()) { p.taps = 0; p.finishMs = 0; p.lastAt = 0; p.bucket = 0; }
  else { G.players.clear(); G.byToken.clear(); const bye = `data: ${JSON.stringify({ ph: 'gone', g: G.id })}\n\n`; for (const [res] of phones) { try { res.write(bye); res.end(); } catch {} } phones.clear(); }
}
reset(false);

function now() { return Date.now(); }
function phase() {
  const t = now();
  if (G.phase === 'countdown' && t >= G.startAt) G.phase = 'race';
  if (G.phase === 'race' && (t - G.startAt > RACE_LIMIT_MS || (G.players.size && G.finished.length >= G.players.size))) finish();
  return G.phase;
}
function finish() { if (G.phase === 'results') return; G.phase = 'results'; G.endAt = now(); }

function cleanName(s) { return String(s || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 22); }

function join(name, token) {
  // повторный вход с того же телефона (обновил страницу) — тот же игрок
  if (token && G.byToken.has(token)) { const p = G.players.get(G.byToken.get(token)); if (p) { if (name) p.name = cleanName(name) || p.name; return { ok: true, token, me: pub(p) }; } }
  name = cleanName(name);
  if (!name) return { error: 'Атыңызды жазыңыз' };
  if (G.phase !== 'lobby') return { error: 'Жарыс басталып кетті. Келесі айналымды күтіңіз' };
  if (G.players.size >= MAX_PLAYERS) return { error: 'Орын жоқ — қатысушылар саны толды' };
  // одинаковые имена различаем номером
  let base = name, k = 2; const taken = new Set([...G.players.values()].map(p => p.name.toLowerCase()));
  while (taken.has(name.toLowerCase())) name = `${base} ${k++}`;
  const id = rid(5), tok = rid(18), i = G.players.size;
  const p = { id, name, color: COLORS[i % COLORS.length], car: i % 4, taps: 0, finishMs: 0, joinedAt: now(), lastAt: 0, bucket: 0 };
  G.players.set(id, p); G.byToken.set(tok, id);
  return { ok: true, token: tok, me: pub(p) };
}

function tap(token, n) {
  const id = G.byToken.get(token); const p = id && G.players.get(id);
  if (!p) return { error: 'gone' };
  if (phase() !== 'race' || p.finishMs) return { ok: true, taps: p.taps };
  n = Math.max(0, Math.min(40, Math.floor(+n || 0)));
  // «ведро» нажатий: пополняется со скоростью MAX_RATE/с, запас на 1.2 с — честный палец не упирается, автокликер — да
  const t = now(); if (!p.lastAt) { p.lastAt = Math.max(G.startAt, t - 400); p.bucket = 6; }
  p.bucket = Math.min(MAX_RATE * 1.2, p.bucket + (t - p.lastAt) / 1000 * MAX_RATE); p.lastAt = t;
  const ok = Math.min(n, Math.floor(p.bucket)); p.bucket -= ok; p.taps = Math.min(G.goal, p.taps + ok);
  if (p.taps >= G.goal && !p.finishMs) { p.finishMs = t - G.startAt; G.finished.push(p.id); phase(); }
  return { ok: true, taps: p.taps };
}

/* игрок сам выбирает машину и цвет, пока ждёт старта */
function style(token, car, color) {
  const id = G.byToken.get(token); const p = id && G.players.get(id);
  if (!p) return { error: 'gone' };
  if (G.phase !== 'lobby') return { error: 'Жарыс кезінде өзгертуге болмайды' };
  if (car !== undefined) p.car = Math.max(0, Math.min(3, Math.floor(+car) || 0));
  if (color && COLORS.includes(color)) p.color = color;
  return { ok: true, me: pub(p) };
}

function place(p) {
  if (p.finishMs) return G.finished.indexOf(p.id) + 1;
  let k = G.finished.length + 1; for (const q of G.players.values()) if (!q.finishMs && q.taps > p.taps) k++;
  return k;
}
const pub = p => ({ id: p.id, name: p.name, color: p.color, car: p.car });

function screenState() {
  const ph = phase(), t = now(), list = [...G.players.values()];
  list.sort((a, b) => (a.finishMs && b.finishMs) ? a.finishMs - b.finishMs : (b.finishMs ? 1 : 0) - (a.finishMs ? 1 : 0) || b.taps - a.taps || a.joinedAt - b.joinedAt);
  return {
    g: G.id, r: G.round, ph, goal: G.goal, now: t, startAt: G.startAt, endAt: G.endAt, n: list.length, fin: G.finished.length,
    p: list.map(p => [p.id, p.name, p.color, p.car, p.taps, p.finishMs]),
  };
}
function phoneState(id) {
  const p = G.players.get(id); const ph = phase();
  if (!p) return { ph: 'gone', g: G.id };
  return { g: G.id, r: G.round, ph, now: now(), startAt: G.startAt, goal: G.goal, taps: p.taps, fin: p.finishMs, place: (ph === 'race' || ph === 'results') ? place(p) : 0, n: G.players.size, me: pub(p) };
}

/* SSE */
function sse(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 1500\n\n');
}
function streamScreen(req, res) { sse(res); screens.add(res); res.write(`data: ${JSON.stringify(screenState())}\n\n`); req.on('close', () => screens.delete(res)); }
function streamPhone(req, res, token) {
  const id = G.byToken.get(token); sse(res);
  if (!id) { res.write(`data: ${JSON.stringify({ ph: 'gone', g: G.id })}\n\n`); return res.end(); }
  phones.set(res, id); res.write(`data: ${JSON.stringify(phoneState(id))}\n\n`); req.on('close', () => phones.delete(res));
}
let tickN = 0;
setInterval(() => {
  tickN++;
  const fast = G.phase === 'race' || G.phase === 'countdown';
  if (screens.size && (fast || tickN % 5 === 0)) { const s = `data: ${JSON.stringify(screenState())}\n\n`; for (const r of screens) r.write(s); }
  if (phones.size && (fast ? tickN % 2 === 0 : tickN % 10 === 0)) for (const [r, id] of phones) r.write(`data: ${JSON.stringify(phoneState(id))}\n\n`);
  if (tickN % 150 === 0) { for (const r of screens) r.write(': ping\n\n'); }
}, 100).unref();

/* админ */
function start(goal) {
  if (goal) G.goal = Math.max(20, Math.min(1000, Math.round(+goal) || G.goal));
  if (G.phase === 'race' || G.phase === 'countdown') return { error: 'Жарыс жүріп жатыр' };
  if (G.phase === 'results') reset(true);
  if (!G.players.size) return { error: 'Әлі ешкім қосылған жоқ' };
  G.phase = 'countdown'; G.startAt = now() + COUNTDOWN_MS; G.finished = [];
  return { ok: true };
}
function admin(action, body) {
  if (action === 'start') return start(body.goal);
  if (action === 'stop') { if (G.phase === 'race' || G.phase === 'countdown') finish(); return { ok: true }; }
  if (action === 'again') { reset(true); return { ok: true }; }
  if (action === 'new') { reset(false); return { ok: true }; }
  if (action === 'goal') { G.goal = Math.max(20, Math.min(1000, Math.round(+body.goal) || G.goal)); return { ok: true }; }
  if (action === 'kick') { const p = G.players.get(body.id); if (p) { G.players.delete(p.id); for (const [t, i] of G.byToken) if (i === p.id) G.byToken.delete(t); G.finished = G.finished.filter(x => x !== p.id); } return { ok: true }; }
  return { error: 'unknown action' };
}
function adminState() { const s = screenState(); return { ...s, screens: screens.size, phones: phones.size }; }

module.exports = { COLORS, style, join, tap, streamScreen, streamPhone, admin, adminState, screenState };
