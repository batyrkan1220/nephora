// «Учёт лидов» (/lead): количество лидов по сотрудникам за день и период, продажи команды, история изменений.
// Хранение — в общей базе (store): по месяцам 'lead:d:YYYY-MM' (дни), 'lead:log:YYYY-MM' (история), 'lead:teams' (составы).
// Live: каждое изменение сразу рассылается всем открытым страницам (SSE).
const TEAMS = [
  { id: 'gold', name: 'Голд', rop: 'Жібек', c: '#c28a00', m: ['Жібек', 'Бақдәулет', 'Медет', 'Әбіш', 'Асель', 'Мади', 'Бакберген', 'Азамат', 'Жансая', 'Сапар', 'Жасик', 'Зарина', 'Анас', 'Айида'] },
  { id: 'hunter', name: 'Хантер', rop: 'Азиз', c: '#1f8a5b', m: ['Азиз', 'Анелия Бакир', 'Батырхан', 'Айкуним', 'Ердаулет', 'Инкар', 'Ерден', 'Нуржан'] },
  { id: 'wolves', name: 'Волки', rop: 'Маке', c: '#4a67d6', m: ['Маке', 'Айжан', 'Шахмурат', 'Еркебулан', 'Нурасыл', 'Диана', 'Балнур', 'Акерке', 'Димаш', 'Аслан'] },
];
let store = null;
const clients = new Set();
const DAY = /^\d{4}-\d{2}-\d{2}$/, MON = /^\d{4}-\d{2}$/;
const dayId = o => o.day + '_' + o.t + (o.p > 1 ? '_' + o.p : '');
const months = () => store.get('lead:months') || [];
const daysOf = m => store.get('lead:d:' + m) || {};
const logOf = m => store.get('lead:log:' + m) || [];
const teams = () => store.get('lead:teams') || {};
const members = tid => teams()[tid] || TEAMS.find(t => t.id === tid).m;

function attach(s) { store = s; }

function state(m) {
  let days = {};
  if (m === 'all') for (const k of months()) Object.assign(days, daysOf(k));
  else if (MON.test(m || '')) days = daysOf(m);
  return { teams: Object.fromEntries(TEAMS.map(t => [t.id, members(t.id)])), days, cfg: TEAMS };
}

function log(scope) {
  if (scope === 'all') { const out = []; for (const k of months().slice().reverse()) { out.push(...logOf(k)); if (out.length >= 300) break; } return out.sort((a, b) => b.at - a.at).slice(0, 300); }
  if (DAY.test(scope || '')) return logOf(scope.slice(0, 7)).filter(e => e.day === scope).sort((a, b) => b.at - a.at);
  if (MON.test(scope || '')) return logOf(scope).slice().sort((a, b) => b.at - a.at);
  return [];
}

// одно изменение: {day, t, p, k: 'v'|'s'|'add'|'del', n, to, from, at}
let chain = Promise.resolve();
function apply(op, user) { const r = chain.then(() => apply_(op, user)); chain = r.catch(() => {}); return r; }
async function apply_(op, user) {
  const o = op || {}, by = (user && user.name) || '—';
  if (!DAY.test(o.day || '') || !TEAMS.some(t => t.id === o.t)) throw new Error('Неверные данные');
  const n = String(o.n || '').trim().slice(0, 40), k = o.k;
  if (!n) throw new Error('Нет имени');
  const m = o.day.slice(0, 7), now = Date.now();
  if (!months().includes(m)) await store.set('lead:months', [...months(), m].sort());
  const L = logOf(m).slice();
  let entry;
  if (k === 'add' || k === 'del') {
    const cur = members(o.t), has = cur.includes(n);
    if (n.startsWith('_') || (k === 'add') === has) return { ok: true, noop: true };
    const next = k === 'add' ? [...cur, n] : cur.filter(x => x !== n);
    await store.set('lead:teams', { ...teams(), [o.t]: next });
    entry = { id: now.toString(36) + Math.random().toString(36).slice(2, 7), at: now, by, day: o.day, t: o.t, p: 0, k, n };
    L.push(entry);
  } else if (k === 'v' || k === 's') {
    const p = Math.min(3, Math.max(1, +o.p || 1)), to = Math.max(0, Math.min(1e5, Math.round(+o.to) || 0));
    const D = { ...daysOf(m) }, id = dayId({ day: o.day, t: o.t, p }), doc = D[id] || { v: {}, s: {}, date: o.day, team: o.t, p };
    const cur = (doc[k] || {})[n] || 0;
    if (cur === to) return { ok: true, noop: true };
    // старое неотправленное (больше 2 минут) не затирает то, что уже изменили другие
    if (o.at && now - o.at > 12e4 && o.from != null && cur !== +o.from) {
      entry = { id: now.toString(36) + Math.random().toString(36).slice(2, 7), at: now, by, day: o.day, t: o.t, p, k, n, from: cur, to, skip: 1 };
      L.push(entry); await store.set('lead:log:' + m, L); broadcast({ type: 'log', entry }); return { ok: true, skipped: true, entry };
    }
    D[id] = { ...doc, [k]: { ...(doc[k] || {}), [n]: to } };
    await store.set('lead:d:' + m, D);
    // несколько быстрых «+» подряд от одного человека — одна запись в истории
    const last = L[L.length - 1];
    if (last && !last.skip && last.by === by && last.day === o.day && last.t === o.t && last.p === p && last.k === k && last.n === n && now - last.at < 8000) {
      entry = L[L.length - 1] = { ...last, to, at: now };
    } else { entry = { id: now.toString(36) + Math.random().toString(36).slice(2, 7), at: now, by, day: o.day, t: o.t, p, k, n, from: cur, to }; L.push(entry); }
    broadcast({ type: 'day', id, doc: D[id] });
  } else throw new Error('Неверное действие');
  if (L.length > 20000) L.splice(0, L.length - 20000);
  await store.set('lead:log:' + m, L);
  if (k === 'add' || k === 'del') broadcast({ type: 'teams', teams: Object.fromEntries(TEAMS.map(t => [t.id, members(t.id)])) });
  broadcast({ type: 'log', entry });
  return { ok: true, entry };
}

function broadcast(msg) { const s = 'data: ' + JSON.stringify(msg) + '\n\n'; for (const r of clients) { try { r.write(s); } catch (e) { clients.delete(r); } } }
function stream(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\ndata: {"type":"hello"}\n\n'); clients.add(res);
  req.on('close', () => clients.delete(res));
}
setInterval(() => { for (const r of clients) { try { r.write(': ping\n\n'); } catch (e) { clients.delete(r); } } }, 20000).unref();

module.exports = { attach, state, log, apply, stream, TEAMS };
