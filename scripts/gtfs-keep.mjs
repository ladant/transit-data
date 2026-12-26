// Dopravce zveřejní řád, který začíná až za pár dní, a letošní tím přepíše (Bratislava 21. 12. 2026: MHD v aplikaci do Nového roku zmizela, P44).
// Proto se poslední platný soubor každého zdroje schovává (data/cache/posledni/, v Actions mezi běhy v cache) a do začátku nového řádu se z obou
// složí jeden zip: starý platí do předchozího dne, nový od svého začátku. Hotový zip leží v data/cache/<zdroj>.zip, takže ho stejně vezmou tabule i hledání.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { unzipSync, strFromU8, strToU8, Zip, ZipDeflate, Unzip, UnzipInflate } from 'fflate';
import { csvRows, table } from './build-timetable.mjs';
import { addDays, dayDiff } from '../proxy/timetable/gtfs-time.js';

const KEEP_MAX = 60e6; // větší zdroje (De Lijn, TEC, celostátní JDF) vycházejí denně s dnešním dnem a schovávat je by stálo stovky MB
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const name = (f) => f.split('/').pop();
const texts = (buf, want) => Object.fromEntries(Object.entries(unzipSync(new Uint8Array(buf), { filter: (f) => want(name(f.name)) })).map(([n, d]) => [name(n), strFromU8(d).replace(/^\ufeff/, '')]));

// { first, last }: od kdy do kdy zdroj platí. calendar.txt podle začátku platnosti (dopravce jen ve všední dny platí i v sobotu), jinak podle vyjmenovaných dnů.
export function validity(files) {
  let first = null, last = null;
  const add = (a, b) => { if (first === null || a < first) first = a; if (last === null || b > last) last = b; };
  for (const c of table(files['calendar.txt'], ['start_date', 'end_date', ...DAYS])) if (DAYS.some((d) => c[d] === '1')) add(c.start_date, c.end_date);
  for (const e of table(files['calendar_dates.txt'], ['date', 'exception_type'])) if (e.exception_type === '1') add(e.date, e.date);
  return { first, last, listed: !files['calendar.txt'] || ![...table(files['calendar.txt'], ['service_id'])].length };
}
export const validityOf = (buf) => validity(texts(buf, (n) => n === 'calendar.txt' || n === 'calendar_dates.txt'));

// Hlásit, že řád ještě neplatí? U zdroje jen s vyjmenovanými dny může být první den i pondělí po víkendu, proto až od pěti dnů.
export const startsLater = ({ first, listed }, today) => first !== null && first > today && (!listed || dayDiff(today, first) >= 5);

