// «Что продаёт»: связываем оценённые ИИ звонки со сделками и заказами, раз в неделю учимся на продающих разговорах.
// Звонок → сделка: по CRM-привязке звонка (сделка / лид → его сделки / контакт → его сделки), иначе по телефону клиента.
// Итог звонка: «продажа» — по сделке оформлен заказ (как на лидерборде) в течение 7 дней после звонка;
// «без продажи» — 7 дней прошло, заказа нет; «ждём» — 7 дней ещё не прошло.
// Плейбук (продающие фразы, ответы на возражения, закрытие, чего избегать) подмешивается в оценку,
// и рекомендации ИИ строятся на том, что реально продаёт у ваших менеджеров.
const store = require('./store');
const wh = require('./warehouse');
const ai = require('./ai');
const C = require('./calc');

const WINDOW = 7;          // дней после звонка, за которые заказ засчитывается звонку
const LOOKBACK = 60;       // за сколько дней берём звонки для обучения
const MIN_SALES = 30;      // меньше продающих разговоров — выводы ненадёжны, плейбук не строим
const MIN_SECTOR = 25;     // от стольких продаж в секторе — у сектора свой плейбук
let ctxFn = null, deps = null;
const setCtx = (fn, d) => { ctxFn = fn; deps = d; };

/* ===== звонок → сделки ===== */
let IDX = null, idxAt = 0;
function index() {
  if (IDX && Date.now() - idxAt < 10 * 6e4) return IDX;
  const byLead = new Map(), byContact = new Map(), byPhone = new Map();
  const push = (m, k, v) => { if (!k) return; const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
  for (const d of wh.all('deal')) { push(byLead, d.lead, d); push(byContact, d.contact, d); }
  for (const c of wh.all('contact')) for (const p of c.ph || []) push(byPhone, p, c.id);
  IDX = { byLead, byContact, byPhone }; idxAt = Date.now(); return IDX;
}
function dealsOf(call) {
  const I = index(), out = new Map(), add = a => (a || []).forEach(d => out.set(d.id, d));
  const et = String(call.et || '').toUpperCase();
  if (et === 'DEAL') { const d = wh.byId('deal', call.eid); if (d) add([d]); }
  else if (et === 'LEAD') add(I.byLead.get(call.eid));
  else if (et === 'CONTACT') add(I.byContact.get(call.eid));
  if (!out.size) { const p = String(call.ph || '').replace(/\D/g, '').slice(-10); if (p.length === 10) (I.byPhone.get(p) || []).forEach(cid => add(I.byContact.get(cid))); }
  return [...out.values()];
}
// итог звонка: sale | no | wait | old (нет сделки или заказ был раньше — сервисный звонок, в обучение не идёт)
function outcomeOf(call, today) {
  const ds = dealsOf(call), lim = C.addDays(call.d, WINDOW);
  const sale = ds.filter(d => d.od && d.od >= call.d && d.od <= lim).sort((a, b) => (a.od < b.od ? -1 : 1))[0];
  if (sale) return { o: 'sale', deal: sale.id, sum: sale.sum, od: sale.od };
  if (!ds.length) return { o: 'old' }; // звонок не связан ни с одной сделкой — в статистику не берём
  if (ds.length && ds.every(d => d.od && d.od < call.d)) return { o: 'old' };
  return today > lim ? { o: 'no', deal: ds[0] ? ds[0].id : '' } : { o: 'wait', deal: ds[0] ? ds[0].id : '' };
}

/* ===== статистика: какая оценка и какие критерии связаны с продажей ===== */
function dataset(RES, today) {
  const from = C.addDays(today, -LOOKBACK), rows = [];
  for (const x of RES.values()) {
    if (x.skip || x.pending || x.score == null || !x.d || x.d < from) continue;
    const c = wh.byId('call', x.id); if (!c) continue;
    const oc = outcomeOf(c, today); if (oc.o === 'old') continue;
    rows.push({ x, c, oc });
  }
  return rows;
}
function stats(RES, today, allowed = () => true) {
  const rows = dataset(RES, today).filter(r => allowed(r.c.uid));
  const done = rows.filter(r => r.oc.o !== 'wait'), sale = done.filter(r => r.oc.o === 'sale');
  const B = [[85, 101, '85–100'], [70, 85, '70–84'], [50, 70, '50–69'], [0, 50, '0–49']].map(([a, b, name]) => {
    const g = done.filter(r => r.x.score >= a && r.x.score < b); const s = g.filter(r => r.oc.o === 'sale').length;
    return { name, n: g.length, sales: s, conv: g.length ? Math.round(s / g.length * 100) : null };
  });
  const cr = {};
  for (const r of done) for (const k of r.x.criteria || []) { const z = cr[k.name] || (cr[k.name] = { s: [0, 0], n: [0, 0] }); const t = r.oc.o === 'sale' ? z.s : z.n; t[0] += +k.score || 0; t[1]++; }
  const criteria = Object.entries(cr).map(([name, z]) => ({ name, sale: z.s[1] ? Math.round(z.s[0] / z.s[1] * 10) / 10 : null, no: z.n[1] ? Math.round(z.n[0] / z.n[1] * 10) / 10 : null }))
    .map(k => ({ ...k, gap: k.sale != null && k.no != null ? Math.round((k.sale - k.no) * 10) / 10 : null })).sort((a, b) => (b.gap ?? -99) - (a.gap ?? -99));
  return { total: rows.length, done: done.length, sales: sale.length, wait: rows.length - done.length, conv: done.length ? Math.round(sale.length / done.length * 100) : null, buckets: B, criteria, minSales: MIN_SALES };
}

/* ===== обучение: раз в неделю ===== */
const TOOL = {
  name: 'sales_playbook', description: 'Сохранить выводы: что в разговорах приводит к продаже',
  input_schema: { type: 'object', required: ['insight', 'winning_phrases', 'objections', 'closing', 'avoid'], properties: {
    insight: { type: 'string', description: '1–2 сөйлем: сатқан әңгімелердің сатпағандардан басты айырмашылығы' },
    winning_phrases: { type: 'array', items: { type: 'string' }, description: 'Сатқан әңгімелердегі менеджерлердің нақты фразалары (5–8)' },
    objections: { type: 'array', items: { type: 'object', required: ['objection', 'answer'], properties: { objection: { type: 'string' }, answer: { type: 'string' } } }, description: 'Жиі қарсылық және сатуға әкелген жауап (3–6)' },
    closing: { type: 'array', items: { type: 'string' }, description: 'Әңгімені тапсырысқа қалай жапқан (2–4)' },
    avoid: { type: 'array', items: { type: 'string' }, description: 'Сатпаған әңгімелерде жиі кездесетін қателер (3–5)' },
  } },
};
const brief = r => `${r.x.score} балл · ${r.x.summary || ''}${(r.x.strengths || []).length ? ' | жақсы: ' + r.x.strengths.join('; ') : ''}${(r.x.mistakes || []).length ? ' | қате: ' + r.x.mistakes.join('; ') : ''}`.slice(0, 600);
async function mgrLines(id, mgr) {
  const tr = await deps.transcript(id).catch(() => null);
  return (tr || []).filter(l => l.sp === mgr).map(l => l.t).join(' / ').slice(0, 1200);
}
async function learnGroup(rows, label) {
  const sale = rows.filter(r => r.oc.o === 'sale').sort((a, b) => b.x.score - a.x.score), no = rows.filter(r => r.oc.o === 'no');
  // продающие: 12 лучших с репликами менеджера (сами слова, что сработали) + краткие разборы; непродающие — только краткие разборы
  const top = sale.slice(0, 12), lines = [];
  for (const r of top) lines.push(`• [САТТЫ, ${r.oc.sum ? Math.round(r.oc.sum) + ' ₸' : ''}] ${brief(r)}\n  Менеджер сөздері: ${await mgrLines(r.x.id, r.x.mgr)}`);
  sale.slice(12, 40).forEach(r => lines.push(`• [САТТЫ] ${brief(r)}`));
  no.sort(() => Math.random() - .5).slice(0, 30).forEach(r => lines.push(`• [САТПАДЫ] ${brief(r)}`));
  const sys = `Сен — сату бөлімінің тәжірибелі басшысысың. Төменде ${label} менеджерлерінің телефон әңгімелері: қайсысы тапсырысқа әкелді (САТТЫ), қайсысы әкелмеді (САТПАДЫ).
Салыстырып, НАҚ ОСЫ компанияда сатуға не әкелетінін анықта. Фразалар — менеджерлердің нақты сөздерінен алынсын (әдеби түзетуге болады), ойдан шығарма.
Барлығын ҚАЗАҚ тілінде, қысқа әрі нақты жаз. Нәтижені sales_playbook құралымен сақта.`;
  const ask = lines.join('\n').slice(0, 45000) + '\n\nsales_playbook құралын шақырып, қорытындыны сақта.';
  for (let i = 0; i < 2; i++) {
    const res = await ai.callClaude({ model: ai.MODEL(), max_tokens: 2500, system: sys, tools: [TOOL], tool_choice: { type: 'auto' }, messages: [{ role: 'user', content: ask }] });
    const t = (res.content || []).find(c => c.type === 'tool_use' && c.name === 'sales_playbook');
    if (t) return { ...t.input, sales: sale.length, no: no.length };
  }
  throw new Error('AI не вернул выводы');
}
const st = { running: false, lastError: '' };
async function learn(RES, force) {
  if (st.running || !ctxFn || !ai.configured()) return null;
  const cx = ctxFn(), today = C.todayKey(cx.settings.tz), prev = store.get('cai:playbook');
  if (!force && prev && Date.now() - prev.at < 7 * 864e5) return prev;
  const rows = dataset(RES, today).filter(r => r.oc.o !== 'wait');
  const sales = rows.filter(r => r.oc.o === 'sale').length;
  if (sales < MIN_SALES) { st.lastError = `Мало продающих разговоров для выводов: ${sales} из ${MIN_SALES}`; return prev || null; }
  st.running = true;
  try {
    const secOf = C.sectorMap(cx), secName = Object.fromEntries((cx.deps || []).map(d => [String(d.id), d.name]));
    const out = { at: Date.now(), all: await learnGroup(rows, 'компания'), sectors: {} };
    const bySec = {}; rows.forEach(r => { const s = secOf[r.c.uid]; if (s) (bySec[s] = bySec[s] || []).push(r); });
    for (const [s, g] of Object.entries(bySec)) if (g.filter(r => r.oc.o === 'sale').length >= MIN_SECTOR) {
      try { out.sectors[s] = { name: secName[s] || s, ...(await learnGroup(g, `«${secName[s] || s}» секторы`)) }; } catch (e) { console.error('wins sector', s, e.message); }
    }
    await store.set('cai:playbook', out); st.lastError = ''; return out;
  } catch (e) { st.lastError = e.message; throw e; } finally { st.running = false; }
}
// текст для промпта оценки: что продаёт в секторе этого менеджера (или в компании)
function promptFor(uid) {
  const pb = store.get('cai:playbook'); if (!pb || !ctxFn) return '';
  const s = C.sectorMap(ctxFn())[uid], p = (s && pb.sectors && pb.sectors[s]) || pb.all; if (!p) return '';
  return `\nБІЗДІҢ КОМПАНИЯДА САТУҒА ӘКЕЛЕТІН ТӘСІЛДЕР (нақты сатқан әңгімелерден):
${p.insight}
Сататын фразалар: ${(p.winning_phrases || []).slice(0, 8).join(' | ')}
Қарсылыққа жауап: ${(p.objections || []).slice(0, 6).map(o => `«${o.objection}» → «${o.answer}»`).join(' | ')}
Жабу: ${(p.closing || []).join(' | ')}
Болдырмау: ${(p.avoid || []).join(' | ')}
recommendations осы тәсілдерге сүйеніп, дайын фраза түрінде берілсін.\n`;
}
const status = () => ({ running: st.running, lastError: st.lastError, playbook: store.get('cai:playbook') || null });
module.exports = { setCtx, outcomeOf, stats, learn, promptFor, status, WINDOW };
