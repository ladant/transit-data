// Autobusové zastávky z OpenStreetMap (Overpass) pro doplnění polohy zastávek, které ve zdroji souřadnice nemají (Slovensko).
// Jeden dotaz na celou zemi (~10 MB), uloží se do cache a dál se nestahuje (nejvýš jednou za 30 dní). Šetrně k Overpassu:
// zrcadla se zkouší po jednom, při neúspěchu zůstane starší uložený soubor nebo se poloha doplní jinak (střed města).
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

const MIRRORS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const MAX_AGE_MS = 30 * 86_400_000;

export const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export async function loadOsmStops([s, w, n, e], cacheFile, { log = console.log, fetchImpl = fetch } = {}) {
  let cached = null, fresh = false;
  try {
    cached = JSON.parse(await readFile(cacheFile, 'utf8'));
    fresh = Date.now() - (await stat(cacheFile)).mtimeMs < MAX_AGE_MS && String(cached.bbox) === String([s, w, n, e]);
  } catch { /* bez cache */ }
  if (fresh) return cached.stops;
  const query = `[out:json][timeout:240];(node["highway"="bus_stop"]["name"](${s},${w},${n},${e});node["public_transport"="platform"]["name"](${s},${w},${n},${e}););out qt;`;
  for (let round = 0; round < 2; round++) {
    for (const url of MIRRORS) {
      try {
        const res = await fetchImpl(url, { method: 'POST', headers: { 'User-Agent': 'odjezdy-data-build/1', 'Content-Type': 'application/x-www-form-urlencoded' }, body: `data=${encodeURIComponent(query)}`, signal: AbortSignal.timeout(280_000) });
        const text = await res.text();
        if (!res.ok || !text.startsWith('{')) throw new Error(`HTTP ${res.status}`);
        const stops = JSON.parse(text).elements.filter((x) => x.lat && x.tags?.name).map((x) => [x.tags.name, Math.round(x.lat * 1e5) / 1e5, Math.round(x.lon * 1e5) / 1e5]);
        if (stops.length < 5000) throw new Error('málo zastávek');
        await mkdir(dirname(cacheFile), { recursive: true });
        await writeFile(cacheFile, JSON.stringify({ bbox: [s, w, n, e], stops }));
        log(`zastávky OSM: ${stops.length} (${url})`);
        return stops;
      } catch (err) { log(`zastávky OSM: ${url} ${err.message}`); }
    }
    if (round < 1) await new Promise((r) => setTimeout(r, 30_000));
  }
  if (cached) { log('zastávky OSM: stažení selhalo, beru starší uložený soubor'); return cached.stops; }
  log('zastávky OSM: bez sítě, poloha se doplní jen středem města');
  return null;
}

// Mřížka 0,1° se zastávkami: [tokeny názvu, lat, lon]
export function osmIndex(stops) {
  const grid = new Map();
  for (const [name, lat, lon] of stops ?? []) {
    const tokens = norm(name).split(' ').filter(Boolean);
    if (!tokens.length) continue;
    const k = Math.floor(lat * 10) + ':' + Math.floor(lon * 10);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push([tokens, lat, lon]);
  }
  return grid;
}

// Každý token hledaného místa musí být začátkem tokenu názvu v OSM nebo naopak (zkratky: „Zvol.cesta“ × „Zvolenská cesta“, „Nám.“ × „Námestie“).
const tokenFit = (q, o) => q === o || (Math.min(q.length, o.length) >= 3 && (q.startsWith(o) || o.startsWith(q)));
const fits = (qs, os) => qs.every((q) => os.some((o) => tokenFit(q, o))) && os.length <= qs.length + 2;

// Poloha zastávky „Obec, Místo“ / „Obec,,Místo“: shodná zastávka v OSM nejblíž středu obce (do maxKm), jinak null.
export function osmLocate(grid, name, center, maxKm = 8) {
  if (!center) return null;
  const parts = String(name).split(',').map((x) => x.trim()).filter(Boolean);
  const place = parts.length > 1 ? parts.slice(1).join(' ') : parts[0];
  const qs = norm(place).split(' ').filter(Boolean);
  const town = norm(parts[0]).split(' ').filter(Boolean);
  if (!qs.length) return null;
  let best = null;
  const r = Math.ceil(maxKm / 11) ;
  const ci = Math.floor(center[0] * 10), cj = Math.floor(center[1] * 10);
  for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) {
    for (const [tokens, la, lo] of grid.get(`${ci + a}:${cj + b}`) ?? []) {
      const d = Math.hypot((la - center[0]) * 111.3, (lo - center[1]) * 111.3 * Math.cos(la * Math.PI / 180));
      if (d > maxKm || (best && d >= best.d)) continue;
      // název v OSM může obsahovat obec („Zvolen, Geis“): ta se při porovnání odpočte
      const rest = tokens.filter((t) => !town.some((x) => tokenFit(x, t)) || qs.some((q) => tokenFit(q, t)));
      if (fits(qs, tokens) || (rest.length && fits(qs, rest))) best = { d, p: [la, lo] };
    }
  }
  return best?.p ?? null;
}

