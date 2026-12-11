// Sestaví jízdní řád regionu z GTFS do souborů, ze kterých proxy počítá odjezdy (bez dotazů na dopravce).
//   node scripts/build-timetable.mjs [region] [--in soubor.zip] [--out data/tt]
// Regiony a jejich zdroje jsou v config/regions.json. Výstup (data/tt/<region>/):
//   meta.json          { v, region, tz, built, base: "YYYYMMDD", days, services: [[id, "0110…"]], routes: [[linka, druh, noční, barva, barva textu, ID linky v dopravci]] }
//                      services: bit pro každý den od `base` (včetně včerejška kvůli spojům po půlnoci)
//   stops.json         { idSloupku: [název, nástupiště, uzel, lat, lon] }
//   nodes/<uzel>.json  { stops: [id…], trips: [[idSpoje, linka(i), cíl, služba(i), název]], rows: [[spoj(i), sloupek(i), odjezd(s), pořadí, cíl?]] }
//                      rows = jen odjezdy (bez konečné a bez míst, kde se nenastupuje), seřazené podle času
//   trips/<kbelík>.json { idSpoje: [linka(i), cíl, název, služba(i), [[sloupek, pořadí, příjezd, odjezd]…], tvar?] }
//                      osa spoje; bez technických bodů (bez nástupu i výstupu); tvar = ID trasy v shapes/
//   shapes/<kbelík>.json { idTvaru: encoded polyline }  trasa linky z shapes.txt (zjednodušená ~4 m, proxy/polyline.js),
//                      načítá se až pro mapu v detailu spoje
// Časy jsou sekundy od začátku provozního dne (mohou přesáhnout 24 h), viz proxy/timetable/gtfs-time.js.
import { readFile, writeFile, mkdir, rm, stat } from 'node:fs/promises';
import { appendFileSync, mkdtempSync, readFileSync as readSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync, strFromU8, Unzip, UnzipInflate } from 'fflate';
import { gtfsSeconds, localYmd, addDays, dayDiff } from '../proxy/timetable/gtfs-time.js';
import { routeType } from '../proxy/format.js';
import { TRIP_BUCKETS, bucketOf, safeId } from '../proxy/timetable/buckets.js';
import { pickSource } from '../proxy/timetable/source.js';
import { shapePath } from '../proxy/polyline.js';
import { createHash } from 'node:crypto';
import { loadRailNet, railShape } from './rail-shapes.mjs';
import { appStops } from './app-stops.mjs';
import { markDetours } from './detours.mjs';
import { appExplore, writeAppExplore } from './app-explore.mjs';
export { TRIP_BUCKETS, bucketOf, safeId };

// Okno: včerejšek + 7 dní. Odjezdy a osa potřebují jen včera/dnes/zítra, rezerva pokryje pár dní bez sestavení.
// Delší okno by zbytečně zvětšilo data (De Lijn má v GTFS sezónní varianty na měsíce dopředu).
export const WINDOW_DAYS = 8;

// ---------- CSV (GTFS: čárky, uvozovky, CRLF) ----------
export function* csvRows(text) {
  let i = 0;
  const n = text.length;
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  while (i < n) {
    const row = [];
    for (;;) {
      let field = '';
      if (text[i] === '"') {
        i++;
        for (;;) {
          const q = text.indexOf('"', i);
          if (q < 0) { field += text.slice(i); i = n; break; }
          field += text.slice(i, q);
          i = q + 1;
          if (text[i] === '"') { field += '"'; i++; } else break;
        }
      } else {
        let j = i;
        while (j < n && text[j] !== ',' && text[j] !== '\n' && text[j] !== '\r') j++;
        field = text.slice(i, j);
        i = j;
      }
      row.push(field);
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '\r') i++;
      if (text[i] === '\n') i++;
      break;
    }
    if (row.length > 1 || row[0] !== '') yield row;
  }
}

// tabulka jako pole objektů podle hlavičky (jen vybrané sloupce, ať se šetří paměť)
export function* table(text, cols) {
  if (!text) return;
  const it = csvRows(text);
  const head = it.next().value?.map((h) => h.trim()) ?? [];
  const idx = cols.map((c) => head.indexOf(c));
  for (const r of it) {
    const o = {};
    cols.forEach((c, k) => { o[c] = idx[k] >= 0 ? (r[idx[k]] ?? '').trim() : ''; });
    yield o;
  }
}


