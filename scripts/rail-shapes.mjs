// Tvary tras vlaků po kolejích z OpenStreetMap pro dopravce, kteří tvary v GTFS nemají (SNCB).
// Mezi každými dvěma po sobě jdoucími zastávkami se hledá nejkratší cesta po kolejích (A*), tvar spoje je jejich spojení.
// Kde se zastávka ke kolejím nepřichytí, nebo nalezená cesta je proti přímé vzdálenosti nesmyslně dlouhá, zůstane
// úsek rovný. Síť se stáhne z Overpass API (víc serverů) JEDNOU a uloží se trvale (config/rail/rail-<region>.json, v repu):
// koleje se mění zřídka, a denní stahování zatěžovalo cizí servery a sestavení padalo, když byly zrovna přetížené
// (16. 12.: všechna tři zrcadla chyba / 502). Obnova jen výslovně: `node scripts/fetch-rail.mjs <region>` nebo RAIL_REFRESH=1.
// Bez uložené sítě a při selhání stažení zůstanou spojnice zastávek – sestavení dat kvůli tomu nespadne.
// Data © přispěvatelé OpenStreetMap, ODbL.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const MIRRORS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const SNAP_M = 1000; // jak daleko od kolejí smí stanice být (francouzské stanice mají v datech SNCB souřadnice zaokrouhlené až o 500 m)
const SNAP_K = 8; // kolik nejbližších bodů kolejí zkusit (souběžné koleje, odbočky)
const CELL = 0.01; // mřížka pro hledání bodů (~1 km)

// všechny koleje včetně vleček a nádraží: spojky v Namuru, Lutychu a Lille jsou v OSM označené jako vlečka nebo nádraží
export const railQuery = ([s, w, n, e]) => `[out:json][timeout:250];way["railway"="rail"](${s},${w},${n},${e});out skel qt;node(w);out skel qt;`;

// Overpass JSON -> úsporný tvar { lat: [1e6], lon: [1e6], edges: [i, j, …] }
export function compactOverpass(json) {
  const index = new Map();
  const lat = [];
  const lon = [];
  for (const el of json.elements ?? []) {
    if (el.type !== 'node') continue;
    index.set(el.id, lat.length);
    lat.push(Math.round(el.lat * 1e6));
    lon.push(Math.round(el.lon * 1e6));
  }
  const edges = [];
  for (const el of json.elements ?? []) {
    if (el.type !== 'way' || !Array.isArray(el.nodes)) continue;
    for (let k = 1; k < el.nodes.length; k++) {
      const a = index.get(el.nodes[k - 1]);
      const b = index.get(el.nodes[k]);
      if (a !== undefined && b !== undefined && a !== b) edges.push(a, b);
    }
  }
  return { lat, lon, edges };
}

// Síť pro region: trvale uložená (storedFile, v repu), pak cache; stahuje se jen když žádná není (nebo při refresh).
// Uložená síť platí bez ohledu na stáří; jiný bbox (změna konfigurace) se bere jako „není“, ale při selhání stažení poslouží.
export async function loadRailNet(bbox, cacheFile, { storedFile = null, refresh = process.env.RAIL_REFRESH === '1', log = console.log, fetchImpl = fetch, waitMs = 30_000 } = {}) {
  const read = async (f) => { try { return f ? JSON.parse(await readFile(f, 'utf8')) : null; } catch { return null; } };
  const files = [storedFile, cacheFile].filter(Boolean);
  const loaded = [];
  for (const f of files) { const d = await read(f); if (d) loaded.push(d); }
  const fresh = loaded.find((d) => String(d.bbox) === String(bbox));
  if (fresh && !refresh) return railNet(fresh);
  const cached = loaded[0] ? { data: loaded[0] } : null;
  for (let round = 0; round < 2; round++) {
    for (const url of MIRRORS) {
      try {
        const res = await fetchImpl(url, { method: 'POST', headers: { 'User-Agent': 'odjezdy-data-build/1', 'Content-Type': 'application/x-www-form-urlencoded' }, body: `data=${encodeURIComponent(railQuery(bbox))}`, signal: AbortSignal.timeout(300_000) });
        const text = await res.text();
        if (!res.ok || !text.startsWith('{')) throw new Error(`HTTP ${res.status}`);
        const data = { bbox, ...compactOverpass(JSON.parse(text)) };
        if (data.edges.length < 1000) throw new Error('málo kolejí');
        for (const f of files) { await mkdir(dirname(f), { recursive: true }); await writeFile(f, JSON.stringify(data)); }
        log(`koleje OSM: ${data.lat.length} bodů, ${data.edges.length / 2} úseků (${url})`);
        return railNet(data);
      } catch (e) { log(`koleje OSM: ${url} ${e.message}`); }
    }
    if (round < 1) await new Promise((r) => setTimeout(r, waitMs)); // po posledním kole se nečeká zbytečně
  }
  if (cached) { log('koleje OSM: stažení selhalo, beru starší uloženou síť'); return railNet(cached.data); }
  log('koleje OSM: bez sítě, vlaky zůstanou se spojnicemi zastávek');
  return null;
}

