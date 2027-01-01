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
//   extras/<koš>.json  dopravce spoje, pokračování vozu a čekání na přípoj (trip-extras.mjs)
//   links.json         { trains: { idSpojePID: [[idCelostátního, dny, { pořadíPID: pořadí }]] }, twins: [[[idSpoje, dny]…]] }
//                      kam patří živá data: vlak PID sloučený do celostátního; varianty téhož spoje JMK v jiné dny (jen když něco je)
// Časy jsou sekundy od začátku provozního dne (mohou přesáhnout 24 h), viz proxy/timetable/gtfs-time.js.
import { readFile, writeFile, mkdir, rm, stat, copyFile, appendFile } from 'node:fs/promises';
import { appendFileSync, mkdtempSync, readFileSync as readSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GCProfiler, getHeapStatistics } from 'node:v8';
import { unzipSync, strFromU8, Unzip, UnzipInflate } from 'fflate';
import { gtfsSeconds, localYmd, addDays, dayDiff } from '../proxy/timetable/gtfs-time.js';
import { routeType, withoutPlatform, PLATFORM_SUFFIX } from '../proxy/format.js';
import { TRIP_BUCKETS, bucketOf, safeId, shortTrip } from '../proxy/timetable/buckets.js';
import { pickSource } from '../proxy/timetable/source.js';
import { czechName } from '../proxy/timetable/names.js';
import { shapePath } from '../proxy/polyline.js';
import { createHash } from 'node:crypto';
import { runIndex, trainIndex } from '../proxy/timetable/runs.js';
import { loadOsmStops, loadGeoNamesTowns, townFuzzy, namesakes, osmIndex, osmLocate, registerIndex, registerLocate, norm } from './osm-stops.mjs';
import { loadRailNet, railShape } from './rail-shapes.mjs';
import { appStops, fixPlaces, joinStations, mergeBase } from './app-stops.mjs';
import { packStops } from '../proxy/stops-pack.js';
import { keepValid } from './gtfs-keep.mjs';
import { createExtras } from './trip-extras.mjs';
import { resolveRegion } from '../proxy/timetable/regions.js';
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

// Linky, které se ze zdroje neberou, aby spoje nebyly dvakrát (tabule i hledání); null = berou se všechny.
// skipRoutes (plný feed Oběhů): linky, které už má zkrácený, a linky převzaté z dat PID a IDS JMK (spoje „…:overlay:…“),
// ty máme přímo od nich. Zbude MHD Plzeň a Olomouc, Zlínský kraj a FlixBus, které zkrácený feed vynechává.
export function skippedRoutes(files, { skipRoutes, skipLicences, skipLines }) {
  if (!skipRoutes && !skipLicences) return null;
  const out = new Set(skipRoutes ?? []);
  // skipLicences: linky, které má PID pod stejnou licencí CIS (ověřeno 13. 12.: všechny jejich zastávky PID obsluhuje)
  if (skipLicences) for (const r of table(files['routes.txt'], ['route_id'])) if (skipLicences.has(r.route_id.split(':')[2])) out.add(r.route_id);
  // skipLines: část jihomoravských linek přepracovanou podobu nemá – pozná se podle licence CIS (72, 73) a čísla linky v KORDIS
  if (skipLines) for (const r of table(files['routes.txt'], ['route_id', 'route_short_name'])) if (skipLines.licence.test(r.route_id.split(':')[2] ?? '') && skipLines.names.has(r.route_short_name)) out.add(r.route_id);
  if (skipRoutes) for (const t of table(files['trips.txt'], ['trip_id', 'route_id'])) if (t.trip_id.includes(':overlay:')) out.add(t.route_id);
  return out;
}

// Spoj, který druhý zdroj převzal z našeho hlavního (Oběhy vozí linky PID bez licence CIS, třeba X25, 35 nebo P2, jako „pid:trip:…“, často i ve starší
// verzi). Hlavní zdroj ho má přímo, takže by byl v tabulích i hledání dvakrát (P62). owner = feed.skipLicencesOf, když hlavní zdroj v sestavení je.
export const copiedTrip = (id, owner) => Boolean(owner) && id.startsWith(`${owner}:trip:`);

