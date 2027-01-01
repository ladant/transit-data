// GTFS (zip) -> vstup pro buildNet. Pro měření a pozdější sestavení balíčku; používá čtečky ze scripts/build-timetable.mjs.
import { scopeOfPrefix } from '../countries.js';
import { readFileSync } from 'node:fs';
import { makeBuilder } from './net.js';
import { shortTrip } from '../timetable/buckets.js';
import { readGtfsZip, table, serviceMasks, gtfsExtended, skippedRoutes, copiedTrip } from '../../scripts/build-timetable.mjs';
import { routeType, withoutPlatform } from '../format.js';
import { filterKind } from '../../web/src/core.js';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { distM, walkSecs, WALK_BASE, defaultChange, nameGroups, readTransfers } from './transfer.js';
import { stationPaths, entranceTransfers } from './pathways.js';

// rozsah linky jako v aplikaci (klíč skryté linky „be:sncb:IC“); neznámý zdroj = „pid“
// rozsahy linek jako v aplikaci (format.js lineScope), ať skrytá linka platí i v hledání; u JDF podle čísla licence
const SCOPES = { 'cz-czptt': 'cz:czptt', 'cz-jmk': 'cz:jmk', 'be-nmbssncb': 'be:sncb', 'be-delijn': 'be:delijn', 'be-tec': 'be:tec', 'be-stibmivb': 'be:stib' };

// STIB nemá v ID předponu, v aplikaci (config/regions.json) ji dostává
// Kdo spoj provozuje, když zdroj nerozlišuje dopravce: integrovaný systém nebo jediný dopravce (uživatel 13. 12.)
const SYSTEM = { 'be-nmbssncb': 'SNCB', 'be-delijn': 'De Lijn', 'be-tec': 'TEC', 'be-stibmivb': 'STIB', pid: 'PID', 'cz-jmk': 'IDS JMK' };

const COVERS = { 'cz-czptt': 'vlaky', 'cz-jdf': 'linkové autobusy' };

// Celostátní řád vlaků: když je mezi zdroji, vlaky z ostatních (PID, JMK) se vynechají, jinak by byly v seznamu dvakrát
const ALL_TRAINS = 'cz-czptt';

// Pravidla proti dvojitým spojům mezi zdroji – stejná jako u tabulí (config/regions.json, podle názvu zipu = id zdroje)
export const RULES_FILE = fileURLToPath(new URL('../../config/regions.json', import.meta.url));
// Předpona ID zastávek a spojů podle zdroje (STIB, JMK a Slovensko ji dostávají až v aplikaci, config/regions.json: feed.prefix)
// a rozsah skryté linky u Slovenska ('sk:zsr:' -> 'sk:zsr'); zdroj = název zipu
const configFeeds = () => new Map(Object.values(JSON.parse(readFileSync(RULES_FILE, 'utf8'))).flatMap((r) => r.feeds ?? []).filter((f) => f.prefix).map((f) => [f.id, f.prefix]));
const PREFIX = Object.fromEntries(configFeeds());
// Zdroje bez polohy zastávek (config: geoFill, slovenské autobusy z CIS): poloha se doplní z OSM a měst (opts.fills, scripts/build-search.mjs),
// zastávka bez ní se nepoužije – stejně jako v seznamu zastávek aplikace. Jinak by všechny skončily na (0, 0) a hledání by nepřestupů zahltily.
const GEO_FILL = new Set(Object.values(JSON.parse(readFileSync(RULES_FILE, 'utf8'))).flatMap((r) => r.feeds ?? []).filter((f) => f.geoFill).map((f) => f.id));
const ownScope = (id) => scopeOfPrefix(PREFIX[id]); // zdroje dalších zemí (sk:zsr: → sk:zsr)
const feedRules = () => new Map(Object.values(JSON.parse(readFileSync(RULES_FILE, 'utf8'))).flatMap((r) => r.feeds ?? []).filter((f) => f.skipLicencesOf || f.onlyMissingFrom || f.skipLinesOf).map((f) => [f.id, f]));