// ---------- kalendář: bitová maska dní od `base` ----------
export function serviceMasks(files, base, days) {
  const masks = new Map();
  const get = (id) => { if (!masks.has(id)) masks.set(id, new Array(days).fill(0)); return masks.get(id); };
  const wd = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  for (const c of table(files['calendar.txt'], ['service_id', ...wd, 'start_date', 'end_date'])) {
    const m = get(c.service_id);
    for (let i = 0; i < days; i++) {
      const ymd = addDays(base, i);
      if (ymd < c.start_date || ymd > c.end_date) continue;
      const dow = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8))).getUTCDay();
      if (c[wd[dow]] === '1') m[i] = 1;
    }
  }
  for (const e of table(files['calendar_dates.txt'], ['service_id', 'date', 'exception_type'])) {
    const i = dayDiff(base, e.date);
    if (i < 0 || i >= days) continue;
    get(e.service_id)[i] = e.exception_type === '1' ? 1 : 0;
  }
  return masks;
}

// ---------- sestavení regionu z jednoho nebo víc GTFS ----------
// feeds: [{ prefix: '' | 'sncb:', node: 'asw_node_id' | 'parent_station' | 'name', files: { 'stops.txt': text, … },
//           railShapes?: true (vlaky bez tvarů: trasa po kolejích z OSM, railNet z scripts/rail-shapes.mjs),
//           stopTimes?: (onRow) => void, shapes?: (onRow) => void }]  shapes = průběžné čtení shapes.txt (De Lijn 310 MB)  stopTimes = průběžné čtení velkého stop_times.txt (De Lijn má 1,7 GB);
//           bez něj se bere files['stop_times.txt']. Řádky musí být seskupené po spojích (jak GTFS obvykle bývá).
// node = podle čeho se zastávky dělí do souborů: sloupec uzlu (PID asw_node_id), nadřazená stanice, nebo název
// (De Lijn nemá stanice). Je to jen dělení úložiště – aplikace se ptá na ID sloupků.
export function buildRegion({ region, tz, feeds, now = Date.now(), days = WINDOW_DAYS, detours = null, railNet = null }) {
  const base = addDays(localYmd(now, tz), -1);
  const services = []; // [[id, bits]]
  const svcIdx = new Map();
  const routes = [];
  const stops = {};
  const nodes = new Map(); // uzel -> { stops: [], stopIdx: Map, trips: [], tripIdx: Map, rows: [] }
  const tripsOut = Array.from({ length: TRIP_BUCKETS }, () => ({}));
  const shapesOut = Array.from({ length: TRIP_BUCKETS }, () => ({}));
  let shapeCount = 0;
  const railPatterns = new Map(); // pořadí zastávek -> ID tvaru po kolejích (null = nepovedlo se)
  const aliases = new Map(); // název zastávky -> překlady (Belgie: francouzsky i nizozemsky)
  const nlNames = new Map(); // název zastávky -> nizozemský název (aplikace v nizozemštině ukáže ten)

  for (const feed of feeds) {
    const P = feed.prefix ?? '';
    const f = feed.files;
    for (const [id, m] of serviceMasks(f, base, days)) {
      if (!m.includes(1)) continue;
      svcIdx.set(P + id, services.length);
      services.push([P + id, m.join('')]);
    }
    const routeIdx = new Map();
    for (const r of table(f['routes.txt'], ['route_id', 'route_short_name', 'route_long_name', 'route_type', 'is_night', 'route_color', 'route_text_color'])) {
      routeIdx.set(r.route_id, routes.length);
      routes.push([r.route_short_name || r.route_long_name || '?', routeType(Number(r.route_type) >= 100 ? gtfsExtended(Number(r.route_type)) : Number(r.route_type)), r.is_night === '1', (r.route_color || '').toUpperCase(), (r.route_text_color || '').toUpperCase(), P + r.route_id]);
    }
    for (const s of table(f['stops.txt'], ['stop_id', 'stop_name', 'stop_lat', 'stop_lon', 'location_type', 'parent_station', 'platform_code', feed.node ?? 'parent_station'])) {
      if (s.location_type && s.location_type !== '0') continue;
      const node = feed.node === 'name' ? `n-${slug(s.stop_name)}` : (feed.node && s[feed.node]) || s.parent_station || s.stop_id;
      // 6. položka: 1 = platform_code je číslo koleje (feed s tracks: true, SNCB), jinak nástupiště
      stops[P + s.stop_id] = [s.stop_name, s.platform_code || null, P + node, round5(s.stop_lat), round5(s.stop_lon), ...(feed.tracks ? [1] : [])];
    }
    if (f['translations.txt']) {
      for (const r of table(f['translations.txt'], ['table_name', 'field_name', 'language', 'translation', 'field_value'])) {
        if (r.table_name !== 'stops' || r.field_name !== 'stop_name' || !r.field_value || !['fr', 'nl'].includes(r.language)) continue;
        if (!aliases.has(r.field_value)) aliases.set(r.field_value, new Set());
        aliases.get(r.field_value).add(r.translation);
        if (r.language === 'nl' && !nlNames.has(r.field_value)) nlNames.set(r.field_value, r.translation);
      }
    }
    const trips = new Map();
    const usedShapes = new Set();
    for (const t of table(f['trips.txt'], ['trip_id', 'route_id', 'service_id', 'trip_headsign', 'trip_short_name', 'shape_id'])) {
      const svc = svcIdx.get(P + t.service_id);
      if (svc === undefined) continue; // v okně nejede
      if (t.shape_id) usedShapes.add(t.shape_id);
      trips.set(t.trip_id, { route: routeIdx.get(t.route_id) ?? 0, svc, head: t.trip_headsign, name: t.trip_short_name || null, shape: t.shape_id || null, st: [] });
    }
    // trasy jen spojů v okně; body naplocho [pořadí, lat, lon, …] (miliony bodů u De Lijn), seřadit a zjednodušit na konci
    const raw = new Map();
    const onShape = (r) => {
      if (!usedShapes.has(r.shape_id)) return;
      let a = raw.get(r.shape_id);
      if (!a) raw.set(r.shape_id, (a = []));
      a.push(Number(r.shape_pt_sequence), Number(r.shape_pt_lat), Number(r.shape_pt_lon));
    };
    if (feed.shapes) feed.shapes(onShape);
    else for (const r of table(f['shapes.txt'], SHAPE_COLS)) onShape(r);
    const hasShape = new Set();
    for (const [id, a] of raw) {
      const pts = [];
      for (let i = 0; i < a.length; i += 3) pts.push([a[i], a[i + 1], a[i + 2]]);
      pts.sort((x, y) => x[0] - y[0]);
      const path = pts.filter((q) => Number.isFinite(q[1]) && Number.isFinite(q[2])).map((q) => [q[1], q[2]]);
      if (path.length < 2) continue;
      shapesOut[bucketOf(P + id)][P + id] = shapePath(path);
      hasShape.add(id);
      shapeCount++;
    }
    raw.clear();
    // spoje se zpracují hned, jak jejich řádky skončí (paměť: jen jeden spoj naráz, ne celé stop_times)
    let curId = null;
    let cur = null;
    const done = new Set();
    const flush = () => { if (cur) finish(curId, cur); cur = null; };
    // grouped: true = řádky jsou seřazené po spojích (PID) – zpracuje se spoj po spoji (míň paměti); jinak
    // (Belgie: De Lijn i TEC mají řádky rozházené) se posbírají všechny řádky spojů v okně a zpracují na konci
    const grouped = feed.grouped === true;
    // Nesetříděné řádky (De Lijn, TEC: miliony) se neskládají v paměti, ale odkládají na disk do souborů podle
    // spoje a zpracují se po jednom souboru; paměť pak nezávisí na velikosti stop_times.txt.
    const spill = grouped ? null : { dir: mkdtempSync(join(process.env.ODJEZDY_TMP || tmpdir(), 'stoptimes-')), bufs: new Array(TRIP_BUCKETS).fill('') };
    const spillFlush = (b) => { if (spill.bufs[b]) { appendFileSync(join(spill.dir, `${b}.tsv`), spill.bufs[b]); spill.bufs[b] = ''; } };
    const clean = (x) => String(x ?? '').replace(/[\t\r\n]+/g, ' ');
    const onRow = (st) => {
      if (!grouped) {
        if (!trips.has(st.trip_id)) return;
        const dep = gtfsSeconds(st.departure_time) ?? gtfsSeconds(st.arrival_time);
        if (dep === null) return;
        const b = bucketOf(st.trip_id);
        spill.bufs[b] += `${clean(st.trip_id)}\t${clean(st.stop_id)}\t${Number(st.stop_sequence)}\t${gtfsSeconds(st.arrival_time) ?? dep}\t${dep}\t${st.pickup_type === '1' ? 1 : 0}\t${st.drop_off_type === '1' ? 1 : 0}\t${clean(st.stop_headsign)}\n`;
        if (spill.bufs[b].length > 262_144) spillFlush(b);
        return;
      }
      if (st.trip_id !== curId) {
        flush();
        curId = st.trip_id;
        if (done.has(curId)) throw new Error(`${feed.prefix || region}: stop_times.txt není seskupený po spojích (${curId})`);
        done.add(curId);
        cur = trips.get(curId) ?? null;
        if (cur) cur.st = [];
      }
      if (!cur) return;
      const dep = gtfsSeconds(st.departure_time) ?? gtfsSeconds(st.arrival_time);
      if (dep === null) return;
      cur.st.push([st.stop_id, Number(st.stop_sequence), gtfsSeconds(st.arrival_time) ?? dep, dep, st.pickup_type === '1', st.drop_off_type === '1', st.stop_headsign]);
    };
    if (feed.stopTimes) feed.stopTimes(onRow);
    else for (const st of table(f['stop_times.txt'], STOP_TIME_COLS)) onRow(st);
    flush();
    if (!grouped) {
      for (let b = 0; b < TRIP_BUCKETS; b++) {
        spillFlush(b);
        const file = join(spill.dir, `${b}.tsv`);
        if (!existsSync(file)) continue;
        const touched = new Set();
        for (const line of readSync(file, 'utf8').split('\n')) {
          if (!line) continue;
          const [tid, sid, seq, arr, dep, pick, drop, head] = line.split('\t');
          const t = trips.get(tid);
          if (!t) continue;
          t.st.push([sid, Number(seq), Number(arr), Number(dep), pick === '1', drop === '1', head]);
          touched.add(tid);
        }
        rmSync(file);
        for (const tid of touched) finish(tid, trips.get(tid));
      }
      rmSync(spill.dir, { recursive: true, force: true });
    }

    function finish(tripId, t) {
      if (!t.st.length) return;
      t.st.sort((a, b) => a[1] - b[1]);
      const id = P + tripId;
      const timeline = t.st.filter((s) => !(s[4] && s[5])).map((s) => [P + s[0], s[1], s[2], s[3]]);
      const rec = [t.route, t.head, t.name, t.svc, timeline];
      if (t.shape && hasShape.has(t.shape)) rec.push(P + t.shape);
      else if (feed.railShapes && railNet && routes[t.route]?.[1] === 'train') {
        // vlak bez tvaru: po kolejích přes jeho zastávky, jeden tvar na každé pořadí zastávek
        const key = timeline.map((s) => s[0]).join('>');
        if (!railPatterns.has(key)) {
          const pts = timeline.map((s) => stops[s[0]]).filter((x) => Number.isFinite(x?.[3]) && Number.isFinite(x?.[4])).map((x) => [x[3], x[4]]);
          const path = pts.length > 1 ? railShape(railNet, pts) : null;
          let sid = null;
          if (path) {
            sid = `${P}osm:${createHash('sha1').update(key).digest('hex').slice(0, 12)}`;
            shapesOut[bucketOf(sid)][sid] = shapePath(path);
            shapeCount++;
          }
          railPatterns.set(key, sid);
        }
        if (railPatterns.get(key)) rec.push(railPatterns.get(key));
      }
      tripsOut[bucketOf(id)][id] = rec;
      const last = t.st.length - 1;
      t.st.forEach((s, i) => {
        if (i === last || s[4]) return; // konečná / jen výstup: odjezd tu není
        const stopId = P + s[0];
        const nodeId = stops[stopId]?.[2];
        if (!nodeId) return;
        if (!nodes.has(nodeId)) nodes.set(nodeId, { stops: [], stopIdx: new Map(), trips: [], tripIdx: new Map(), rows: [] });
        const n = nodes.get(nodeId);
        if (!n.stopIdx.has(stopId)) { n.stopIdx.set(stopId, n.stops.length); n.stops.push(stopId); }
        if (!n.tripIdx.has(id)) { n.tripIdx.set(id, n.trips.length); n.trips.push([id, t.route, t.head, t.svc, t.name]); }
        const row = [n.tripIdx.get(id), n.stopIdx.get(stopId), s[3], s[1]];
        if (s[6] && s[6] !== t.head) row.push(s[6]);
        n.rows.push(row);
      });
      t.st = null; // uvolnit
    }
  }
  for (const n of nodes.values()) n.rows.sort((a, b) => a[2] - b[2]);
  if (detours) console.log(`${region}: odklony ${markDetours(tripsOut, nodes, stops, { routes, types: detours })} spojů`);
  return {
    meta: { v: 1, region, tz, built: new Date(now).toISOString(), base, days, services, routes },
    stops,
    nodes: new Map([...nodes].map(([id, n]) => [id, { stops: n.stops, trips: n.trips, rows: n.rows }])),
    trips: tripsOut,
    shapes: shapesOut,
    shapeCount,
    aliases,
    nlNames,
  };
}