// ---------- sestavení regionu z jednoho nebo víc GTFS ----------
// feeds: [{ prefix: '' | 'sncb:', node: 'asw_node_id' | 'parent_station' | 'name', files: { 'stops.txt': text, … },
//           ownsTrips?: true (vlaky tohoto zdroje mají přednost), yieldsTrips?: true (jeho zastávky stejného čísla vlaku a dne tam, kde je má zdroj s ownsTrips, bez řádků v tabulích; spoj se stejným začátkem, koncem a dny se vynechá celý),
//           noRouteColors?: true (barvy linek ve zdroji jsou jen výchozí, nebrat je),
//           railShapes?: true (vlaky bez tvarů: trasa po kolejích z OSM, railNet z scripts/rail-shapes.mjs),
//           stopTimes?: (onRow) => void, shapes?: (onRow) => void }]  shapes = průběžné čtení shapes.txt (De Lijn 310 MB)  stopTimes = průběžné čtení velkého stop_times.txt (De Lijn má 1,7 GB);
//           bez něj se bere files['stop_times.txt']. Řádky musí být seskupené po spojích (jak GTFS obvykle bývá).
//           open?: () => { files, stopTimes, shapes }  místo nich: zdroj se rozbalí, až na něj dojde, a po zpracování se
//           uvolní (paměť: v ní je vždy jen jeden zdroj, ne všechny naráz)
// node = podle čeho se zastávky dělí do souborů: sloupec uzlu (PID asw_node_id), nadřazená stanice, nebo název
// (De Lijn nemá stanice). Je to jen dělení úložiště – aplikace se ptá na ID sloupků.
export function buildRegion({ region, tz, feeds, now = Date.now(), days = WINDOW_DAYS, detours = null, railNet = null }) {
  const base = addDays(localYmd(now, tz), -1);
  const services = []; // [[id, bits]]
  const svcIdx = new Map();
  const routes = [];
  const stops = {};
  const shortSeen = new Set(); // zkrácená ID (De Lijn): shoda dvou spojů by jeden tiše přepsala, sestavení pak raději selže
  const nodes = new Map(); // uzel -> { stops: [], stopIdx: Map, trips: [], tripIdx: Map, rows: [] }
  const tripsOut = Array.from({ length: TRIP_BUCKETS }, () => ({}));
  const shapesOut = Array.from({ length: TRIP_BUCKETS }, () => ({}));
  let shapeCount = 0;
  const railPatterns = new Map(); // pořadí zastávek -> ID tvaru po kolejích (null = nepovedlo se)
  const aliases = new Map(); // název zastávky -> překlady (Belgie: francouzsky i nizozemsky)
  const nlNames = new Map(); // název zastávky -> nizozemský název (aplikace v nizozemštině ukáže ten)
  // vlaky, které už má dřívější zdroj (feed.ownsTrips, PID): číslo vlaku (trip_short_name) -> { dny, místa zastávek }; ostatní zdroje
  // (feed.yieldsTrips) pak v tabulích vynechají jeho zastávky v těch místech a dnech – PID má k nim kolej a polohu, jeho řádek vyhrává
  const ownedTrains = new Map();
  const ownedStarts = new Map(); // totéž pro všechny spoje: odjezd z výchozí (s) -> [{ lat, lon, mask }]; spoj jiného zdroje se stejným začátkem a dny uvnitř se vynechá
  // Jízdy vlaků dosud sestavených, podle minuty a zastávky: IDS JMK začíná dálkový vlak až na hranici svého území, podle výchozí stanice se nepozná
  // (1. 1. 2027: R12, S9 a R19 dvakrát ve 27 uzlech). Jen když je v regionu zdroj, který dvojníky vynechává.
  const trainRuns = feeds.some((f) => f.skipDuplicateTrains) ? new Map() : null;
  const SAME_TRAIN_S = 120, SAME_TRAIN_M = 700;
  const runPoints = (timeline) => timeline.map((s) => [s[3] ?? s[2], stops[s[0]]?.[3], stops[s[0]]?.[4], s[2] ?? s[3]]).filter((x) => Number.isFinite(x[0]) && Number.isFinite(x[1]));
  const metersOf = (a, b) => Math.hypot((a[1] - b[1]) * 111320, (a[2] - b[2]) * 111320 * Math.cos((a[1] * Math.PI) / 180));
  // Stačí stejný odjezd, nebo stejný příjezd: R8 z Vyškova v Brně končí jen podle IDS JMK (20:59), podle CZPTT tam stojí do 22:30 (P68)
  const meet = (a, b, max = SAME_TRAIN_S) => (Math.abs(a[0] - b[0]) <= max || Math.abs(a[3] - b[3]) <= max) && metersOf(a, b) <= SAME_TRAIN_M;
  // Stejná linka a dvě zastávky po sobě ve stejný čas. Linku ale každý zdroj může zvát jinak (RJ 1043 z Prahy je v IDS JMK „R50“, Sp5 zase „S5“): pak musí
  // na půl minuty (tak se zdroje zaokrouhlením liší) sedět všechny zastávky spoje, jinak by se u Brna spletly dva vlaky jedoucí těsně za sebou.
  const sameRuns = (pts, line) => {
    const out = new Set();
    const whole = (run) => pts.length > 1 && pts.every((x) => run.pts.some((q) => meet(x, q, 30)));
    pts.slice(0, -1).forEach((p, n) => {
      const m = Math.floor(p[0] / 60);
      for (let k = m - 2; k <= m + 2; k++) for (const [run, i] of trainRuns.get(k) ?? []) if (!out.has(run) && meet(p, run.pts[i]) && (run.line === line ? pts.slice(n + 1).some((x) => run.pts.slice(i + 1).some((q) => meet(x, q))) : n === 0 && whole(run))) out.add(run);
    });
    return [...out];
  };
  const trainStarts = new Map(); // odjezd z výchozí (s) -> [[lat, lon]] vlaků dosud sestavených (feed.skipDuplicateTrains)
  // Vlak = jeden celostátní spoj (feed.primaryTrains, CZPTT: celá trasa a skutečná konečná), zdroj s ownsTrips (PID) ho jen doplní:
  // v jeho oblasti se vymění zastávky za zastávky PID (nástupiště, stejný uzel) a živá data PID se na něj přesměrují (links.json).
  // Vlaky PID se proto odloží a vydají až na konci, jen pro dny, které celostátní zdroj nemá.
  const enrich = feeds.some((f) => f.primaryTrains) && feeds.some((f) => f.ownsTrips);
  const held = new Map(); // číslo vlaku -> [{ id, mask, covered, timeline, emit(svc) }]
  const links = { trains: {}, twins: [] };
  const extras = createExtras(table); // dopravci, pokračování vozu, čekání na přípoj
  // Úspora paměti: stejný text (ID zastávky, směr, ID spoje) jen jednou a jako samostatná kopie. Čtení CSV jinak dává
  // pro každé zastavení nový řetězec (miliony) a delší výřezy drží v paměti celý rozbalený soubor.
  const pool = new Map();
  const keep = (s) => {
    if (!s) return s;
    let v = pool.get(s);
    if (v === undefined) { v = Buffer.from(s).toString(); pool.set(v, v); }
    return v;
  };

  for (const feed of feeds) {
    const P = feed.prefix ?? '';
    const src = feed.open ? feed.open() : feed;
    const f = src.files;
    for (const [id, m] of serviceMasks(f, base, days)) {
      if (!m.includes(1)) continue;
      svcIdx.set(P + id, services.length);
      services.push([P + id, m.join('')]);
    }
    const routeIdx = new Map();
    for (const r of table(f['routes.txt'], ['route_id', 'route_short_name', 'route_long_name', 'route_type', 'is_night', 'route_color', 'route_text_color'])) {
      routeIdx.set(r.route_id, routes.length);
      routes.push([r.route_short_name || r.route_long_name || '?', routeType(Number(r.route_type) >= 100 ? gtfsExtended(Number(r.route_type)) : Number(r.route_type)), r.is_night === '1', feed.noRouteColors ? '' : (r.route_color || '').toUpperCase(), feed.noRouteColors ? '' : (r.route_text_color || '').toUpperCase(), P + r.route_id]);
    }
    for (const s of table(f['stops.txt'], ['stop_id', 'stop_name', 'stop_lat', 'stop_lon', 'location_type', 'parent_station', 'platform_code', 'zone_id', feed.node ?? 'parent_station'])) {
      if (s.location_type && s.location_type !== '0') continue;
      // node 'name' = podle názvu; 'nameGeo' = podle názvu a čtverce ~1,5 km (stejnojmenné zastávky různých měst se nesloučí)
      let node = feed.node === 'name' ? `n-${slug(s.stop_name)}` : feed.node === 'nameGeo' ? `n-${slug(s.stop_name)}-${Math.round(Number(s.stop_lat) * 70)}-${Math.round(Number(s.stop_lon) * 50)}` : (feed.node && s[feed.node]) || s.parent_station || s.stop_id;
      // 6. položka: 1 = platform_code je číslo koleje (feed s tracks: true, SNCB), jinak nástupiště
      let name = feed.czechNames ? czechName(s.stop_name) : withoutPlatform(s.stop_name);
      if (feed.geoFill) name = name.replace(/,,\s*/, ', ');
      // MHD Brna (IDS JMK) píše zastávky bez obce („Hlavní nádraží“): podle tarifní zóny se obec doplní, ať je v hledání a se stejnou stanicí z jiného zdroje
      if (feed.cityPrefix && !name.includes(',') && feed.cityPrefix.zones.includes(s.zone_id)) name = `${feed.cityPrefix.city}, ${name}`;
      const fix = feed.fill?.get(s.stop_id);
      if (fix === null) continue; // poloha ze zdroje nesedí s řádem (geoFill)
      if (fix) { s.stop_lat = fix[0]; s.stop_lon = fix[1]; if (fix[2]) node = s.stop_id; }
      if (feed.geoFill && !(Number(s.stop_lat) > 40 && Number(s.stop_lon) > 10)) continue; // bez polohy a bez města: zastávka se nepoužije
      stops[P + s.stop_id] = [name, s.platform_code || s.stop_name.match(PLATFORM_SUFFIX)?.[1] || null, P + node, round5(s.stop_lat), round5(s.stop_lon), ...(feed.tracks ? [1] : [])];
    }
    if (f['translations.txt']) {
      for (const r of table(f['translations.txt'], ['table_name', 'field_name', 'language', 'translation', 'field_value'])) {
        if (r.table_name !== 'stops' || r.field_name !== 'stop_name' || !r.field_value || !['fr', 'nl'].includes(r.language)) continue;
        const key = withoutPlatform(r.field_value), value = withoutPlatform(r.translation);
        if (!aliases.has(key)) aliases.set(key, new Set());
        aliases.get(key).add(value);
        if (r.language === 'nl' && !nlNames.has(key)) nlNames.set(key, value);
      }
    }
    const trips = new Map();
    const twins = new Map(); // feed.twinTrips: linka, začátek, čas a konec -> [[id, dny]]
    const skipRoutes = skippedRoutes(f, feed);
    const usedShapes = new Set();
    for (const t of table(f['trips.txt'], ['trip_id', 'route_id', 'service_id', 'trip_headsign', 'trip_short_name', 'shape_id'])) {
      const svc = svcIdx.get(P + t.service_id);
      if (svc === undefined) continue; // v okně nejede
      if (skipRoutes?.has(t.route_id) || copiedTrip(t.trip_id, feed.skipTripsOf)) continue; // viz feed.skipRoutes
      if (t.shape_id) usedShapes.add(t.shape_id);
      trips.set(keep(t.trip_id), { route: routeIdx.get(t.route_id) ?? 0, svc, head: keep(t.trip_headsign), name: keep(t.trip_short_name) || null, shape: keep(t.shape_id) || null, st: [] });
    }
    extras.feed(P, f, routeIdx, trips);
    // trasy jen spojů v okně; body naplocho [pořadí, lat, lon, …] (miliony bodů u De Lijn), seřadit a zjednodušit na konci
    const raw = new Map();
    const onShape = (r) => {
      if (!usedShapes.has(r.shape_id)) return;
      let a = raw.get(r.shape_id);
      if (!a) raw.set(r.shape_id, (a = []));
      a.push(Number(r.shape_pt_sequence), Number(r.shape_pt_lat), Number(r.shape_pt_lon));
    };
    if (src.shapes) src.shapes(onShape);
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
      cur.st.push([keep(st.stop_id), Number(st.stop_sequence), gtfsSeconds(st.arrival_time) ?? dep, dep, st.pickup_type === '1', st.drop_off_type === '1', keep(st.stop_headsign)]);
    };
    if (src.stopTimes) src.stopTimes(onRow);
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
          t.st.push([keep(sid), Number(seq), Number(arr), Number(dep), pick === '1', drop === '1', keep(head)]);
          touched.add(tid);
        }
        rmSync(file);
        for (const tid of touched) finish(tid, trips.get(tid));
      }
      rmSync(spill.dir, { recursive: true, force: true });
    }

    // číslo linky pro porovnání mezi zdroji („MHD 1“ od PID je „1“ v CIS)
    function lineNo(ri) { return String(routes[ri]?.[0] ?? '').replace(/^MHD\s+/, ''); }
    function near(o, a, b) {
      return Number.isFinite(a?.[3]) && Number.isFinite(b?.[3]) && Math.abs(o.lat - a[3]) < 0.004 && Math.abs(o.lon - a[4]) < 0.006 && Math.abs(o.end[0] - b[3]) < 0.004 && Math.abs(o.end[1] - b[4]) < 0.006;
    }

    function finish(tripId, t) {
      if (!t.st.length) return;
      t.st.sort((a, b) => a[1] - b[1]);
      const id = keep(shortTrip(P + tripId));
      if (id !== P + tripId) {
        if (shortSeen.has(id)) throw new Error(`zkrácené ID spoje se opakuje: ${id} (prodloužit HASH_KEPT v proxy/timetable/buckets.js)`);
        shortSeen.add(id);
      }
      const timeline = t.st.filter((s) => !(s[4] && s[5])).map((s) => [P ? keep(P + s[0]) : s[0], s[1], s[2], s[3]]);
      const train = routes[t.route]?.[1] === 'train';
      if (enrich && feed.ownsTrips && train && t.name && timeline.length) {
        const list = held.get(t.name) ?? held.set(t.name, []).get(t.name);
        list.push({ id, mask: services[t.svc][1], covered: new Array(days).fill('0'), svc: t.svc, timeline, emit: (svc) => emit(id, t, timeline, svc, null) });
        return;
      }
      const primary = enrich && feed.primaryTrains && train;
      let swap = null; // pořadí -> zastávka PID
      if (primary && t.name && held.has(t.name)) {
        const mask = services[t.svc][1];
        let best = 0;
        for (const own of held.get(t.name)) {
          const both = [...mask].map((c, d) => (c === '1' && own.mask[d] === '1' ? '1' : '0')).join('');
          if (!both.includes('1')) continue;
          const pairs = matchStops(own.timeline, timeline, stops);
          if (pairs.length < Math.min(2, own.timeline.length)) continue;
          (links.trains[own.id] ??= []).push([id, both, Object.fromEntries(pairs.map(([a, b]) => [own.timeline[a][1], timeline[b][1]]))]);
          for (let d = 0; d < days; d++) if (both[d] === '1') own.covered[d] = '1';
          if (pairs.length > best) { best = pairs.length; swap = new Map(pairs.map(([a, b]) => [timeline[b][1], own.timeline[a][0]])); }
        }
        if (swap) timeline.forEach((s, i) => { const own = swap.get(s[1]); if (own) timeline[i] = [own, s[1], s[2], s[3]]; });
      }
      emit(id, t, timeline, t.svc, swap, primary);
    }

    function emit(id, t, timeline, svc, swap, primary = false) {
      const train = routes[t.route]?.[1] === 'train';
      // Týž vlak dvakrát (IDS JMK má vlaky i v jízdním řádu CZPTT): kdo je ve feedu dřív, vyhrává. Stejný vlak = stejná
      // výchozí zastávka (do ~400 m) a stejný odjezd; feed s skipDuplicateTrains: true ho vynechá.
      if (train && timeline.length) {
        const s0 = stops[timeline[0][0]];
        const at = trainStarts.get(timeline[0][3]);
        if (s0 && Number.isFinite(s0[3])) {
          if (feed.skipDuplicateTrains && at?.some(([la, lo]) => Math.abs(la - s0[3]) < 0.004 && Math.abs(lo - s0[4]) < 0.006)) return;
          // jen vlaky prvních zdrojů: zdroj, který dvojníky vynechává, by jinak shodil i vlastní jiný vlak ze stejné stanice a minuty
          if (!feed.skipDuplicateTrains) { if (at) at.push([s0[3], s0[4]]); else trainStarts.set(timeline[0][3], [[s0[3], s0[4]]]); }
        }
        const pts = trainRuns ? runPoints(timeline) : null;
        if (pts && feed.skipDuplicateTrains) { // zůstanou jen dny, které první zdroj nemá
          const mask = services[svc][1], same = sameRuns(pts, lineNo(t.route));
          const rest = [...mask].map((c, d) => (c === '1' && !same.some((r) => r.mask[d] === '1') ? '1' : '0')).join('');
          if (!rest.includes('1')) return;
          if (rest !== mask) { services.push([`${services[svc][0]}~${id}`, rest]); svc = services.length - 1; }
        } else if (pts) {
          const run = { mask: services[svc][1], pts, line: lineNo(t.route) };
          pts.forEach((p, i) => { for (const k of new Set([p[0], p[3]].map((x) => Math.floor(x / 60)))) (trainRuns.get(k) ?? trainRuns.set(k, []).get(k)).push([run, i]); }); // i podle příjezdu: RJ stojí v Židenicích 6 min
        }
      }
      if ((feed.ownsTrips || feed.ownsStarts) && timeline.length) { // ownsStarts (JMK): jen aby plný feed spoj nezdvojil
        const s0 = stops[timeline[0][0]];
        const s1 = stops[timeline[timeline.length - 1][0]];
        if (Number.isFinite(s0?.[3]) && Number.isFinite(s1?.[3])) { const l = ownedStarts.get(timeline[0][3]) ?? ownedStarts.set(timeline[0][3], []).get(timeline[0][3]); l.push({ lat: s0[3], lon: s0[4], end: [s1[3], s1[4]], mask: services[svc][1], feed, line: lineNo(t.route) }); }
      }
      if (feed.ownsTrips && t.name && routes[t.route]?.[1] === 'train') {
        const own = ownedTrains.get(t.name) ?? ownedTrains.set(t.name, { days: new Uint8Array(days), pts: new Map() }).get(t.name);
        const mask = services[svc][1];
        for (let d = 0; d < mask.length && d < own.days.length; d++) if (mask[d] === '1') own.days[d] = 1;
        for (const s of timeline) { const x = stops[s[0]]; if (Number.isFinite(x?.[3])) own.pts.set(`${Math.round(x[3] / 0.003)}:${Math.round(x[4] / 0.003)}`, [x[3], x[4]]); }
      }
      if (feed.yieldsTrips && !primary && timeline.length) {
        // týž spoj od jiného zdroje (stejné číslo linky, začátek, čas a konec), jen s jiným kalendářem (CIS má navíc třeba
        // 23. 12.): nechají se jen dny, které ten druhý zdroj nemá
        const same = (ownedStarts.get(timeline[0][3]) ?? []).filter((o) => o.feed !== feed && o.line === lineNo(t.route) && near(o, stops[timeline[0][0]], stops[timeline.at(-1)[0]]));
        if (same.length) {
          const mask = services[svc][1];
          const rest = [...mask].map((c, d) => (c === '1' && !same.some((o) => o.mask[d] === '1') ? '1' : '0')).join('');
          if (!rest.includes('1')) return;
          if (rest !== mask) { services.push([`${services[svc][0]}~${id}`, rest]); svc = services.length - 1; }
        }
        const s0 = stops[timeline[0][0]];
        const mask = services[svc][1];
        const s1 = stops[timeline[timeline.length - 1][0]];
        if (Number.isFinite(s0?.[3]) && Number.isFinite(s1?.[3]) && ownedStarts.get(timeline[0][3])?.some((o) => o.feed !== feed && Math.abs(o.lat - s0[3]) < 0.004 && Math.abs(o.lon - s0[4]) < 0.006 && Math.abs(o.end[0] - s1[3]) < 0.004 && Math.abs(o.end[1] - s1[4]) < 0.006 && [...mask].every((c, d) => c !== '1' || o.mask[d] === '1'))) return;
      }
      // zdroj bez trip_headsign (PMDP): směr = konečná
      if (!t.head && timeline.length) t.head = stops[timeline.at(-1)[0]]?.[0] ?? '';
      t.head = keep(withoutPlatform(t.head));
      const rec = [t.route, t.head, t.name, svc, timeline];
      if (feed.twinTrips && timeline.length) {
        const key = `${t.route}|${timeline[0][0]}|${timeline[0][3]}|${timeline.at(-1)[0]}`;
        const l = twins.get(key);
        if (l) l.push([id, services[svc][1]]); else twins.set(key, [[id, services[svc][1]]]);
      }
      if (t.shape && hasShape.has(t.shape)) rec.push(P + t.shape);
      else if (feed.railShapes && railNet && train) {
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
        const stopId = swap?.get(s[1]) ?? (P ? keep(P + s[0]) : s[0]);
        const nodeId = stops[stopId]?.[2];
        if (!nodeId) return;
        // oblast, kterou pokrývá jiný region (vlaky CZPTT v Praze a Středočeském kraji má PID): v tabulích se neukáže,
        // spoj sám (osa, trasa) zůstane celý
        const box = primary ? null : feed.boardsExcludeBox; // sloučené vlaky v oblasti PID tabuli potřebují
        if (box && stops[stopId][3] > box[0] && stops[stopId][3] < box[2] && stops[stopId][4] > box[1] && stops[stopId][4] < box[3]) return;
        // vlak přes česko-slovenskou hranici je v CZPTT i v ŽSR: zastávky cizí země (podle kódu země v ID) se v tabuli vynechají, tabuli má jeho domácí zdroj
        if (feed.boardsExcludeIds && !process.env.NO_BORDER_EXCLUDE && feed.boardsExcludeIds.test(s[0])) return;
        if (feed.yieldsTrips && t.name && ownedTrains.has(t.name)) {
          const own = ownedTrains.get(t.name);
          const mask = services[svc][1];
          if ([...mask].some((c, d) => c === '1' && own.days[d]) && [...own.pts.values()].some(([la, lo]) => Math.abs(la - stops[stopId][3]) < 0.004 && Math.abs(lo - stops[stopId][4]) < 0.006)) return;
        }
        if (!nodes.has(nodeId)) nodes.set(nodeId, { stops: [], stopIdx: new Map(), trips: [], tripIdx: new Map(), rows: [] });
        const n = nodes.get(nodeId);
        if (!n.stopIdx.has(stopId)) { n.stopIdx.set(stopId, n.stops.length); n.stops.push(stopId); }
        if (!n.tripIdx.has(id)) { n.tripIdx.set(id, n.trips.length); n.trips.push([id, t.route, t.head, svc, t.name]); }
        const head = s[6] ? keep(withoutPlatform(s[6])) : '';
        // pole rovnou správné délky: přidání prvku by mu vyhradilo místo pro dvacet
        n.rows.push(head && head !== t.head ? [n.tripIdx.get(id), n.stopIdx.get(stopId), s[3], s[1], head] : [n.tripIdx.get(id), n.stopIdx.get(stopId), s[3], s[1]]);
      });
      t.st = null; // uvolnit
    }
    for (const l of twins.values()) if (new Set(l.map((x) => x[1])).size > 1) links.twins.push(l);
  }
  // vlaky PID, které celostátní zdroj (v některé dny) nemá: zůstanou pod svým ID jen pro ty dny
  let onlyOwn = 0;
  for (const list of held.values()) {
    for (const own of list) {
      const rest = [...own.mask].map((c, d) => (c === '1' && own.covered[d] !== '1' ? '1' : '0')).join('');
      if (!rest.includes('1')) continue;
      let svc = own.svc;
      if (rest !== own.mask) { svc = services.length; services.push([`${services[own.svc][0]}~${own.id}`, rest]); }
      own.emit(svc);
      onlyOwn++;
    }
  }
  if (enrich) console.log(`${region}: vlaky – ${Object.keys(links.trains).length} spojů PID sloučeno s celostátními, ${onlyOwn} zůstává samostatně (aspoň v některé dny)`);
  for (const n of nodes.values()) n.rows.sort((a, b) => a[2] - b[2]);
  if (detours) console.log(`${region}: odklony ${markDetours(tripsOut, nodes, stops, { routes, types: detours })} spojů`);
  const { operators, routeOp, routeWc, trips: extrasOut } = extras.finish({ tripsOut, services, stops, links });
  return {
    meta: { v: 1, region, tz, built: new Date(now).toISOString(), shortIds: 1, base, days, services, routes, ...(operators.length ? { operators, routeOp } : {}), ...(routeWc ? { routeWc } : {}) },
    extras: extrasOut,
    stops,
    nodes: new Map([...nodes].map(([id, n]) => [id, { stops: n.stops, trips: n.trips, rows: n.rows }])),
    trips: tripsOut,
    shapes: shapesOut,
    shapeCount,
    links,
    aliases,
    nlNames,
  };
}