// Registr ISCP (config/seed/iscp-sk.json, scripts/iscp-stops.mjs) pro hledání: Map(normalizovaná obec -> [[tokeny místa, lat, lon]…])
export const registerIndex = (json) => { const out = new Map(); for (const [town, list] of Object.entries(json ?? {})) out.set(norm(town), list.map(([place, lat, lon]) => [norm(place).split(' ').filter(Boolean), lat, lon])); return out; };

// Poloha zastávky v registru: jen v téže obci (i zkrácené: „Moldava n.Bodvou“), do maxKm od jejího středu; přesný název má přednost před podobným.
export function registerLocate(reg, name, center, maxKm = 12) {
  const [town, ...rest] = String(name).split(',').map(norm).filter(Boolean);
  if (!reg || !town || !center) return null;
  const qs = rest.join(' ').split(' ').filter(Boolean), tt = town.split(' ');
  const lists = reg.has(town) ? [reg.get(town)] : [...reg].filter(([k]) => { const o = k.split(' '); return o.length === tt.length && tt.every((t, i) => o[i].startsWith(t) || (t.length >= 3 && t.startsWith(o[i]))); }).map(([, l]) => l);
  let best = null;
  for (const [os, lat, lon] of lists.flat()) {
    const exact = os.join(' ') === qs.join(' ');
    if (!exact && !(qs.length && os.length === qs.length && qs.every((q) => os.some((o) => tokenFit(q, o))))) continue;
    const d = Math.hypot((lat - center[0]) * 111.3, (lon - center[1]) * 111.3 * Math.cos(lat * Math.PI / 180)) + (exact ? 0 : 1000);
    if (d % 1000 <= maxKm && (!best || d < best.d)) best = { d, p: [lat, lon] };
  }
  return best?.p ?? null;
}

// Záznam GeoNames nese všechny obce téhož jména za sebou (lat, lon, obyvatel, lat, lon, obyvatel, …), největší první.
export const namesakes = (v) => { const out = []; for (let i = 0; i + 2 < (v?.length ?? 0); i += 3) out.push([v[i], v[i + 1], v[i + 2]]); return out; };

// Zkratky v názvech obcí („Lipt.Mikuláš“, „Vranov n.Topľou“, „Spišská N.Ves“): stejný počet slov a každé je začátkem slova v GeoNames.
export function townFuzzy(towns, key) {
  const q = key.split(' ');
  const all = [];
  for (const [name, v] of towns) {
    const o = name.split(' ');
    if (o.length !== q.length || !q.every((t, i) => o[i].startsWith(t))) continue;
    all.push(...namesakes(v));
  }
  return all.sort((a, b) => b[2] - a[2]);
}

// Obce Slovenska z GeoNames (CC BY 4.0, SK.zip ~0,5 MB): střed obce pro zastávky, jejichž obec nemá v datech žádnou zastávku s polohou.
// Map(normalizovaný název -> viz namesakes); kterou z nich zastávka myslí, rozhodnou jízdní doby (scripts/build-timetable.mjs geoFill).
export async function loadGeoNamesTowns(cacheFile, { log = console.log, fetchImpl = fetch } = {}) {
  const build = (text) => {
    const found = new Map();
    for (const line of text.split('\n')) {
      const c = line.split('\t');
      if (c[6] !== 'P') continue;
      const pop = Number(c[14]) || 0;
      for (const k of new Set([norm(c[1]), norm(c[2])])) {
        if (k) (found.get(k) ?? found.set(k, []).get(k)).push([Number(c[4]), Number(c[5]), pop]);
      }
    }
    return new Map([...found].map(([k, l]) => [k, l.sort((a, b) => b[2] - a[2]).flat()]));
  };
  try { return new Map(Object.entries(JSON.parse(await readFile(cacheFile, 'utf8')))); } catch { /* stáhnout */ }
  try {
    const res = await fetchImpl('https://download.geonames.org/export/dump/SK.zip', { headers: { 'User-Agent': 'odjezdy-data-build/1' }, signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { unzipSync, strFromU8 } = await import('fflate');
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    const towns = build(strFromU8(files['SK.txt']));
    await mkdir(dirname(cacheFile), { recursive: true });
    await writeFile(cacheFile, JSON.stringify(Object.fromEntries(towns)));
    log(`obce GeoNames: ${towns.size}`);
    return towns;
  } catch (e) { log(`obce GeoNames: ${e.message}`); return null; }
}
