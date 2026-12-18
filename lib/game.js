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
const MAX_RATE = 30;          // нажатий в секунду: люди несколькими пальцами делают 12–20, автокликеры — 50+; при 16 упирались все и гонка превращалась в лотерею
const COUNTDOWN_MS = 5000;    // 5-4-3-2-1
// лимит времени зависит от цели: 60→30 с, 120→45 с, 200→65 с, 300→90 с (дальше — итоги по прогрессу)
function limitMs(goal) { return Math.min(180, Math.max(30, Math.round(goal / 4) + 15)) * 1000; }

const G = {
  id: '', phase: 'lobby', goal: 120, startAt: 0, endAt: 0, round: 0,
  players: new Map(),   // id -> player
  byToken: new Map(),   // token -> id
  finished: [],         // id по порядку финиша
};
const screens = new Set(), phones = new Map(); // res -> playerId
let ST = null, dirty = false, saving = false, live = false, stopped = false; // сохранение в базу — см. ниже
let rankV = 0, rankAt = -1, rankList = [], rankPos = new Map(); // кэш рейтинга — см. ranking()
const rid = n => crypto.randomBytes(n).toString('base64url');

function reset(keepPlayers) {
  G.id = rid(6); G.phase = 'lobby'; G.startAt = 0; G.endAt = 0; G.finished = []; G.round++;
  if (keepPlayers) for (const p of G.players.values()) { p.taps = 0; p.finishMs = 0; p.lastAt = 0; p.bucket = 0; p.at = 0; }
  rankV++;
  touch(true);
  if (!keepPlayers) { G.players.clear(); G.byToken.clear(); const bye = `data: ${JSON.stringify({ ph: 'gone', g: G.id })}\n\n`; for (const [res] of phones) { try { res.write(bye); res.end(); } catch {} } phones.clear(); }
}
reset(false); live = false; dirty = false; // стартовое пустое состояние — не «активность»

function now() { return Date.now(); }
function phase() {
  const t = now();
  if (G.phase === 'countdown' && t >= G.startAt) G.phase = 'race';
  if (G.phase === 'race' && (t - G.startAt > limitMs(G.goal) || (G.players.size && G.finished.length >= G.players.size))) finish();
  return G.phase;
}
function finish() { if (G.phase === 'results') return; G.phase = 'results'; G.endAt = now(); touch(true); }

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
  const p = { id, tok, name, color: COLORS[i % COLORS.length], car: i % 4, taps: 0, finishMs: 0, joinedAt: now(), lastAt: 0, bucket: 0 };
  G.players.set(id, p); G.byToken.set(tok, id); touch(true);
  return { ok: true, token: tok, me: pub(p) };
}

function tap(token, n, seq, sid) {
  const id = G.byToken.get(token); const p = id && G.players.get(id);
  if (!p) return { error: 'gone' };
  // идемпотентность: телефон повторяет пачку с тем же номером, если ответ потерялся — второй раз не засчитываем
  seq = Math.floor(+seq || 0); sid = String(sid || '').slice(0, 24);
  if (seq) { if (sid !== p.sid) { p.sid = sid; p.seq = 0; } if (seq <= p.seq) return { ok: true, taps: p.taps, seq: p.seq, dup: true }; p.seq = seq; }
  if (phase() !== 'race' || p.finishMs) return { ok: true, taps: p.taps, seq: p.seq || 0 };
  n = Math.max(0, Math.min(1000, Math.floor(+n || 0)));
  // анти-автокликер по ОБЩЕМУ времени гонки: всего не больше 8 + 32·секунд. Не зависит от того, как пачки
  // дошли по сети (задержка, пачки «комом») — честные нажатия никогда не отбрасываются, автокликер упирается.
  const t = now(), allowed = Math.floor(8 + Math.max(0, t - G.startAt) / 1000 * (MAX_RATE + 2));
  const ok = Math.max(0, Math.min(n, allowed - p.taps)); p.taps = Math.min(G.goal, p.taps + ok); if (ok) { p.at = t; rankV++; }
  if (p.taps >= G.goal && !p.finishMs) { p.finishMs = t - G.startAt; G.finished.push(p.id); phase(); touch(true); } else if (ok) touch();
  return { ok: true, taps: p.taps, seq: p.seq || 0 };
}

