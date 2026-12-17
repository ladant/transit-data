// Data režimu „Co pojede?“ pro regiony se seznamem zastávek z app-stops.mjs (Belgie). Na rozdíl od
// scripts/build-explore.mjs (PID, přímo z GTFS) vychází z už sestaveného jízdního řádu, takže zvládne víc
// dopravců i nesetříděné zdroje. Formát výstupu je stejný (popis v build-explore.mjs), aplikace počítá stejně.
// Rozdíl: nástup/výstup se neví po jednotlivých zastaveních, bere se nástup všude kromě konečné a výstup
// všude kromě výchozí.
import { writeFile, mkdir } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { encode } from '../proxy/polyline.js';
import { titleCase } from '../proxy/timetable/names.js';
import { bucketOf } from '../proxy/timetable/buckets.js';
import { lineScope } from '../proxy/format.js';
import { createSpots } from './explore-spots.mjs';

const GRID = [0.1, 0.15];
const TILE_MAX_GZIP = 200_000;
const TILE_MAX_DEPTH = 5;
// pořadí bitů jako FILTER_KINDS v web/src/core.js (hlídá test)
export const KINDS = ['tram', 'bus', 'trolleybus', 'train', 'metro', 'other'];
const kindBit = (type) => {
  const k = String(type).startsWith('metro') ? 'metro' : type;
  return 1 << (KINDS.includes(k) ? KINDS.indexOf(k) : KINDS.indexOf('other'));
};
const cell = (v, step) => Math.floor(Number((v / step).toFixed(9)));
const ymdIso = (ymd) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
const addIso = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

const maskB64 = (bits) => {
  const bytes = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) if (bits[i] === '1') bytes[i >> 3] |= 1 << (i & 7);
  return Buffer.from(bytes).toString('base64');
};

function tileBbox(key) {
  const p = key.split('_').map(Number);
  let s = p[0] * GRID[0];
  let w = p[1] * GRID[1];
  let [h, wd] = GRID;
  for (const q of p.slice(2)) {
    h /= 2;
    wd /= 2;
    if (q >= 2) s += h;
    if (q % 2 === 1) w += wd;
  }
  return [s, w, s + h, w + wd];
}

class Interner {
  constructor() { this.items = []; this.index = new Map(); }
  get(v) {
    let i = this.index.get(v);
    if (i === undefined) { i = this.items.length; this.items.push(v); this.index.set(v, i); }
    return i;
  }
}

// Rostoucí řada celých čísel mimo haldu V8: všechna zastavení všech spojů v obyčejných polích zabírala několik GB.
class Ints {
  constructor() { this.a = new Int32Array(18); this.length = 0; }
  push9(...v) {
    if (this.length + 9 > this.a.length) { const next = new Int32Array(this.a.length * 2); next.set(this.a); this.a = next; }
    for (let i = 0; i < 9; i++) this.a[this.length++] = v[i];
  }
}