const round5 = (x) => (x === '' ? null : Math.round(Number(x) * 1e5) / 1e5);
const slug = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'x';
export const STOP_TIME_COLS = ['trip_id', 'stop_id', 'stop_sequence', 'arrival_time', 'departure_time', 'pickup_type', 'drop_off_type', 'stop_headsign'];
export const SHAPE_COLS = ['shape_id', 'shape_pt_sequence', 'shape_pt_lat', 'shape_pt_lon'];

// rozšířené typy GTFS (100 železnice, 700 autobus, 900 tramvaj, …) na základní
function gtfsExtended(t) {
  if (t >= 100 && t < 200) return 2;
  if (t >= 400 && t < 500) return 1;
  if (t >= 700 && t < 800) return 3;
  if (t === 800) return 11;
  if (t >= 900 && t < 1000) return 0;
  if (t >= 1000 && t < 1300) return 4;
  if (t >= 1400 && t < 1500) return 7;
  return 3;
}

export async function writeRegion(out, built) {
  const dir = join(out, built.meta.region);
  await rm(dir, { recursive: true, force: true });
  await mkdir(join(dir, 'nodes'), { recursive: true });
  await mkdir(join(dir, 'trips'), { recursive: true });
  await mkdir(join(dir, 'shapes'), { recursive: true });
  await writeFile(join(dir, 'meta.json'), JSON.stringify(built.meta));
  await writeFile(join(dir, 'stops.json'), JSON.stringify(built.stops));
  let bytes = 0;
  for (const [id, n] of built.nodes) {
    const text = JSON.stringify(n);
    bytes += text.length;
    await writeFile(join(dir, 'nodes', `${safeId(id)}.json`), text);
  }
  for (let i = 0; i < built.trips.length; i++) await writeFile(join(dir, 'trips', `${i}.json`), JSON.stringify(built.trips[i]));
  // seznam zastávek pro aplikaci (regiony bez vlastního seznamu, config.appStops)
  // „Co pojede?“: regiony se seznamem z dat (appStops), nebo se seznamem, který už má aplikace (exploreStops)
  let list = null;
  if (built.appStops) {
    list = appStops(built);
    await writeFile(join(dir, 'app-stops.json'), JSON.stringify(list));
  } else if (built.exploreStops) {
    const res = await fetch(built.exploreStops);
    if (!res.ok) throw new Error(`${built.exploreStops}: HTTP ${res.status}`);
    list = await res.json(); // stejná ID uzlů jako tabule
  }
  if (list) {
    const x = await writeAppExplore(join(dir, 'explore'), appExplore(built, list, built.exploreOptions));
    console.log(`${built.meta.region} Co pojede: ${x.tiles} dlaždic (${x.tileMB} MB), ${x.lines} linek`);
  }
  let shapeBytes = 0;
  for (let i = 0; i < (built.shapes?.length ?? 0); i++) {
    const text = JSON.stringify(built.shapes[i]);
    shapeBytes += text.length;
    await writeFile(join(dir, 'shapes', `${i}.json`), text);
  }
  return { dir, nodes: built.nodes.size, nodeMB: (bytes / 1e6).toFixed(1), shapes: built.shapeCount ?? 0, shapeMB: (shapeBytes / 1e6).toFixed(1) };
}