/* игрок сам выбирает машину и цвет, пока ждёт старта */
function style(token, car, color) {
  const id = G.byToken.get(token); const p = id && G.players.get(id);
  if (!p) return { error: 'gone' };
  if (G.phase !== 'lobby') return { error: 'Жарыс кезінде өзгертуге болмайды' };
  if (car !== undefined) p.car = Math.max(0, Math.min(3, Math.floor(+car) || 0));
  if (color && COLORS.includes(color)) p.color = color;
  touch(true); return { ok: true, me: pub(p) };
}

/* единый рейтинг для экрана и телефонов: финишировавшие — по времени, остальные — по нажатиям,
   при равенстве впереди тот, кто набрал это число раньше. Пересчитываем только при изменениях. */
function ranking() {
  if (rankAt === rankV) return rankList;
  rankList = [...G.players.values()].sort((a, b) =>
    (a.finishMs && b.finishMs) ? a.finishMs - b.finishMs :
    (a.finishMs || b.finishMs) ? (b.finishMs ? 1 : -1) :
    b.taps - a.taps || (a.at || 9e15) - (b.at || 9e15) || a.joinedAt - b.joinedAt);
  rankPos = new Map(rankList.map((p, i) => [p.id, i + 1])); rankAt = rankV;
  return rankList;
}
function place(p) { ranking(); return rankPos.get(p.id) || 0; }
const pub = p => ({ id: p.id, name: p.name, color: p.color, car: p.car });

function screenState(light) {
  const ph = phase(), t = now(), list = ranking();
  // light — для ТВ: в гонке хватает топ-20 (столько дорожек на экране), в итогах — топ-24, в лобби — 48 последних
  const sel = light && ph === 'race' ? list.slice(0, 40) : list; // лобби/итоги — все; в гонке — лидеры (сколько влезет на одну трассу)
  return {
    g: G.id, r: G.round, ph, goal: G.goal, lim: limitMs(G.goal), now: t, startAt: G.startAt, endAt: G.endAt, n: list.length, fin: G.finished.length,
    p: sel.map(p => [p.id, p.name, p.color, p.car, p.taps, p.finishMs]),
  };
}
function phoneState(id) {
  const p = G.players.get(id); const ph = phase();
  if (!p) return { ph: 'gone', g: G.id };
  const racing = ph === 'race' || ph === 'results';
  return { g: G.id, r: G.round, ph, now: now(), startAt: G.startAt, goal: G.goal, lim: limitMs(G.goal), taps: p.taps, fin: p.finishMs, place: racing ? place(p) : 0, n: G.players.size, me: pub(p),
    top: racing ? ranking().slice(0, 3).map(q => [q.name, q.color, q.car, q.taps, q.finishMs]) : [] };
}


/* ═══ сохранение в базу: перезапуск сервера (деплой) не стирает игру ═══
   Каждые 1.5 с, если что-то менялось, кладём снимок в store. Новый экземпляр после деплоя
   до первого реального запроса подтягивает свежий снимок из базы (старый экземпляр ещё работает),
   а старый после SIGTERM больше ничего не пишет. */