// built = výsledek buildRegion, stopList = výsledek appStops (uzly se stejnými ID jako tabule)
export function appExplore(built, stopList, { view = { center: [4.35, 50.85], zoom: 10 }, name = 'Belgie', license = 'CC BY 4.0', alerts = '', tidy = true } = {}) {
  const clean = tidy ? titleCase : (s) => s; // velká písmena upravit jen u belgických dopravců (v PID je „OC“ správně)
  const { meta, stops } = built;
  const byStop = new Map();
  for (const node of stopList.nodes) for (const s of node.s) for (const g of s.g) byStop.set(g, node);

  const routes = [];
  const routeIdx = new Map(); // linka|druh|noční|čí -> index (stejná linka u víc záznamů routes.txt jen jednou)
  // 6. položka: rozsah skryté linky (format.js lineScope), jen když se liší od regionu dat
  const useRoute = (i, scope) => {
    const [line, type, night, color = '', text = ''] = meta.routes[i];
    const own = scope !== meta.region ? scope : null;
    const key = `${line}|${type}|${night ? 1 : 0}|${own ?? ''}`;
    let r = routeIdx.get(key);
    if (r === undefined) { r = routes.length; routes.push([line, type, night ? 1 : 0, color, text, ...(own ? [own] : [])]); routeIdx.set(key, r); }
    return r;
  };
  const masks = meta.services.map(([, bits]) => maskB64(bits));
  const heads = new Interner();
  const events = new Map(); // uzel -> Ints (devítice za sebou)
  const kinds = new Map();
  const spots = createSpots(); // místa částí uzlu (scripts/explore-spots.mjs)
  const variants = new Map(); // linka|tvar nebo uzly -> počet spojů
  const label = (id) => byStop.get(id)?.n ?? clean(stops[id]?.[0] ?? '');

  for (const bucket of built.trips) {
    for (const [tripId, trip] of Object.entries(bucket)) {
      const [rawRoute, tripHead, , svc, timeline, shapeId] = trip;
      if (timeline.length < 2) continue;
      const ri = useRoute(rawRoute, lineScope(timeline[0][0], tripId));
      const bit = kindBit(routes[ri][1]);
      const last = timeline.length - 1;
      const origin = heads.get(label(timeline[0][0]));
      const head = heads.get(clean(tripHead || '') || label(timeline[last][0]));
      const first = Math.floor(timeline[0][3] / 60);
      const end = Math.floor(timeline[last][2] / 60);
      const seq = [];
      let prev = null;
      for (let i = 0; i <= last; i++) {
        const [stopId, , arr, dep] = timeline[i];
        const node = byStop.get(stopId);
        // konečná nemá v uzlu odjezdy, v seznamu zastávek být nemusí; do trasy linky se pak nezapočítá
        if (!node || node.id === prev) continue;
        prev = node.id;
        seq.push(node.id);
        const m = Math.floor(dep / 60);
        const f = (i < last ? 1 : 0) | (i > 0 ? 2 : 0);
        kinds.set(node.id, (kinds.get(node.id) ?? 0) | bit);
        spots.mark(stopId, node, bit);
        let ev = events.get(node.id);
        if (!ev) events.set(node.id, (ev = new Ints()));
        ev.push9(m, Math.max(0, m - Math.floor(arr / 60)), ri, head, origin, svc, f, Math.max(0, m - first), Math.max(0, end - m));
      }
      const vk = shapeId ? `${ri}|s:${shapeId}` : `${ri}|q:${seq.join(',')}`;
      variants.set(vk, (variants.get(vk) ?? 0) + 1);
    }
  }

  const nodeById = new Map(stopList.nodes.map((n) => [n.id, n]));
  const lines = new Map(); // linka -> Map(polyline -> počet)
  for (const [k, n] of variants) {
    const bar = k.indexOf('|');
    const ri = Number(k.slice(0, bar));
    let enc;
    if (k[bar + 1] === 's') {
      const id = k.slice(bar + 3);
      enc = built.shapes[bucketOf(id)]?.[id];
    } else {
      const pts = k.slice(bar + 3).split(',').map((id) => nodeById.get(Number(id))).filter(Boolean).map((nd) => [nd.lat, nd.lon]);
      if (pts.length > 1) enc = encode(pts);
    }
    if (!enc) continue;
    if (!lines.has(ri)) lines.set(ri, new Map());
    lines.get(ri).set(enc, (lines.get(ri).get(enc) ?? 0) + n);
  }

  const tileJson = (list) => {
    const hl = new Interner();
    const cl = new Interner();
    const s = [];
    const d = [];
    for (const node of list) {
      const { a: ev, length } = events.get(node.id);
      const where = spots.field(node);
      s.push([node.id, node.n, node.lat, node.lon, kinds.get(node.id) ?? 0, ...(where ? [where] : [])]);
      const order = Array.from({ length: length / 9 }, (_, i) => i * 9)
        .sort((a, b) => ev[a] - ev[b] || ev[a + 2] - ev[b + 2] || ev[a + 3] - ev[b + 3] || ev[a + 5] - ev[b + 5]);
      const flat = [];
      let prevKey = '';
      for (const i of order) {
        const row = [ev[i], ev[i + 1], ev[i + 2], hl.get(heads.items[ev[i + 3]]), hl.get(heads.items[ev[i + 4]]), cl.get(masks[ev[i + 5]]), ev[i + 6], ev[i + 7], ev[i + 8]];
        const key = row.join(',');
        if (key === prevKey) continue;
        prevKey = key;
        flat.push(...row);
      }
      d.push(flat);
    }
    return JSON.stringify({ v: 1, s, h: hl.items, c: cl.items, d });
  };

  const base = new Map();
  for (const id of events.keys()) {
    const node = nodeById.get(id);
    const k = `${cell(node.lat, GRID[0])}_${cell(node.lon, GRID[1])}`;
    if (!base.has(k)) base.set(k, []);
    base.get(k).push(node);
  }
  const tiles = new Map();
  const emit = (key, list, depth) => {
    const text = tileJson(list);
    const size = gzipSync(text, { level: 6 }).length;
    if (size > TILE_MAX_GZIP && depth < TILE_MAX_DEPTH && list.length > 1) {
      const [s, w, n, e] = tileBbox(key);
      const parts = new Map();
      for (const node of list) {
        const q = (node.lat >= (s + n) / 2 ? 2 : 0) + (node.lon >= (w + e) / 2 ? 1 : 0);
        if (!parts.has(q)) parts.set(q, []);
        parts.get(q).push(node);
      }
      for (const q of [...parts.keys()].sort()) emit(`${key}_${q}`, parts.get(q), depth + 1);
      return;
    }
    tiles.set(key, { text: Buffer.from(text), size }); // mimo haldu
  };
  for (const k of [...base.keys()].sort()) emit(k, base.get(k).sort((a, b) => a.id - b.id), 0);

  const linesOut = new Map([...lines].map(([ri, m]) => [ri, JSON.stringify({ v: [...m].map(([enc, n]) => [n, enc]).sort((a, b) => b[0] - a[0]) })]));
  const routesText = JSON.stringify(routes);
  const used = [...events.keys()].map((id) => nodeById.get(id));
  const bbox = used.reduce(([w, s, e, n], nd) => [Math.min(w, nd.lon), Math.min(s, nd.lat), Math.max(e, nd.lon), Math.max(n, nd.lat)], [180, 90, -180, -90]);
  const start = ymdIso(meta.base);
  const content = {
    v: 1, region: meta.region, start, days: meta.days, grid: GRID, bbox, view,
    feeds: [{ code: meta.region, name, from: start, to: addIso(start, meta.days - 1), license, alerts }],
    tiles: [...tiles.keys()], lines: true,
  };
  const digest = createHash('sha256').update(routesText).update(JSON.stringify(content));
  for (const t of tiles.values()) digest.update(t.text);
  const manifest = { ...content, build: digest.digest('hex').slice(0, 16), built: meta.built.replace(/\.\d+Z$/, 'Z') };
  return { manifest, routesText, tiles, lines: linesOut, stats: { stops: events.size, routes: routes.length } };
}

export async function writeAppExplore(dir, out) {
  await mkdir(join(dir, 'tiles'), { recursive: true });
  await mkdir(join(dir, 'lines'), { recursive: true });
  let bytes = 0;
  for (const [k, { text }] of out.tiles) { bytes += text.length; await writeFile(join(dir, 'tiles', `${k}.json`), text); }
  for (const [ri, text] of out.lines) await writeFile(join(dir, 'lines', `${ri}.json`), text);
  await writeFile(join(dir, 'routes.json'), out.routesText);
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(out.manifest));
  return { tiles: out.tiles.size, tileMB: (bytes / 1e6).toFixed(1), lines: out.lines.size };
}
