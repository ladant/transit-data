// Hledání spojení: sestaví pro server hotovou síť a předpočítané přestupy (Trip-Based) – v GitHub Actions po sestavení dat, nebo lokálně.
//   node --max-old-space-size=6144 scripts/build-search.mjs <be|cz> [--out složka] [--days 1,2] [--walk soubor]
// Síť „cz“ je Česko (PID + zbytek ČR) i Slovensko, „be“ Belgie. Zdroje (GTFS zipy v data/cache/<id>.zip) se berou z config/regions.json
// podle regionů sítě, takže nový slovenský zdroj stačí přidat tam. Výstup v <out>/<síť>/: net-*.bin/json, graf-*.bin (dolní meze), tb-*-<den>.bin, walk.bin.gz
// a search.json (co je aktuální; server si podle něj soubory vybere). Server nic nestaví, jen soubory načte (viz proxy/dev-server.js SEARCH_DIR).
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createSearch } from '../proxy/search/service.js';
import { trainNo } from '../proxy/search/twins.js';
import { NETWORKS, MERGED_DATA } from '../proxy/countries.js';
import { checkPlaces } from './check-places.mjs';
import { geoFill, knownPlaces, loadPlaces, loadRegister, readGtfsZip } from './build-timetable.mjs';
import { loadOsmStops, osmIndex, loadGeoNamesTowns } from './osm-stops.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// regiony sítě (pořadí zdrojů drží config/regions.json: pid, vlaky, JMK, JDF …, pak Slovensko); povinné = bez nich sestavení selže
const NETS = Object.fromEntries(NETWORKS.map((n) => [n.id, { regions: n.sources, fetch: n.data, tz: n.tz, walk: n.id, required: n.required }]));

export function zipsOf(net, config, cache = join(root, 'data', 'cache')) {
  const { regions, required } = NETS[net];
  const zips = [], missing = [];
  for (const r of regions) {
    for (const feed of config[r]?.feeds ?? []) {
      const file = join(cache, `${feed.id}.zip`);
      if (existsSync(file)) zips.push(file);
      else if (required.test(feed.id)) throw new Error(`chybí povinný zdroj ${feed.id} (${file})`);
      else missing.push(feed.id); // slovenský zdroj, který se nepodařilo stáhnout: síť se sestaví bez něj
    }
  }
  return { zips, missing };
}

// Poloha zastávek zdrojů bez souřadnic (config: geoFill) stejně jako při sestavení tabulí: z OSM a středů měst, výchozí soubory z config/seed
async function loadFills(zips, config) {
  const maps = [], places = loadPlaces(root);
  for (const [region, cfg] of Object.entries(config)) {
    const ids = new Set((cfg.feeds ?? []).filter((f) => f.geoFill).map((f) => f.id));
    const mine = zips.filter((z) => ids.has(basename(z, '.zip')));
    if (!mine.length) continue;
    const texts = mine.map((z) => { const g = readGtfsZip(readFileSync(z)); return [basename(z, '.zip'), g.files['stops.txt'] ?? '', g.stopTimes]; });
    for (const n of [`osm-stops-${region}.json`, `obce-${region}.json`]) {
      const dst = join(root, 'data', 'cache', n), src = join(root, 'config', 'seed', n);
      if (!existsSync(dst) && existsSync(src)) { mkdirSync(dirname(dst), { recursive: true }); copyFileSync(src, dst); }
    }
    const box = cfg.osmStops;
    const osm = box && !process.env.NO_OSM_STOPS ? osmIndex(await loadOsmStops(box, join(root, 'data', 'cache', `osm-stops-${region}.json`)).catch(() => [])) : null;
    const geonames = box ? await loadGeoNamesTowns(join(root, 'data', 'cache', `obce-${region}.json`)).catch(() => null) : null;
    maps.push(geoFill(texts, osm, geonames, places, loadRegister(root, region)));
  }
  const done = new Set(maps.flatMap((m) => [...m.keys()]));
  for (const z of zips) { const id = basename(z, '.zip'); if (places?.[id] && !done.has(id)) maps.push(new Map([[id, knownPlaces(id, readGtfsZip(readFileSync(z)).files['stops.txt'] ?? '', places)]])); }
  return maps.length ? new Map(maps.flatMap((m) => [...m])) : null;
}