// ---------- CLI ----------
export async function loadZip(url, headers, cacheFile) {
  try {
    const s = await stat(cacheFile);
    if (Date.now() - s.mtimeMs < 6 * 3_600_000) return readFile(cacheFile); // čerstvé stažení z posledních 6 h
  } catch { /* není v cache */ }
  const res = await fetch(url, { headers: { "User-Agent": "odjezdy-timetable/1", ...headers } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await mkdir(dirname(cacheFile), { recursive: true });
  await writeFile(cacheFile, buf);
  return buf;
}

const SMALL = ['stops.txt', 'routes.txt', 'trips.txt', 'calendar.txt', 'calendar_dates.txt', 'translations.txt'];
// Malé soubory celé jako text, stop_times.txt a shapes.txt průběžně po řádcích (rozbalené mají i přes 1 GB).
export function readGtfsZip(buf, extra = []) {
  const data = new Uint8Array(buf);
  const want = [...SMALL, ...extra];
  const files = unzipSync(data, { filter: (f) => want.includes(f.name.split('/').pop()) });
  const small = Object.fromEntries(Object.entries(files).map(([name, d]) => [name.split('/').pop(), strFromU8(d)]));
  const stream = (fileName, COLS) => (onRow) => {
    const dec = new TextDecoder();
    let rest = '';
    let idx = null;
    const line = (l) => {
      if (!l) return;
      const cells = l.includes('"') ? csvRows(l).next().value ?? [] : l.split(','); // rychlá cesta bez uvozovek
      if (!idx) { const head = cells.map((h) => h.trim().replace(/^\ufeff/, '')); idx = COLS.map((c) => head.indexOf(c)); return; }
      const o = {};
      COLS.forEach((c, k) => { o[c] = idx[k] >= 0 ? (cells[idx[k]] ?? '').trim() : ''; });
      onRow(o);
    };
    const uz = new Unzip((file) => {
      if (file.name.split('/').pop() !== fileName) return;
      file.ondata = (err, chunk, final) => {
        if (err) throw err;
        const text = rest + dec.decode(chunk, { stream: !final });
        const lines = text.split('\n');
        rest = final ? '' : lines.pop();
        for (const l of lines) line(l.replace(/\r$/, ''));
      };
      file.start();
    });
    uz.register(UnzipInflate);
    // po kouscích: naráz by se rozbalil celý soubor do jednoho řetězce (nad limit V8)
    const STEP = 1 << 20;
    for (let i = 0; i < data.length; i += STEP) uz.push(data.subarray(i, Math.min(i + STEP, data.length)), i + STEP >= data.length);
  };
  return { files: small, stopTimes: stream('stop_times.txt', STOP_TIME_COLS), shapes: stream('shapes.txt', SHAPE_COLS) };
}


async function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = join(here, '..');
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : null; };
  const regionId = args.find((a) => !a.startsWith('--') && !args[args.indexOf(a) - 1]?.startsWith('--')) ?? 'pid';
  const config = JSON.parse(await readFile(join(root, 'config', 'regions.json'), 'utf8'))[regionId];
  if (!config) throw new Error(`neznámý region ${regionId}`);
  const out = opt('out') ?? join(root, 'data', 'tt');
  const feeds = [];
  for (const feed of config.feeds) {
    const t0 = Date.now();
    const buf = opt('in') && config.feeds.length === 1 ? await readFile(opt('in'))
      : await loadZip(...pickSource(feed, process.env), join(root, 'data', 'cache', `${feed.id}.zip`));
    const { files, stopTimes, shapes } = readGtfsZip(buf);
    feeds.push({ prefix: feed.prefix ?? '', node: feed.node, grouped: feed.grouped, railShapes: feed.railShapes === true, tracks: feed.tracks === true, files, stopTimes, shapes });
    console.log(`${feed.id}: ${(buf.length / 1e6).toFixed(1)} MB, ${Date.now() - t0} ms`);
  }
  // koleje z OSM pro vlaky bez tvarů (config: railShapes u zdroje, railBbox u regionu); bez nich zůstanou spojnice zastávek
  const railNet = config.railBbox && config.feeds.some((f) => f.railShapes) && !process.env.NO_RAIL_SHAPES
    ? await loadRailNet(config.railBbox, join(root, 'data', 'cache', `rail-${regionId}.json`)) : null;
  const t1 = Date.now();
  const built = buildRegion({ region: regionId, tz: config.tz, feeds, days: Number(opt('days')) || config.days, detours: Array.isArray(config.detours) ? config.detours : null, railNet });
  built.appStops = config.appStops === true;
  // EXPLORE_STOPS_PID apod.: jiná adresa seznamu zastávek (vlastní server místo testovací aplikace)
  built.exploreStops = process.env[`EXPLORE_STOPS_${regionId.toUpperCase()}`] ?? config.exploreStops ?? null;
  built.exploreOptions = config.explore;
  const res = await writeRegion(out, built);
  console.log(`špička paměti procesu: ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`);
  console.log(`${regionId}: ${res.nodes} uzlů (${res.nodeMB} MB), ${res.shapes} tras (${res.shapeMB} MB), ${built.meta.services.length} služeb, ${Date.now() - t1} ms -> ${res.dir}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