const ymd = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`; };
const secs = (s) => { if (!s) return -1; const a = s.split(':'); return +a[0] * 3600 + +a[1] * 60 + (+a[2] || 0); };

// Vrací { net, stops, base }. Celé stop_times se v paměti nedrží jako text (De Lijn 1,7 GB), jen jako čísla.
export function buildFromGtfs(zipPath, opts = {}) {
  const paths = Array.isArray(zipPath) ? zipPath : [zipPath];
  const { base = ymd(Date.now()), days = 14, keepIds = false, fills = null, nearM = 500, farM = 1000, railM = 400, trainM = 1000 } = opts;
  const rail = paths.some((p) => basename(p, '.zip') === ALL_TRAINS);
  // metry chůze mezi dvěma místy: po chodnících (opts.walk, viz walk.js), jinak vzdušnou čarou
  const walk = (a, b) => opts.walk?.(a, b) ?? distM(a, b);
  const stops = [], nodes = [], services = [], transfers = [], lines = [], lineNo = new Map(), stopWc = [];
  const builder = makeBuilder({ nodes, days, services, lines, keepIds });
  const official = { stop: new Map(), node: new Map() }; // nejkratší přestup podle dopravce (s)
  const inside = []; // přestupy uvnitř stanic podle cest v datech
  const links = new Map(); // „a b“ -> pěší přestup z transfers.txt (s), 0 = dopravce čas neříká
  const rules = feedRules(), seen = new Map(); // zdroj -> co z něj potřebují pravidla pozdějších (proto záleží na pořadí zipů)
  const last = new Map(); // dopravce -> poslední den okna, na který má v řádech aspoň jeden spoj
  paths.forEach((p, f) => {
    const n0 = services.length, name = SYSTEM[basename(p, '.zip')] ?? COVERS[basename(p, '.zip')];
    addFeed(builder, p, f, { rules, seen, official, links, inside, base, days, stops, nodes, services, transfers, lines, lineNo, stopWc, scope: opts.scope ?? SCOPES[basename(p, '.zip')] ?? ownScope(basename(p, '.zip')) ?? 'pid', idPrefix: PREFIX[basename(p, '.zip')] ?? '', noTrains: rail && basename(p, '.zip') !== ALL_TRAINS && !ownScope(basename(p, '.zip')), fill: fills?.get(basename(p, '.zip')) ?? null, prefix: paths.length > 1 });
    const any = services.slice(n0).reduce((a, m) => (a | m) >>> 0, 0);
    if (name && any) last.set(name, Math.max(last.get(name) ?? 0, 31 - Math.clz32(any)));
  });
  const ends = [...last].filter(([, d]) => d < days - 1); // jen ti, komu řády končí dřív než okno
  // pořadí rozhoduje (pozdější přepíše): odhad podle vzdálenosti, pak co říká dopravce
  nodeTransfers(stops, transfers, walk);
  nearTransfers(stops, transfers, walk, nearM);
  // k vlaku a metru se chodí i z větší dálky; bez přímé dvojice by se to skládalo přes mezizastávky, nebo vůbec nešlo
  nearTransfers(stops, transfers, walk, railM, (s) => s.rail);
  // na nádraží se dojde i kilometr, když je to jistější než autobus
  nearTransfers(stops, transfers, walk, trainM, (s) => s.train, stationPoints(stops));
  for (const [key, sec] of links) {
    const [a, b] = key.split(' ').map(Number);
    const m = distM(stops[a], stops[b]);
    if (stops[a].exits || stops[b].exits) continue; // k nástupišti s cestami se chodí jen přes vchody
    if (sec || !(m > 1000)) transfers.push({ from: a, to: b, sec: sec || walkSecs(walk(stops[a], stops[b])) });
  }
  const indoor = stops.map((s, i) => i).filter((i) => stops[i].exits);
  entranceTransfers(stops, indoor, transfers, walk);
  transfers.push(...inside);
  // „delší přesun pěšky“: i ostatní zastávky do farM, hledání je použije jen na přání
  const far = [];
  nearTransfers(stops, far, walk, farM);
  noWalkInto(stops, transfers, far);
  const platforms = new Map();
  for (const s of stops) platforms.set(s.node, (platforms.get(s.node) ?? 0) + 1);
  const change = stops.map((s, i) => official.stop.get(i) ?? official.node.get(s.node) ?? defaultChange(s.train, platforms.get(s.node)));
  return { net: builder.finish({ through: opts.through, transfers, far, change, stopWc: stopWc.some(Boolean) ? stopWc : null, hop: WALK_BASE, coords: { lat: stops.map((s) => s.lat || 0), lon: stops.map((s) => s.lon || 0) } }), stops, base, ends };
}

// Uzavřené areály (config/walk-blocked.json): pěší přestup mezi zastávkou areálu a zastávkou mimo něj se ruší
// (mapa tam plot nebo zákaz vstupu nezná); mezi zastávkami uvnitř areálu zůstává. Spoj se pak hledá jinou cestou (bus).
export const BLOCKED_FILE = fileURLToPath(new URL('../../config/walk-blocked.json', import.meta.url));
function noWalkInto(stops, ...lists) {
  const areas = JSON.parse(readFileSync(BLOCKED_FILE, 'utf8')).map((a) => a.stops);
  const area = (i) => areas.findIndex((ids) => ids.some((x) => stops[i].id.includes(x)));
  const mark = stops.map((_, i) => area(i));
  for (const list of lists) {
    let k = 0; // na místě (miliony položek, push(...pole) by přetekl zásobník)
    for (const t of list) if (mark[t.from] === mark[t.to]) list[k++] = t;
    list.length = k;
  }
}

// mezi zastávkami téže stanice podle vzdálenosti (tramvaj před nádražím vs. metro není totéž co dvě hrany nástupiště)
function nodeTransfers(stops, transfers, walk) {
  const byNode = new Map();
  stops.forEach((s, i) => (byNode.get(s.node) ?? byNode.set(s.node, []).get(s.node)).push(i));
  for (const list of byNode.values()) {
    if (list.length < 2 || list.length > 60) continue;
    for (const a of list) for (const b of list) if (a !== b && !stops[a].exits && !stops[b].exits) transfers.push({ from: a, to: b, sec: walkSecs(walk(stops[a], stops[b]), 0) });
  }
}

// zastávky různých stanic do ${nearM} m od sebe: pěší přestup (jinak by se nenašel přestup mezi dopravci ani přes ulici)
// U malého nádraží (do 10 nástupišť) se k vlaku měří na nejbližší bod stanice, ne doprostřed dlouhého nástupiště:
// jinak vyjde tramvaj před Etterbeekem na 4,5 minuty.
function stationPoints(stops) {
  const byNode = new Map();
  for (const s of stops) if (s.train) (byNode.get(s.node) ?? byNode.set(s.node, []).get(s.node)).push(s);
  return (s) => { const list = s.train ? byNode.get(s.node) : null; return list && list.length <= 10 ? list : [s]; };
}

// Koho spojit, rozhoduje vzdušná čára (do nearM); jak dlouho se jde, rozhodují chodníky.
function nearTransfers(stops, transfers, walk, nearM, only = null, points = null) {
  // hrana buňky aspoň nearM i na šířku
  const cell = Math.max(0.0025, nearM / 65_000), grid = new Map();
  const key = (x, y) => x * 100003 + y;
  stops.forEach((s, i) => { if (Number.isFinite(s.lat)) { const k = key(Math.floor(s.lat / cell), Math.floor(s.lon / cell)); (grid.get(k) ?? grid.set(k, []).get(k)).push(i); } });
  const kx = 111_320 * Math.cos(50 * Math.PI / 180), ky = 111_320;
  for (const [k, list] of grid) {
    const cx = Math.floor(k / 100003), cy = k - cx * 100003;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const o = grid.get(key(cx + dx, cy + dy));
      if (!o) continue;
      for (const a of list) for (const b of o) {
        if (a === b || stops[a].node === stops[b].node || stops[a].exits || stops[b].exits || (only && !only(stops[a]) && !only(stops[b]))) continue;
        let m = Math.hypot((stops[a].lat - stops[b].lat) * ky, (stops[a].lon - stops[b].lon) * kx);
        if (points && m <= nearM) for (const x of points(stops[a])) for (const y of points(stops[b])) m = Math.min(m, Math.hypot((x.lat - y.lat) * ky, (x.lon - y.lon) * kx));
        if (m > nearM) continue;
        let w = Infinity;
        for (const x of points ? points(stops[a]) : [stops[a]]) for (const y of points ? points(stops[b]) : [stops[b]]) w = Math.min(w, walk(x, y));
        transfers.push({ from: a, to: b, sec: walkSecs(w) });
      }
    }
  }
}

function addFeed(builder, zipPath, feed, { rules, seen, official, links, inside, base, days, stops, nodes, services, lines, lineNo, stopWc, scope, idPrefix, prefix, noTrains, fill }) {
  const { files, stopTimes } = readGtfsZip(readFileSync(zipPath), ['transfers.txt', 'pathways.txt', 'vehicle_boardings.txt']);
  const id = basename(zipPath, '.zip'), rule = rules.get(id);
  const twin = seen.get(rule?.onlyMissingFrom); // zkrácená verze téhož zdroje: stejné zastávky se nezakládají podruhé
  const stopIdx = new Map(), parents = new Map();
  const first = stops.length;
  const rows = [...table(files['stops.txt'], ['stop_id', 'stop_name', 'stop_lat', 'stop_lon', 'parent_station', 'location_type', 'wheelchair_boarding'])];
  const paths = stationPaths(rows, [...table(files['pathways.txt'], ['from_stop_id', 'to_stop_id', 'pathway_mode', 'is_bidirectional', 'traversal_time', 'stair_count', 'signposted_as', 'reversed_signposted_as'])], [...table(files['vehicle_boardings.txt'] ?? '', ['child_sequence', 'boarding_area_id'])]);
  // nástupiště bez vlastního údaje ho má podle GTFS po stanici
  const wcOf = new Map(rows.map((s) => [s.stop_id, Number(s.wheelchair_boarding) || 0]));
  for (const s of rows) {
    if (s.location_type === '1' || s.location_type === '3' || s.location_type === '4') continue;
    const known = twin?.stopIdx.get(s.stop_id);
    if (known !== undefined) { stopIdx.set(s.stop_id, known); continue; }
    const fix = fill?.get(s.stop_id);
    if (fix === null) continue; // poloha ze zdroje nesedí s řádem (geoFill)
    if (fix) { s.stop_lat = fix[0]; s.stop_lon = fix[1]; if (fix[2]) s.parent_station = ''; } // fix[2]: sloupek patří jiné obci než stanice zdroje
    if (GEO_FILL.has(id) && !(Number(s.stop_lat) > 40 && Number(s.stop_lon) > 10)) continue; // bez polohy a bez města se nepoužije
    stopIdx.set(s.stop_id, stops.length);
    stops.push({ id: idPrefix + s.stop_id, name: withoutPlatform(GEO_FILL.has(id) ? s.stop_name.replace(/,,\s*/, ', ') : s.stop_name), lat: +s.stop_lat, lon: +s.stop_lon, node: s.parent_station, feed });
    stopWc.push(wcOf.get(s.stop_id) || wcOf.get(s.parent_station) || 0);
  }
  for (const [id, exits] of paths.exits) if (stopIdx.has(id)) stops[stopIdx.get(id)].exits = exits;
  for (const [a, b, , sign] of paths.inside) if (sign && stopIdx.has(a) && stopIdx.has(b)) (stops[stopIdx.get(a)].signs ??= {})[stops[stopIdx.get(b)].id] = sign;
  for (const [a, b, , sign, cars] of paths.inside) if (sign && cars && stopIdx.has(a) && stopIdx.has(b)) (stops[stopIdx.get(a)].cars ??= {})[stops[stopIdx.get(b)].id] = cars;
  // vchody bez popsaných cest (STIB): jen pro pokyn, kterým jít; na hledání nemají vliv
  const entrances = new Map();
  for (const s of rows) if (s.location_type === '2' && s.parent_station && s.stop_name) (entrances.get(s.parent_station) ?? entrances.set(s.parent_station, []).get(s.parent_station)).push({ lat: +s.stop_lat, lon: +s.stop_lon, name: s.stop_name });
  for (const s of rows) if (stopIdx.has(s.stop_id) && !paths.exits.has(s.stop_id) && entrances.has(s.parent_station)) stops[stopIdx.get(s.stop_id)].doors = entrances.get(s.parent_station);
  for (const [a, b, sec] of paths.inside) if (stopIdx.has(a) && stopIdx.has(b)) inside.push({ from: stopIdx.get(a), to: stopIdx.get(b), sec: Math.round(sec) });
  const own = stops.slice(first), loose = own.filter((s) => !s.node);
  nameGroups(loose).forEach((node, i) => { loose[i].node = node; });
  for (const s of own) {
    const parent = s.node;
    if (prefix) s.node = twin?.parents.get(parent) ?? `${feed}:${parent}`;
    parents.set(parent, s.node);
    nodes.push(s.node);
  }
  const masks = serviceMasks(files, base, days);
  const svcIdx = new Map();
  const svcOf = (id) => {
    let i = svcIdx.get(id);
    if (i === undefined) {
      const m = masks.get(id) ?? [];
      let b = 0;
      for (let k = 0; k < days; k++) if (m[k]) b |= 1 << k;
      i = services.length; services.push(b >>> 0); svcIdx.set(id, i);
    }
    return i;
  };
  const routeLine = new Map();
  // dopravce a trasa linky jen u zdrojů s více dopravci (JDF, CZPTT): „200“ bez nich u dálkové linky nic neřekne
  const agencies = new Map([...table(files['agency.txt'] ?? '', ['agency_id', 'agency_name'])].map((a) => [a.agency_id, a.agency_name.replace(/,?\s*(a\.\s?s\.|s\.\s?r\.\s?o\.|spol\. s r\.o\.|z\.s\.)$/i, '')]));
  for (const r of table(files['routes.txt'], ['route_id', 'agency_id', 'route_short_name', 'route_long_name', 'route_type', 'route_color', 'route_text_color'])) {
    const type = Number(r.route_type);
    const licence = /^jdf:route:(\d+)/.exec(r.route_id)?.[1];
    const line = { scope: licence ? `cz:jdf-${licence}` : scope, name: r.route_short_name || r.route_long_name || '?', kind: filterKind(routeType(type >= 100 ? gtfsExtended(type) : type)),
      ...(SYSTEM[id] ? { carrier: SYSTEM[id] } : agencies.size > 1 && agencies.has(r.agency_id) ? { carrier: agencies.get(r.agency_id), route: r.route_long_name } : {}),
      ...(r.route_color ? { color: r.route_color.toUpperCase(), textColor: (r.route_text_color || '').toUpperCase() } : {}) };
    const key = `${line.scope}|${line.name}|${line.kind}|${line.carrier ?? ''}|${line.route ?? ''}`;
    let n = lineNo.get(key);
    if (n === undefined) { lineNo.set(key, (n = lines.length)); lines.push(line); }
    routeLine.set(r.route_id, n);
  }
  const names = (col, file) => new Set([...table(files[file] ?? '', [col])].map((r) => r[col]));
  seen.set(id, { stopIdx, parents, routes: names('route_id', 'routes.txt'), lineNames: names('route_short_name', 'routes.txt'), licences: names('route_licence_number', 'route_sub_agencies.txt') });
  const other = rule?.skipLinesOf && seen.get(rule.skipLinesOf.feed);
  const skip = rule && skippedRoutes(files, {
    skipRoutes: twin?.routes,
    skipLicences: seen.get(rule.skipLicencesOf)?.licences,
    skipLines: other && { licence: new RegExp(rule.skipLinesOf.licence), names: other.lineNames },
  });
  const owner = seen.get(rule?.skipLicencesOf)?.licences ? rule.skipLicencesOf : null;
  const tripSvc = new Map(), tripLine = new Map(), tripWc = new Map();
  for (const t of table(files['trips.txt'], ['trip_id', 'service_id', 'route_id', 'wheelchair_accessible'])) { if (skip?.has(t.route_id) || copiedTrip(t.trip_id, owner) || (noTrains && lines[routeLine.get(t.route_id)]?.kind === 'train')) continue; tripSvc.set(t.trip_id, svcOf(t.service_id)); tripLine.set(t.trip_id, routeLine.get(t.route_id) ?? 0); if (t.wheelchair_accessible === '1' || t.wheelchair_accessible === '2') tripWc.set(t.trip_id, Number(t.wheelchair_accessible)); }

  // Řádky jednoho spoje nemusí jít po sobě (SNCB od 12. 12., De Lijn a TEC vždy): nejdřív se posbírají do
  // číselných polí (21 B na řádek), pak se po spojích seřadí podle stop_sequence a teprve potom jdou do builderu.
  const ids = [...tripSvc.keys()];
  const tripNo = new Map(ids.map((id, i) => [id, i]));
  const SIZE = 1 << 18, chunks = [];
  const count = new Int32Array(ids.length);
  let total = 0;
  stopTimes((r) => {
    const tr = tripNo.get(r.trip_id), si = stopIdx.get(r.stop_id);
    if (tr === undefined || si === undefined) return;
    let a = secs(r.arrival_time), d = secs(r.departure_time);
    if (a < 0 && d < 0) return; // bez času (interpolované zastávky) se vynechá
    if (a < 0) a = d;
    if (d < 0) d = a;
    const k = total % SIZE;
    if (!k) chunks.push({ t: new Int32Array(SIZE), s: new Int32Array(SIZE), a: new Int32Array(SIZE), d: new Int32Array(SIZE), q: new Int32Array(SIZE), f: new Uint8Array(SIZE) });
    const c = chunks[chunks.length - 1];
    c.t[k] = tr; c.s[k] = si; c.a[k] = a; c.d[k] = d; c.q[k] = +r.stop_sequence || 0;
    c.f[k] = (r.pickup_type === '1' ? 0 : 1) | (r.drop_off_type === '1' ? 0 : 2);
    count[tr]++; total++;
  });
  const end = new Int32Array(ids.length);
  for (let i = 0, sum = 0; i < ids.length; i++) { end[i] = sum; sum += count[i]; }
  const order = new Int32Array(total);
  for (let n = 0; n < total; n++) order[end[chunks[n >>> 18].t[n % SIZE]]++] = n;
  const get = (n, key) => chunks[n >>> 18][key][n % SIZE];
  for (let i = 0; i < ids.length; i++) {
    if (count[i] < 2) continue;
    const rows = Array.from(order.subarray(end[i] - count[i], end[i])).sort((x, y) => get(x, 'q') - get(y, 'q'));
    const kind = lines[tripLine.get(ids[i])]?.kind;
    if (kind === 'train' || kind === 'metro') for (const n of rows) { const s = stops[get(n, 's')]; s.rail = true; if (kind === 'train') s.train = true; }
    builder.addTrip(shortTrip(idPrefix + ids[i]), tripSvc.get(ids[i]), rows.map((n) => get(n, 's')), rows.map((n) => get(n, 'a')), rows.map((n) => get(n, 'd')), rows.map((n) => get(n, 'f')), rows.map((n) => get(n, 'q')), tripLine.get(ids[i]), tripWc.get(ids[i]) ?? 0);
  }

  readTransfers(table(files['transfers.txt'], ['from_stop_id', 'to_stop_id', 'transfer_type', 'min_transfer_time', 'from_trip_id', 'to_trip_id', 'from_route_id', 'to_route_id']), { stops, stopIdx, official, links });
}