// Stejná zastavení dvou zápisů téhož vlaku: místo do ~600 m a čas do 3 min, v pořadí jízdy. Vrací [[index v a, index v b]].
function matchStops(a, b, stops) {
  const pairs = [];
  let from = 0;
  for (let i = 0; i < a.length; i++) {
    const x = stops[a[i][0]];
    for (let j = from; j < b.length; j++) {
      const y = stops[b[j][0]];
      if (Math.abs(x?.[3] - y?.[3]) < 0.006 && Math.abs(x?.[4] - y?.[4]) < 0.009 && (Math.abs(a[i][3] - b[j][3]) <= 180 || Math.abs(a[i][2] - b[j][2]) <= 180)) {
        pairs.push([i, j]);
        from = j + 1;
        break;
      }
    }
  }
  return pairs;
}

// Autobusy z JDF podle licence a čísla spoje (ID jdf:trip:<licence>:<verze>:[det:]<spoj>), po třech číslicích licence:
// pro živé zdroje, které naše ID neznají (DÚK).
export function cisIndex(trips) {
  const out = new Map();
  for (const bucket of trips ?? []) {
    for (const id of Object.keys(bucket)) {
      const m = id.match(/^jdf:trip:(\d+):[^:]+:(?:det:)?(\d+)$/);
      if (!m) continue;
      const pfx = m[1].slice(0, 3);
      const map = out.get(pfx) ?? out.set(pfx, {}).get(pfx);
      (map[`${m[1]}:${m[2]}`] ??= []).push(id);
    }
  }
  return out;
}