function touch(important) { dirty = true; live = true; rankV++; if (important) flush(); }
function snapshot() {
  return { v: 1, at: Date.now(), id: G.id, phase: G.phase, goal: G.goal, startAt: G.startAt, endAt: G.endAt, round: G.round, finished: G.finished,
    players: [...G.players.values()].map(p => [p.id, p.tok, p.name, p.color, p.car, p.taps, p.finishMs, p.joinedAt]) };
}
function restore(x) {
  if (!x || x.v !== 1 || Date.now() - x.at > 6 * 3600e3) return false; // старше 6 часов — это уже другой вечер
  G.id = x.id; G.phase = x.phase; G.goal = x.goal; G.startAt = x.startAt; G.endAt = x.endAt; G.round = x.round; G.finished = x.finished || [];
  G.players.clear(); G.byToken.clear();
  for (const [id, tok, name, color, car, taps, finishMs, joinedAt] of x.players || []) {
    G.players.set(id, { id, tok, name, color, car, taps, finishMs, joinedAt, lastAt: 0, bucket: 0, at: 0 }); if (tok) G.byToken.set(tok, id);
  }
  rankV++; return true;
}
async function flush() {
  if (!ST || stopped || saving || !dirty) return;
  saving = true; dirty = false;
  try { await ST.set('game:state', snapshot()); } catch (e) { dirty = true; console.error('game: save failed', e.message); }
  saving = false;
}
async function attach(store) {
  ST = store;
  if (restore(store.get('game:state'))) console.log('game: restored', G.players.size, 'players, phase', G.phase);
  setInterval(flush, 1500).unref();
  // пока этот экземпляр не получил ни одного запроса — подхватываем изменения старого экземпляра из базы
  const pull = setInterval(async () => {
    if (live || !store.pool || !store.pool()) return clearInterval(pull);
    try { const r = await store.pool().query("select v from lb_kv where k = 'game:state'"); if (!live && r.rows[0]) restore(typeof r.rows[0].v === 'string' ? JSON.parse(r.rows[0].v) : r.rows[0].v); } catch {}
  }, 2000); pull.unref();
  process.once('SIGTERM', () => { stopped = true; });
}
/* SSE */
function sse(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 1500\n\n');
}
function streamScreen(req, res) { live = true; sse(res); screens.add(res); res.write(`data: ${JSON.stringify(screenState(true))}\n\n`); req.on('close', () => screens.delete(res)); }
function streamPhone(req, res, token) {
  live = true; const id = G.byToken.get(token); sse(res);
  if (!id) { res.write(`data: ${JSON.stringify({ ph: 'gone', g: G.id })}\n\n`); return res.end(); }
  phones.set(res, id); res.write(`data: ${JSON.stringify(phoneState(id))}\n\n`); req.on('close', () => phones.delete(res));
}
/* рассылка: экранам — только если что-то изменилось (или раз в 2 с как «я жив»), в гонке ~8 раз/с;
   телефонам — 5 раз/с в гонке, раз в секунду в остальное время */
let tickN = 0, lastScr = '', lastScrAt = 0;
setInterval(() => {
  tickN++;
  const fast = G.phase === 'race' || G.phase === 'countdown', t = Date.now();
  if (screens.size && (fast ? tickN % 2 === 0 : tickN % 3 === 0)) {
    const st = screenState(true), body = JSON.stringify({ ...st, now: 0 });
    if (body !== lastScr || t - lastScrAt > 2000) { lastScr = body; lastScrAt = t; const s = `data: ${JSON.stringify(st)}\n\n`; for (const r of screens) r.write(s); }
  }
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
  touch(true);
  if (action === 'start') return start(body.goal);
  if (action === 'stop') { if (G.phase === 'race' || G.phase === 'countdown') finish(); return { ok: true }; }
  if (action === 'again') { reset(true); return { ok: true }; }
  if (action === 'new') { reset(false); return { ok: true }; }
  if (action === 'goal') { if (G.phase === 'race' || G.phase === 'countdown') return { error: 'Во время гонки цель менять нельзя' }; G.goal = Math.max(20, Math.min(1000, Math.round(+body.goal) || G.goal)); return { ok: true }; }
  if (action === 'kick') { const p = G.players.get(body.id); if (p) { G.players.delete(p.id); for (const [t, i] of G.byToken) if (i === p.id) G.byToken.delete(t); G.finished = G.finished.filter(x => x !== p.id); } return { ok: true }; }
  return { error: 'unknown action' };
}
function adminState() { const s = screenState(); return { ...s, screens: screens.size, phones: phones.size }; }

function pollPhone(token) { live = true; const id = G.byToken.get(token); return id ? phoneState(id) : { ph: 'gone', g: G.id }; }
function pollScreen() { live = true; return screenState(true); }
module.exports = { attach, pollPhone, pollScreen, COLORS, style, join, tap, streamScreen, streamPhone, admin, adminState, screenState };