// Když se region ten den sestavil už dřív (nový běh po pádu jiného), jeho zipy v data/cache chybí: stáhnout je znovu
function fetchMissing(net, config) {
  const { regions, fetch } = NETS[net];
  const cache = join(root, 'data', 'cache');
  const lacks = (r) => (config[r]?.feeds ?? []).some((f) => !existsSync(join(cache, `${f.id}.zip`)));
  for (const r of fetch) {
    const parts = MERGED_DATA[r] ?? [r];
    if (!parts.some(lacks)) continue;
    console.log(`zdroje regionu ${r} chybí, stahuji`);
    const res = spawnSync(process.execPath, [join(root, 'scripts', 'build-timetable.mjs'), r, '--download-only'], { stdio: 'inherit' });
    if (res.status !== 0) throw new Error(`stažení zdrojů ${r} selhalo`);
  }
}

// Vlak, který cestou změní označení (R24 → S57), nebo tramvaj, která se uprostřed trasy přečísluje (Praha 6 → 5 v Holešovicích), je v řádu jako dva spoje za sebou a hledání mezi nimi chtělo rezervu na přestup. Dvojice zná sestavený
// jízdní řád (data/tt/<region>/extras, scripts/trip-extras.mjs); berou se jen jisté případy: vlak se stejným číslem a tramvaj,
// která z téže zastávky v tutéž minutu jede dál jinam než zpátky. Autobusy ne: vůz často přejíždí na jiné stanoviště a cestující možná musí ven, a balík pro telefon by zbytečně rostl (docs/ROZHODNUTI.md, 24. 12.).
// Dny se přepočítají na okno sítě. Bez těch dat se síť sestaví jako dřív.
const TRAM_WAIT_S = 60, TRAM_BACK = 0.3; // víc společných stanic než tahle část = tramvaj se na konečné otáčí
// Tramvaje jen tam, kde je na živých datech ověřené, že po přečíslování jede dál tentýž vůz (25. 12. 2026, docs/ROZHODNUTI.md): Praha (ID bez předpony) a Brusel.
const TRAM_OK = /^(?:stib:|[^:]+$)/;
function goesOn(x, y, nodeOf) {
  if (x.kind !== y.kind) return false;
  if (x.kind === 'train') return Boolean(x.no) && x.no === y.no;
  const end = x.line.at(-1), start = y.line[0];
  if (x.kind !== 'tram' || end[0] !== start[0] || start[3] - end[2] > TRAM_WAIT_S) return false;
  const been = new Set(x.line.map((s) => nodeOf(s[0]))), next = y.line.slice(1).map((s) => nodeOf(s[0]));
  return next.length > 0 && next[0] !== nodeOf(x.line.at(-2)?.[0]) && next.filter((n) => been.has(n)).length <= TRAM_BACK * next.length;
}
export function loadThrough(regions, base, days = 14, dir = join(root, 'data', 'tt')) {
  const out = [], day = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)) / 86_400_000;
  for (const r of regions) {
    const read = (f) => JSON.parse(readFileSync(join(dir, r, f), 'utf8')), files = (d) => readdirSync(join(dir, r, d)).map((f) => read(join(d, f)));
    if (!existsSync(join(dir, r, 'extras'))) { console.log(`::warning::Pokračování vlaků: chybí data regionu ${r}`); continue; }
    const meta = read('meta.json'), shift = day(meta.base) - day(base), pairs = [], trips = new Map();
    for (const e of files('extras')) for (const [a, x] of Object.entries(e)) for (const [b, on, alight] of x.c ?? []) if (!alight) { pairs.push([a, b, on]); trips.set(a, null).set(b, null); }
    if (!pairs.length) continue;
    const stops = read('stops.json'), nodeOf = (id) => stops[id]?.[2] ?? id;
    for (const f of readdirSync(join(dir, r, 'trips'))) { // po jednom, všechny najednou by zabraly gigabajty
      const t = read(join('trips', f));
      for (const id in t) { const kind = trips.has(id) && meta.routes[t[id][0]]?.[1]; if (kind === 'train' || kind === 'tram') trips.set(id, { kind, no: trainNo(t[id][2]), line: kind === 'tram' ? t[id][4] : null }); }
    }
    for (const [a, b, on] of pairs) {
      const x = trips.get(a), y = trips.get(b);
      if (!x || !y || (x.kind === 'tram' && !TRAM_OK.test(a)) || !goesOn(x, y, nodeOf)) continue;
      let mask = 0;
      for (let i = 0; i < on.length; i++) if (on[i] === '1' && i + shift >= 0 && i + shift < days) mask |= 1 << (i + shift);
      if (mask) out.push({ a, b, mask: mask >>> 0 });
    }
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : null; };
  const net = args[0];
  if (!NETS[net]) throw new Error('použití: build-search.mjs <${Object.keys(NETS).join('|')}> [--out složka] [--days 1,2] [--walk soubor]');
  const out = join(opt('out') ?? join(root, 'data', 'search'), net);
  const days = (opt('days') ?? '1,2').split(',').map(Number);
  const config = JSON.parse(readFileSync(join(root, 'config', 'regions.json'), 'utf8'));
  if (!args.includes('--no-fetch')) fetchMissing(net, config);
  const { zips, missing } = zipsOf(net, config);
  if (missing.length) console.log(`::warning::Hledání ${net}: bez zdrojů ${missing.join(', ')} (nestažené)`);
  const walk = opt('walk') ?? join(root, 'data', 'walk', `${NETS[net].walk}.bin.gz`);
  mkdirSync(out, { recursive: true });
  const t0 = Date.now();
  const fills = await loadFills(zips, config);
  const base = new Intl.DateTimeFormat('sv-SE', { timeZone: NETS[net].tz }).format(Date.now() - 86_400_000).replaceAll('-', '');
  const through = loadThrough(NETS[net].fetch, base);
  console.log(`hledání ${net}: ${through.length} vlaků a tramvají pokračuje pod jiným označením`);
  const search = createSearch({ zips, fills, through, appStops: [], walk: existsSync(walk) ? walk : null, cacheDir: out, tz: NETS[net].tz, log: console.warn });
  const manifest = await search.prepareFiles(days);
  if (existsSync(walk)) copyFileSync(walk, join(out, 'walk.bin.gz')); // server měří chůzi stejnou tabulkou
  else console.log(`::warning::Hledání ${net}: chybí tabulka chůze ${walk}, použije se vzdušná čára`);
  // starší sestavení pryč; search.json se píše jako poslední, ať server nikdy nevidí napůl hotová data
  for (const f of readdirSync(out)) if (/^(net|tb|graf)-/.test(f) && !f.includes(manifest.name.slice(4))) rmSync(join(out, f));
  writeFileSync(join(out, 'search.json'), JSON.stringify({ ...manifest, zips: zips.length, missing }));
  try { checkPlaces(out); } catch (e) { console.log(`::warning::Kontrola poloh ${net}: ${e.message}`); }
  // stlačený balík pro telefon; bez něj by ho server stlačil sám, takže chyba nevadí
  rmSync(join(out, 'balik'), { recursive: true, force: true });
  const tp = Date.now();
  await createSearch({ prebuilt: out, appStops: [], tz: NETS[net].tz }).packFiles(join(out, 'balik')).then((n) => console.log(`balík pro telefon: ${n} částí, ${Math.round((Date.now() - tp) / 1000)} s`), (e) => console.log(`::warning::Balík ${net} pro telefon: ${e.message}`));
  console.log(`hledání ${net}: ${manifest.name}, dny ${days.join(',')}, ${zips.length} zdrojů, ${Math.round((Date.now() - t0) / 1000)} s, špička paměti ${Math.round(process.resourceUsage().maxRSS / 1024)} MB -> ${out}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