const round5 = (x) => (x === '' ? null : Math.round(Number(x) * 1e5) / 1e5);
const slug = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'x';
export const STOP_TIME_COLS = ['trip_id', 'stop_id', 'stop_sequence', 'arrival_time', 'departure_time', 'pickup_type', 'drop_off_type', 'stop_headsign'];
export const SHAPE_COLS = ['shape_id', 'shape_pt_sequence', 'shape_pt_lat', 'shape_pt_lon'];

// rozšířené typy GTFS (100 železnice, 700 autobus, 900 tramvaj, …) na základní
export function gtfsExtended(t) {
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
  if (built.links && (built.links.twins.length || Object.keys(built.links.trains).length)) await writeFile(join(dir, 'links.json'), JSON.stringify(built.links));
  let bytes = 0;
  for (const [id, n] of built.nodes) {
    const text = JSON.stringify(n);
    bytes += text.length;
    await writeFile(join(dir, 'nodes', `${safeId(id)}.json`), text);
  }
  for (let i = 0; i < built.trips.length; i++) await writeFile(join(dir, 'trips', `${i}.json`), JSON.stringify(built.trips[i]));
  if (built.extras?.some((b) => Object.keys(b).length)) {
    await mkdir(join(dir, 'extras'), { recursive: true });
    for (let i = 0; i < built.extras.length; i++) await writeFile(join(dir, 'extras', `${i}.json`), JSON.stringify(built.extras[i]));
  }
  const trains = trainIndex(built.trips, built.meta.routes);
  if (Object.keys(trains).length) await writeFile(join(dir, 'trains.json'), JSON.stringify(trains));
  const runs = runIndex(built.trips, built.meta.routes);
  if (Object.keys(runs).length) await writeFile(join(dir, 'runs.json'), JSON.stringify(runs));
  const cis = cisIndex(built.trips);
  if (cis.size) await mkdir(join(dir, 'cis'), { recursive: true });
  for (const [pfx, map] of cis) await writeFile(join(dir, 'cis', `${pfx}.json`), JSON.stringify(map));
  // seznam zastávek pro aplikaci (regiony bez vlastního seznamu, config.appStops)
  // „Co pojede?“: regiony se seznamem z dat (appStops), nebo se seznamem, který už má aplikace (exploreStops)
  let list = null;
  if (built.appStops) {
    const pid = await readFile(new URL('../web/public/data/stops-pid.json', import.meta.url), 'utf8').then(JSON.parse).catch(() => null);
    list = appStops({ ...built, tidy: built.exploreOptions?.tidy !== false });
    let base = null;
    if (built.stopsBase) {
      // bez seznamu PID by se změnila čísla pražských zastávek: raději sestavení ukončit a nechat ve vydání předchozí data
      const res = await fetch(built.stopsBase);
      if (!res.ok) throw new Error(`${built.stopsBase}: HTTP ${res.status}`);
      base = await res.json();
      list = mergeBase(list, base);
    }
    if (/^cz/.test(built.meta.region)) list = joinStations(list, new Set(base?.nodes.map((n) => n.id)));
    list = fixPlaces(list, pid);
    await writeFile(join(dir, 'app-stops.json'), JSON.stringify(list));
    await writeFile(join(dir, 'app-stops.v3.json'), JSON.stringify(packStops(list))); // zabalený pro novou aplikaci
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
  let error;
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise((r) => setTimeout(r, 30_000));
    try {
      const res = await fetch(url, { headers: { "User-Agent": "odjezdy-timetable/1", ...headers } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      await mkdir(dirname(cacheFile), { recursive: true });
      await writeFile(cacheFile, buf);
      return buf;
    } catch (e) { error = e; }
  }
  // zdroj má výpadek (KORDIS JMK 17. 12.): raději poslední stažený řád než celý region bez nových dat
  const old = await readFile(cacheFile).catch(() => null);
  if (!old) throw new Error(`${url}: ${error.message}`);
  console.log(`::warning::${url}: ${error.message}, beru dřív stažený soubor`);
  return old;
}

// Zdroj z Národního katalogu otevřených dat (data.slovensko.sk): adresa souboru se mění s každou verzí, proto se hledá
// přes jejich SPARQL (nejnovější distribuce datové sady podle data změny).
// Zastávky bez souřadnic (zdroj píše -1/0): místo se odvodí z názvu obce (před první čárkou) – z ostatních zastávek obce, z GeoNames a z OSM.
// Obcí téhož jména bývá víc (Praha u Lučence × hlavní město, šestkrát Dubová), proto rozhodují sousední zastávky spojů: vezme se obec, do které
// se od nich dá podle řádu dojet. Dřív vyhrála první nalezená a autobus z Lučence „dojel“ za 7 minut na Florenc (22. 12.).
// Kontrolují se tak i souřadnice ze zdroje. Kam se podle řádu dojet nedá, polohu nedostane: raději bez zastávky než na špatném místě.
// texts = [[zdroj, stops.txt, průchod stop_times.txt?]]; bez jízdních řádů platí první kandidát. Vrací Map(zdroj -> Map(zastávka -> [lat, lon] | null)).
const KM = (a, b) => Math.hypot((a[0] - b[0]) * 111.3, (a[1] - b[1]) * 111.3 * Math.cos((a[0] * Math.PI) / 180));
const excess = (km, min) => km - (min + 2) * 2.2 - 5; // o kolik km je to dál, než se dá dojet (130 km/h a rezerva na celé minuty v řádu a střed obce místo zastávky)
const SAME_TOWN_KM = 15;
// Ručně ověřené polohy (config/seed/polohy.json): Map(zdroj -> Map(stop_id -> [lat, lon, sloupek nepatří ke stanici zdroje])); jen když sedí i název
export function knownPlaces(id, stopsText, list) {
  const out = new Map(), mine = list?.[id];
  if (mine) for (const s of table(stopsText, ['stop_id', 'stop_name'])) {
    const p = mine[s.stop_id];
    if (p?.[0] === s.stop_name) out.set(s.stop_id, [p[1], p[2], Boolean(p[4])]);
  }
  for (const k of Object.keys(mine ?? {})) if (!out.has(k)) console.log(`::notice::polohy.json: ${id} ${k} (${mine[k][0]}) už ve zdroji není, záznam jde smazat`);
  return out;
}
export const loadPlaces = (root) => { const f = join(root, 'config', 'seed', 'polohy.json'); return existsSync(f) ? JSON.parse(readSync(f, 'utf8')) : null; };

// Oficiální registr zastávek (jen Slovensko)
export const loadRegister = (root, region) => { const f = join(root, 'config', 'seed', `iscp-${region}.json`); return existsSync(f) ? registerIndex(JSON.parse(readSync(f, 'utf8'))) : null; };

export function geoFill(texts, osm = null, geonames = null, places0 = null, register = null) {
  const ok = (a, b) => Number.isFinite(a) && Number.isFinite(b) && a > 40 && b > 10;
  const key = (name) => norm(String(name).split(',')[0]);
  const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
  const all = new Map(); // „zdroj\tzastávka“ -> { id, sid, name, given, p, near: Map(soused -> nejdelší jízda v min) }
  const sure = new Map(texts.map(([id, text]) => [id, knownPlaces(id, text, places0)]));
  for (const [id, text] of texts) for (const s of table(text, ['stop_id', 'stop_name', 'stop_lat', 'stop_lon'])) {
    const known = sure.get(id).get(s.stop_id), p = known ?? [Number(s.stop_lat), Number(s.stop_lon)], given = ok(...p) ? p : null;
    all.set(`${id}\t${s.stop_id}`, { id, sid: s.stop_id, name: s.stop_name, given, p: given, near: new Map() });
  }
  for (const [id, , stopTimes] of texts) {
    let trip = null, prev = null, at = 0;
    stopTimes?.((r) => {
      const arr = gtfsSeconds(r.arrival_time) ?? gtfsSeconds(r.departure_time);
      const s = all.get(`${id}\t${r.stop_id}`);
      if (arr === null || !s) return;
      if (r.trip_id === trip && prev !== s && arr >= at) {
        const min = (arr - at) / 60;
        if (!(prev.near.get(s) >= min)) { prev.near.set(s, min); s.near.set(prev, min); }
      }
      trip = r.trip_id; prev = s; at = gtfsSeconds(r.departure_time) ?? arr;
    });
  }
  const legs = (s) => [...s.near].filter(([o]) => o.p && o !== s);
  // podíl sousedů, ke kterým se z místa p podle řádu dojet nedá; od poloviny výš je zastávka nejspíš v jiné obci
  const far = (s, p = s.p) => { const l = legs(s); return l.filter(([o, min]) => excess(KM(p, o.p), min) > 0).length / (l.length || 1); };
  const lost = (s) => far(s) >= 0.5;
  const towns = new Map(); // obec -> [[lat, lon] zastávek s polohou]
  for (const s of all.values()) if (s.given) (towns.get(key(s.name)) ?? towns.set(key(s.name), []).get(key(s.name))).push(s);
  const fuzzy = new Map();
  const centers = (s) => {
    const k = key(s.name), groups = [];
    for (const t of towns.get(k) ?? []) {
      if (t === s || t.bad) continue;
      const g = groups.find((x) => KM(x[0], t.given) < SAME_TOWN_KM);
      if (g) g.push(t.given); else groups.push([t.given]);
    }
    const own = groups.sort((a, b) => b.length - a.length).map((g) => [med(g.map((p) => p[0])), med(g.map((p) => p[1]))]);
    let gn = geonames ? namesakes(geonames.get(k)) : [];
    if (geonames && !gn.length) gn = fuzzy.get(k) ?? fuzzy.set(k, townFuzzy(geonames, k)).get(k);
    return [...own, ...gn.filter((g) => !own.some((c) => KM(c, g) < SAME_TOWN_KM / 2)).map((g) => [g[0], g[1]])];
  };
  const places = (s) => (s.places ??= centers(s).map((c) => {
    const r = register && !s.noRegister ? registerLocate(register, s.name, c) : null, o = r ?? (osm && osmLocate(osm, s.name, c));
    return { p: o ?? c, osm: Boolean(o), reg: Boolean(r) };
  }));
  // jak moc se vzdálenosti k sousedům liší od toho, co se za tu dobu obvykle ujede (45 km/h); nedojezdné hodně
  const cost = (s, p) => { const l = legs(s); return l.reduce((sum, [o, min]) => { const km = KM(p, o.p); return sum + Math.abs(Math.log((km + 3) / (min * 0.75 + 3))) + (excess(km, min) > 0 ? 10 : 0); }, 0) / (l.length || 1); };
  const choose = (s) => {
    const list = places(s);
    let best = list[0] ?? null;
    if (list.length > 1 && legs(s).length) for (const c of list) if (cost(s, c.p) < cost(s, best.p) - 0.05) best = c;
    s.p = best?.p ?? null; s.osm = best?.osm ?? false; s.reg = best?.reg ?? false;
  };
  const free = [...all.values()].filter((s) => !s.given);
  const settle = () => {
    // napřed zastávky, u kterých není co vybírat, pak od těch s nejvíc známými sousedy; nakonec se výběr párkrát zpřesní podle všech
    for (const s of free) s.p = null;
    for (const s of free) if (places(s).length === 1) choose(s);
    let rest = free.filter((s) => places(s).length > 1);
    while (rest.length) {
      const ready = rest.filter((s) => legs(s).length);
      for (const s of ready.length ? ready : rest) choose(s);
      rest = ready.length ? rest.filter((s) => !s.p) : [];
    }
    for (let i = 0; i < 5; i++) for (const s of free) if (places(s).length > 1) choose(s);
  };
  settle();
  // souřadnice ze zdroje, které s řádem nesedí: zkusí se stejně jako chybějící
  const wrong = [...all.values()].filter((s) => s.given && lost(s) && centers(s).some((c) => !far(s, c)));
  for (const s of wrong) { s.bad = true; free.push(s); }
  if (wrong.length) { for (const s of free) s.places = null; settle(); }
  // registr má v GPS i chyby: co z něj nesedí s řádem, zkusí se bez něj
  const typo = free.filter((s) => s.reg && s.p && lost(s));
  if (typo.length) { for (const s of typo) s.noRegister = true; for (const s of free) s.places = null; settle(); }
  // zdroj polohu má, ale registr sedí s jízdními dobami zřetelně líp (převod z cp.sk dává i střed obce nebo jinou část obce)
  let better = 0;
  if (register) for (const s of all.values()) {
    if (!s.given || s.bad || s.p !== s.given || sure.get(s.id).has(s.sid) || !legs(s).length) continue;
    const r = registerLocate(register, s.name, s.given);
    if (r && KM(r, s.given) > 0.7 && far(s, r) <= far(s) && cost(s, r) < cost(s, s.given) - 0.1) { s.p = r; s.osm = true; better++; }
  }
  // Odhadnutá poloha (střed obce, podobné jméno v OSM), ke které by se jelo nad 90 km/h: vezme se jiná možnost, a když žádná nesedí,
  // bod mezi sousedními zastávkami podle jízdních dob (zastávka na okraji obce bývá od jejího středu i 5 km).
  const rush = (s, p) => legs(s).filter(([o, min]) => { const km = KM(p, o.p); return km > 2 && km / Math.max(1.5, min) > 1.5; }).length;
  const between = (s) => {
    const l = legs(s).sort((a, b) => a[1] - b[1]).slice(0, 4);
    if (l.length < 2) return null;
    const w = l.map(([, min]) => 1 / Math.max(0.5, min)), sum = w.reduce((a, b) => a + b, 0);
    return [0, 1].map((i) => l.reduce((a, [o], k) => a + o.p[i] * w[k], 0) / sum);
  };
  const moved = new Set();
  for (let i = 0; i < 4; i++) for (const s of free) {
    if (!s.p || sure.get(s.id).has(s.sid)) continue;
    const now = rush(s, s.p), n = legs(s).length;
    if (!now || (s.reg && (n < 2 || now < n))) continue; // registru se věří, dokud nesedí s žádným sousedem
    const mid = between(s), list = [...places(s).map((c) => c.p), ...centers(s), ...(mid ? [mid] : [])];
    const best = list.map((p) => [rush(s, p), cost(s, p), p]).sort((a, b) => a[0] - b[0] || a[1] - b[1])[0];
    if (best && best[0] < (s.reg ? 1 : now)) { s.p = best[2]; moved.add(s); }
  }
  // co pořád nesedí, o polohu přijde (od nejhoršího; sousedé se pak posuzují bez ní)
  let dropped = 0;
  for (;;) {
    const bad = [...all.values()].filter((s) => s.p && lost(s));
    if (!bad.length) break;
    const worst = bad.map((s) => [s, far(s) + (s.given && !s.bad ? 0 : 1)]).sort((a, b) => b[1] - a[1])[0][0];
    worst.p = null; worst.dropped = true; dropped++;
    if (process.env.GEO_DEBUG) console.log('  nesedí s řádem:', worst.id, worst.name, worst.given ?? '');
  }
  const out = new Map(texts.map(([id]) => [id, new Map(sure.get(id))]));
  let byOsm = 0, filled = 0, missing = 0;
  for (const s of all.values()) {
    if ((s.p && s.p === s.given) || sure.get(s.id).has(s.sid)) continue;
    if (s.p) { out.get(s.id).set(s.sid, s.p); if (s.osm) byOsm++; else filled++; continue; }
    if (s.given) out.get(s.id).set(s.sid, null);
    else { missing++; if (process.env.GEO_DEBUG && missing < 25) console.log('  bez polohy:', s.name); }
  }
  console.log(`geoFill: ${byOsm} zastávek bez polohy nalezeno v registru nebo OSM${register ? ` (${better} opraveno registrem, ${moved.size} podle jízdních dob)` : ''}, ${filled} dostalo střed obce, ${missing} zůstává bez polohy; ${wrong.length} mělo ve zdroji polohu jiné obce, ${dropped} s řádem nesedí a vynechají se`);
  return out;
}

export async function catalogUrl(set) {
  const query = `PREFIX dcat: <http://www.w3.org/ns/dcat#> PREFIX dct: <http://purl.org/dc/terms/>
    SELECT ?u ?m WHERE { <${set}> dcat:distribution ?d . ?d dcat:downloadURL ?u . OPTIONAL { ?d dct:modified ?m } }`;
  const res = await fetch(`https://data.slovensko.sk/api/sparql?query=${encodeURIComponent(query)}`, { headers: { Accept: 'application/sparql-results+json', 'User-Agent': 'odjezdy-timetable/1' }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`katalog ${set}: HTTP ${res.status}`);
  const rows = (await res.json()).results.bindings.map((b) => ({ url: b.u.value, at: b.m?.value ?? '' }));
  rows.sort((a, b) => a.at.localeCompare(b.at));
  if (!rows.length) throw new Error(`katalog ${set}: žádný soubor`);
  return rows.at(-1).url;
}

const SMALL = ['stops.txt', 'routes.txt', 'trips.txt', 'calendar.txt', 'calendar_dates.txt', 'translations.txt', 'agency.txt', 'route_sub_agencies.txt', 'transfers.txt'];
// jen vybrané soubory ze zipu jako text (i když leží v podsložce)
function pickFiles(buf, names) {
  const files = unzipSync(new Uint8Array(buf), { filter: (f) => names.includes(f.name.split('/').pop()) });
  return Object.fromEntries(Object.entries(files).map(([name, d]) => [name.split('/').pop(), strFromU8(d)]));
}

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


// Kolik paměti sestavení opravdu potřebuje: největší obsazení haldy hned po velkém úklidu (špička procesu obsahuje i neuklizený odpad).
export const heapNeed = (gcs) => Math.max(0, ...gcs.filter((g) => /Mark/.test(g.gcType)).map((g) => g.afterGC.heapStatistics.usedHeapSize));
export const HEAP_WARN = 0.8; // 6,4 z 8 GB: sváteční špička (asi 4,5) nevaruje a do pádu (asi 94 %) zbývá přes 1 GB
export function heapWarning(region, need, limit) {
  if (need < limit * HEAP_WARN) return null;
  return `${region} potřebuje ${(need / 2 ** 30).toFixed(1)} GB paměti z ${(limit / 2 ** 30).toFixed(1)} GB (${Math.round(100 * need / limit)} %), je čas zvednout limit nebo šetřit`;
}

async function main() {
  const gc = new GCProfiler();
  gc.start();
  const here = dirname(fileURLToPath(import.meta.url));
  const root = join(here, '..');
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : null; };
  const regionId = args.find((a) => !a.startsWith('--') && !args[args.indexOf(a) - 1]?.startsWith('--')) ?? 'pid';
  const config = resolveRegion(JSON.parse(await readFile(join(root, 'config', 'regions.json'), 'utf8')), regionId);
  if (!config) throw new Error(`neznámý region ${regionId}`);
  const out = opt('out') ?? join(root, 'data', 'tt');
  const feeds = [], later = {}; // later: předpona zdroje -> od kdy platí jeho řád (dřívější nemáme)
  const places = loadPlaces(root), known = new Map(); // ručně ověřené polohy
  const stopTexts = []; // zdroje s geoFill: texty stops.txt (doplnění chybějících souřadnic)
  const routeIds = new Map(); // zdroj -> route_id (pro onlyMissingFrom)
  const lineNames = new Map(); // zdroj -> čísla linek (pro skipLinesOf)
  const licences = new Map(); // zdroj -> licence CIS jeho linek (PID je uvádí; pro skipLicencesOf)
  for (const feed of config.feeds) {
    const t0 = Date.now();
    const local = opt('in') && config.feeds.length === 1;
    const path = local ? opt('in') : join(root, 'data', 'cache', `${feed.id}.zip`);
    let src;
    if (local) src = null;
    else if (feed.catalog) src = [await catalogUrl(feed.catalog).catch(async (e) => { if (existsSync(path)) { console.log(`::warning::${e.message}, beru dřív stažený soubor`); return 'cache'; } throw e; }), {}];
    else src = pickSource(feed, process.env);
    let buf = local ? await readFile(path) : src[0] === 'cache' ? await readFile(path) : await loadZip(...src, path);
    // řád, který začíná až v budoucnu, se složí s posledním platným (gtfs-keep.mjs)
    if (!local) { const kept = await keepValid(feed.id, buf, localYmd(Date.now(), config.tz), join(root, 'data', 'cache')); buf = kept.buf; if (kept.later && feed.prefix) later[feed.prefix] = kept.later; }
    // tady jen to málo, co potřebují další zdroje; celý zdroj se rozbalí až v buildRegion (open)
    const files = pickFiles(buf, feed.geoFill || places?.[feed.id] ? ['routes.txt', 'route_sub_agencies.txt', 'stops.txt'] : ['routes.txt', 'route_sub_agencies.txt']);
    if (places?.[feed.id] && !feed.geoFill) known.set(feed.id, knownPlaces(feed.id, files['stops.txt'], places));
    if (feed.geoFill) stopTexts.push([feed.id, files['stops.txt'], readGtfsZip(buf).stopTimes]);
    if (config.feeds.some((f) => f.onlyMissingFrom === feed.id)) routeIds.set(feed.id, new Set([...table(files['routes.txt'], ['route_id'])].map((r) => r.route_id)));
    if (config.feeds.some((f) => f.skipLinesOf?.feed === feed.id)) lineNames.set(feed.id, new Set([...table(files['routes.txt'], ['route_short_name'])].map((r) => r.route_short_name)));
    if (files['route_sub_agencies.txt']) licences.set(feed.id, new Set([...table(files['route_sub_agencies.txt'], ['route_licence_number'])].map((r) => r.route_licence_number)));
    const skipLicences = licences.get(feed.skipLicencesOf) ?? null; // region bez PID: nic se nevynechává
    const skipLines = feed.skipLinesOf ? { licence: new RegExp(feed.skipLinesOf.licence), names: lineNames.get(feed.skipLinesOf.feed) ?? new Set() } : null;
    feeds.push({ prefix: feed.prefix ?? '', skipLicences, skipTripsOf: skipLicences ? feed.skipLicencesOf : null, skipLines, skipRoutes: feed.onlyMissingFrom ? routeIds.get(feed.onlyMissingFrom) : null, ownsStarts: feed.ownsStarts === true, node: feed.node, czechNames: feed.czechNames === true, cityPrefix: feed.cityPrefix ?? null, skipDuplicateTrains: feed.skipDuplicateTrains === true, noRouteColors: feed.noRouteColors === true, ownsTrips: feed.ownsTrips === true, primaryTrains: feed.primaryTrains === true, twinTrips: feed.twinTrips === true, yieldsTrips: feed.yieldsTrips === true, boardsExcludeBox: feed.boardsExcludeBox ?? null, grouped: feed.grouped, railShapes: feed.railShapes === true, geoFill: feed.geoFill === true, boardsExcludeIds: feed.boardsExcludeIds ? new RegExp(feed.boardsExcludeIds) : null, tracks: feed.tracks === true, open: () => readGtfsZip(readSync(path)) });
    console.log(`${feed.id}: ${(buf.length / 1e6).toFixed(1)} MB, ${Date.now() - t0} ms`);
  }
  // --download-only: jen stáhnout zdroje do data/cache (hledání spojení je potřebuje, když se region ten den už sestavil dřív)
  if (args.includes('--download-only')) { console.log(`${regionId}: zdroje stažené`); return; }
  const osmBox = config.osmStops;
  // uložené výchozí soubory (config/seed): Overpass z GitHubu často selže, cache se pak naplní z nich
  for (const n of [`osm-stops-${regionId}.json`, `obce-${regionId}.json`]) {
    const dst = join(root, 'data', 'cache', n), src = join(root, 'config', 'seed', n);
    if (!existsSync(dst) && existsSync(src)) { await mkdir(dirname(dst), { recursive: true }); await copyFile(src, dst); }
  }
  const osm = stopTexts.length && osmBox && !process.env.NO_OSM_STOPS ? osmIndex(await loadOsmStops(osmBox, join(root, 'data', 'cache', `osm-stops-${regionId}.json`))) : null;
  const geonames = stopTexts.length && osmBox ? await loadGeoNamesTowns(join(root, 'data', 'cache', `obce-${regionId}.json`)) : null;
  const fills = stopTexts.length ? geoFill(stopTexts, osm, geonames, places, loadRegister(root, regionId)) : null;
  for (const f of feeds) { const id = config.feeds[feeds.indexOf(f)].id; f.fill = fills?.get(id) ?? known.get(id) ?? null; }
  // koleje z OSM pro vlaky bez tvarů (config: railShapes u zdroje, railBbox u regionu); bez nich zůstanou spojnice zastávek
  const railNet = config.railBbox && config.feeds.some((f) => f.railShapes) && !process.env.NO_RAIL_SHAPES
    ? await loadRailNet(config.railBbox, join(root, 'data', 'cache', `rail-${regionId}.json`), { storedFile: join(root, 'config', 'rail', `rail-${regionId}.json`) }) : null;
  const t1 = Date.now();
  const built = buildRegion({ region: regionId, tz: config.tz, feeds, days: Number(opt('days')) || config.days, detours: Array.isArray(config.detours) ? config.detours : null, railNet });
  built.appStops = config.appStops === true;
  if (Object.keys(later).length) built.meta.later = later; // server to pošle s odjezdy, aplikace pak netvrdí, že nic nejede
  built.stopsBase = config.stopsBase ?? null;
  // EXPLORE_STOPS_PID apod.: jiná adresa seznamu zastávek (vlastní server místo testovací aplikace)
  built.exploreStops = process.env[`EXPLORE_STOPS_${regionId.toUpperCase()}`] ?? config.exploreStops ?? null;
  built.exploreOptions = config.explore;
  const res = await writeRegion(out, built);
  const need = heapNeed(gc.stop()?.statistics ?? []), limit = getHeapStatistics().heap_size_limit;
  console.log(`špička paměti procesu: ${Math.round(process.resourceUsage().maxRSS / 1024)} MB, potřebná data ${Math.round(need / 2 ** 20)} z ${Math.round(limit / 2 ** 20)} MB`);
  // MEM_WARN: soubor, podle kterého workflow po vydání dat upozorní (deploy/data-repo/data.yml)
  const low = heapWarning(regionId, need, limit);
  if (low) { console.log(`::warning::${low}`); if (process.env.MEM_WARN) await appendFile(process.env.MEM_WARN, `${low}\n`); }
  console.log(`${regionId}: ${res.nodes} uzlů (${res.nodeMB} MB), ${res.shapes} tras (${res.shapeMB} MB), ${built.meta.services.length} služeb, ${Date.now() - t1} ms -> ${res.dir}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