const quote = (v) => (/[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
const metres = (a, b) => Math.hypot((a.stop_lat - b.stop_lat) * 111320, (a.stop_lon - b.stop_lon) * 111320 * Math.cos((a.stop_lat * Math.PI) / 180));

// řádky souboru ze zipu jeden po druhém (stop_times.txt se jako jeden řetězec nemusí vejít)
function eachRow(buf, file, onHead, onRow) {
  const dec = new TextDecoder();
  let rest = '', head = false;
  const line = (l) => {
    if (!l) return;
    const cells = l.includes('"') ? csvRows(l).next().value ?? [] : l.split(',');
    if (head) onRow(cells); else { head = true; onHead(cells.map((h) => h.replace(/^\ufeff/, '').trim())); }
  };
  const uz = new Unzip((f) => {
    if (name(f.name) !== file) return;
    f.ondata = (err, chunk, final) => {
      if (err) throw err;
      const lines = (rest + dec.decode(chunk, { stream: !final })).split('\n');
      rest = final ? '' : lines.pop();
      for (const l of lines) line(l.replace(/\r$/, ''));
    };
    f.start();
  });
  uz.register(UnzipInflate);
  const data = new Uint8Array(buf), STEP = 1 << 20;
  for (let i = 0; i < data.length; i += STEP) uz.push(data.subarray(i, Math.min(i + STEP, data.length)), i + STEP >= data.length);
}

// jen hlavička (první kus souboru, zbytek se nečte)
function headOf(buf, file) {
  let head = null;
  try { eachRow(buf, file, (h) => { head = h; throw STOP; }, () => {}); } catch (e) { if (e !== STOP) throw e; }
  return head;
}
const STOP = new Error('stop');

// Složí starý a nový řád: starý jen do dne před `from`. ID starého se nemění (jezdí podle něj živá data, připnuté spoje a oblíbené),
// novému se přejmenuje jen to, co by se se starým pletlo. Vrací zip, nebo null, když starý v mezidobí nic nemá.
export function mergeGtfs(oldBuf, newBuf, from, today) {
  const small = (n) => !['stop_times.txt', 'shapes.txt'].includes(n) && n.endsWith('.txt');
  const a = texts(oldBuf, small), b = texts(newBuf, small), end = addDays(from, -1);
  const rows = (t) => { const it = csvRows(t ?? ''), head = it.next().value?.map((h) => h.trim()) ?? []; return { head, list: [...it].map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? '']))) }; };
  const A = Object.fromEntries(Object.keys(a).map((n) => [n, rows(a[n])])), B = Object.fromEntries(Object.keys(b).map((n) => [n, rows(b[n])]));
  const list = (X, n) => X[n]?.list ?? [];

  // starý: platnost končí dnem před začátkem nového
  const cal = list(A, 'calendar.txt').filter((c) => c.start_date <= end && c.end_date >= today).map((c) => ({ ...c, end_date: c.end_date < end ? c.end_date : end }));
  const dates = list(A, 'calendar_dates.txt').filter((e) => e.date <= end);
  if (!cal.some((c) => DAYS.some((d) => c[d] === '1')) && !dates.some((e) => e.exception_type === '1' && e.date >= today)) return null;
  const alive = new Set([...cal.map((c) => c.service_id), ...dates.filter((e) => e.exception_type === '1').map((e) => e.service_id)]);
  const oldTrips = list(A, 'trips.txt').filter((t) => alive.has(t.service_id));
  const keepTrip = new Set(oldTrips.map((t) => t.trip_id)), keepShape = new Set(oldTrips.map((t) => t.shape_id).filter(Boolean));

  // nový: přejmenovat, co má ve starém stejné ID a není to totéž
  const renamer = (used, same = () => false) => { const map = new Map(); return { add: (id, row) => { if (used.has(id) && !same(used.get(id), row)) { let v = `n~${id}`; while (used.has(v)) v = `n~${v}`; map.set(id, v); } }, of: (id) => map.get(id) ?? id }; };
  const byId = (l, k) => new Map(l.map((r) => [r[k], r]));
  const services = renamer(new Map([...alive].map((id) => [id, 1])));
  for (const n of ['calendar.txt', 'calendar_dates.txt']) for (const c of list(B, n)) services.add(c.service_id);
  const trips = renamer(byId(oldTrips, 'trip_id')), shapes = renamer(new Map([...keepShape].map((id) => [id, 1])));
  for (const t of list(B, 'trips.txt')) { trips.add(t.trip_id); if (t.shape_id) shapes.add(t.shape_id); }
  const routes = renamer(byId(list(A, 'routes.txt'), 'route_id'), (x, y) => x.route_short_name === y.route_short_name && x.route_type === y.route_type);
  for (const r of list(B, 'routes.txt')) routes.add(r.route_id, r);
  const stops = renamer(byId(list(A, 'stops.txt'), 'stop_id'), (x, y) => x.stop_name === y.stop_name || metres(x, y) < 300);
  for (const s of list(B, 'stops.txt')) stops.add(s.stop_id, s);
  const RENAME = { service_id: services, trip_id: trips, from_trip_id: trips, to_trip_id: trips, shape_id: shapes, route_id: routes, from_route_id: routes, to_route_id: routes, stop_id: stops, parent_station: stops, from_stop_id: stops, to_stop_id: stops };
  const fresh = (r) => { const o = { ...r }; for (const k in o) if (RENAME[k] && o[k]) o[k] = RENAME[k].of(o[k]); return o; };

  const KEY = { 'stops.txt': 'stop_id', 'routes.txt': 'route_id', 'agency.txt': 'agency_id' }; // totéž v obou: jen jednou
  const chunks = [];
  const zip = new Zip((err, d) => { if (err) throw err; chunks.push(d); });
  const file = (n) => { const f = new ZipDeflate(n, { level: 1 }); zip.add(f); let buf = []; let size = 0; const flush = (last) => { f.push(strToU8(buf.join('')), last); buf = []; size = 0; }; return { row: (cells) => { const l = `${cells.map(quote).join(',')}\n`; buf.push(l); size += l.length; if (size > 1 << 20) flush(false); }, end: () => flush(true) }; };
  for (const n of new Set([...Object.keys(A), ...Object.keys(B)])) {
    let first = n === 'calendar.txt' ? cal : n === 'calendar_dates.txt' ? dates.filter((e) => alive.has(e.service_id)) : n === 'trips.txt' ? oldTrips : list(A, n);
    if (n === 'transfers.txt') first = first.filter((t) => [t.from_trip_id, t.to_trip_id].every((id) => !id || keepTrip.has(id)));
    if (n === 'feed_info.txt') first = [];
    let second = list(B, n).map(fresh);
    const key = KEY[n], seen = new Set(key ? first.map((r) => r[key]) : first.map((r) => JSON.stringify(r)));
    if (n !== 'trips.txt') second = second.filter((r) => !seen.has(key ? r[key] : JSON.stringify(r)));
    const head = [...new Set([...(A[n]?.head ?? []), ...(B[n]?.head ?? [])])], out = file(n);
    out.row(head);
    for (const r of [...first, ...second]) out.row(head.map((h) => r[h] ?? ''));
    out.end();
  }
  for (const n of ['stop_times.txt', 'shapes.txt']) {
    const heads = [];
    for (const [i, buf] of [oldBuf, newBuf].entries()) heads[i] = headOf(buf, n);
    const all = [...new Set(heads.flat().filter(Boolean))];
    if (!all.length) continue;
    const out = file(n);
    out.row(all);
    for (const [i, buf] of [oldBuf, newBuf].entries()) {
      if (!heads[i]) continue;
      const pos = all.map((h) => heads[i].indexOf(h)), id = heads[i].indexOf(n === 'shapes.txt' ? 'shape_id' : 'trip_id');
      eachRow(buf, n, () => {}, (r) => {
        if (i === 0 && !(n === 'shapes.txt' ? keepShape : keepTrip).has(r[id])) return;
        out.row(all.map((h, k) => { const v = pos[k] < 0 ? '' : r[pos[k]] ?? ''; return i && v && RENAME[h] ? RENAME[h].of(v) : v; }));
      });
    }
    out.end();
  }
  zip.end();
  return Buffer.concat(chunks);
}

// Po stažení zdroje: platný soubor schovat, budoucí složit s posledním platným. Vrací { buf, later }; later = od kdy zdroj platí, když do té doby nic nemáme.
export async function keepValid(id, buf, today, cache) {
  const v = validityOf(buf), kept = join(cache, 'posledni', `${id}.zip`);
  if (v.first === null) return { buf, later: null };
  if (v.first <= today) {
    if (v.last >= today && buf.length <= KEEP_MAX) { await mkdir(join(cache, 'posledni'), { recursive: true }); await writeFile(kept, buf); }
    return { buf, later: null };
  }
  const old = await readFile(kept).catch(() => null);
  const merged = old && mergeGtfs(old, buf, v.first, today);
  if (merged) {
    await writeFile(join(cache, `${id}.zip`), merged);
    console.log(`::notice::${id}: nový řád začíná až ${v.first}, do té doby platí předchozí`);
    return { buf: merged, later: null };
  }
  if (!startsLater(v, today)) return { buf, later: null };
  console.log(`::warning::${id}: řád začíná až ${v.first} a předchozí nemáme, do té doby jeho spoje chybí`);
  return { buf, later: v.first };
}