const dist = (aLat, aLon, bLat, bLon) => {
  const k = Math.cos(((aLat + bLat) / 2) * Math.PI / 180);
  return Math.hypot((aLat - bLat) * 111_320, (aLon - bLon) * 111_320 * k);
};

// Graf (sousedé v CSR) a mřížka pro hledání nejbližších bodů.
export function railNet({ lat, lon, edges }) {
  const n = lat.length;
  const la = Float64Array.from(lat, (v) => v / 1e6);
  const lo = Float64Array.from(lon, (v) => v / 1e6);
  const deg = new Int32Array(n + 1);
  for (let i = 0; i < edges.length; i++) deg[edges[i] + 1]++;
  for (let i = 0; i < n; i++) deg[i + 1] += deg[i];
  const fill = deg.slice(0, n);
  const to = new Int32Array(edges.length);
  const w = new Float32Array(edges.length);
  for (let k = 0; k < edges.length; k += 2) {
    const a = edges[k];
    const b = edges[k + 1];
    const d = dist(la[a], lo[a], la[b], lo[b]);
    to[fill[a]] = b; w[fill[a]++] = d;
    to[fill[b]] = a; w[fill[b]++] = d;
  }
  const grid = new Map();
  for (let i = 0; i < n; i++) {
    const key = `${Math.floor(la[i] / CELL)}:${Math.floor(lo[i] / CELL)}`;
    let c = grid.get(key);
    if (!c) grid.set(key, (c = []));
    c.push(i);
  }
  return { n, la, lo, off: deg, to, w, grid, pairs: new Map() };
}

// nejbližší body kolejí k místu (do SNAP_M), [[index, vzdálenost]…]
function near(net, lat, lon) {
  const cy = Math.floor(lat / CELL);
  const cx = Math.floor(lon / CELL);
  const out = [];
  for (let y = cy - 1; y <= cy + 1; y++) {
    for (let x = cx - 1; x <= cx + 1; x++) {
      for (const i of net.grid.get(`${y}:${x}`) ?? []) {
        const d = dist(lat, lon, net.la[i], net.lo[i]);
        if (d <= SNAP_M) out.push([i, d]);
      }
    }
  }
  return out.sort((a, b) => a[1] - b[1]).slice(0, SNAP_K);
}

// A* z bodů kolem A do bodů kolem B (cena přichycení se počítá), vrací body cesty nebo null
function route(net, a, b) {
  const from = near(net, a[0], a[1]);
  const goal = new Map(near(net, b[0], b[1]).map(([i, d]) => [i, d]));
  if (!from.length || !goal.size) return null;
  const straight = dist(a[0], a[1], b[0], b[1]);
  const limit = straight * 1.8 + 5_000; // dál se nehledá (a takovou cestu stejně nebereme)
  const g = new Map();
  const prev = new Map();
  const heap = [];
  const push = (f, i) => {
    heap.push([f, i]);
    let k = heap.length - 1;
    while (k > 0) { const p = (k - 1) >> 1; if (heap[p][0] <= heap[k][0]) break; [heap[p], heap[k]] = [heap[k], heap[p]]; k = p; }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1;
        const r = l + 1;
        let m = k;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === k) break;
        [heap[m], heap[k]] = [heap[k], heap[m]];
        k = m;
      }
    }
    return top;
  };
  const h = (i) => dist(net.la[i], net.lo[i], b[0], b[1]);
  for (const [i, d] of from) { g.set(i, d); prev.set(i, -1); push(d + h(i), i); }
  let best = null;
  let bestCost = Infinity;
  while (heap.length) {
    const [f, i] = pop();
    if (f >= bestCost || f > limit) break;
    const gi = g.get(i);
    if (f - h(i) > gi + 1e-6) continue; // zastaralý záznam
    if (goal.has(i) && gi + goal.get(i) < bestCost) { bestCost = gi + goal.get(i); best = i; }
    for (let k = net.off[i]; k < net.off[i + 1]; k++) {
      const j = net.to[k];
      const gj = gi + net.w[k];
      if (gj < (g.get(j) ?? Infinity)) { g.set(j, gj); prev.set(j, i); push(gj + h(j), j); }
    }
  }
  if (best === null || bestCost > limit) return null;
  const path = [];
  for (let i = best; i !== -1; i = prev.get(i)) path.push([net.la[i], net.lo[i]]);
  return path.reverse();
}

// Tvar spoje přes zastávky [[lat, lon]…]: úseky po kolejích, kde to jde, jinak rovně. null = nic po kolejích.
export function railShape(net, stops) {
  const out = [];
  let hits = 0;
  for (let k = 1; k < stops.length; k++) {
    const a = stops[k - 1];
    const b = stops[k];
    const key = `${a[0]},${a[1]}>${b[0]},${b[1]}`;
    let seg = net.pairs.get(key);
    if (seg === undefined) { seg = route(net, a, b); net.pairs.set(key, seg); }
    if (seg) hits++;
    const pts = seg ?? [a, b]; // po kolejích bez bodu stanice (ta bývá stranou kolejí)
    for (const p of pts) if (!out.length || out.at(-1)[0] !== p[0] || out.at(-1)[1] !== p[1]) out.push(p);
  }
  return hits ? out : null;
}
