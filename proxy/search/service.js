// Hledání spojení jako služba proxy (GET /v1/search). Zatím jen pro lokální zkoušení (SEARCH=zip[+zip] v dev-serveru):
// balík se staví z GTFS zipů při prvním dotazu a drží v paměti. Telefon posílá ID uzlů ze seznamu zastávek aplikace.
import { readFileSync, writeFileSync, mkdirSync, statSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { buildFromGtfs, RULES_FILE, BLOCKED_FILE } from './gtfs.js';
import { loadWalk } from './walk.js';
import { exitHint } from './exit-hint.js';
import { createQuery, DAYS, railStations, stationOf } from './query.js';
import { spawn } from 'node:child_process';
import { setPriority } from 'node:os';
import { deserializeTransfers, makeTripBased } from './tb.js';
import { gzip, brotliCompress, constants } from 'node:zlib';
import { promisify } from 'node:util';
import { serialize, deserialize, withoutFar, slimFootpaths } from './net.js';
import { makePlanner } from './planner.js';
import { changesFromFeed } from './live.js';
import { bridgeChanges } from './twins.js';
import { encodeDelays } from './delays.js';
import { decodeFeed } from '../timetable/gtfs-rt.js';
import { pickSource } from '../timetable/source.js';

const LIVE_MS = 60_000; // zpoždění se stahují, jen když se hledá, a nanejvýš jednou za minutu
const STALE_MS = 5 * 60_000; // takhle stará se ještě použijí hned a nová se dotáhnou na pozadí
const LIVE_WAIT_MS = 700; // na živá data se nečeká déle; pomalý zdroj se použije až při dalším dotazu

const PLATFORM_AHEAD_MS = 40 * 60_000; // PID dává nástupiště vlaku asi půl hodiny předem, dřív se neptat

// Doplní do výsledků živá nástupiště PID u vlaků, které brzy jedou. ask(zastávky PID, spoj, čas, příjezd) -> číslo | null
export async function livePlatforms(out, rail, ask, now = Date.now()) {
  const legs = [...(out.connections ?? []), ...(out.options ?? []).map((o) => o.result).filter(Boolean)].flatMap((c) => c.legs);
  legs.push(...(out.options ?? []).map((o) => o.leg));
  await Promise.all(legs.filter((l) => l.type === 'ride' && l.kind === 'train').flatMap((l) => [['from', l.dep, false], ['to', l.arr, true]].map(async ([end, at, arrival]) => {
    const station = rail.get(stationOf(l[end].id));
    if (!station || at - now > PLATFORM_AHEAD_MS || now - at > 10 * 60_000) return;
    const platform = await ask(station.ids, l.trip, at, arrival);
    if (platform) l[end] = { ...l[end], platform };
  })));
  return out;
}

export function createSearch({ fast = false, zips = [], appStops, prebuilt = null, fills = null, platforms = null, walk = null, cacheDir = null, feeds = [], live = null, env = {}, tz = 'Europe/Brussels', now = Date.now, fetch: doFetch = (...a) => fetch(...a), log = () => {} }) {
  // prebuilt: složka s hotovou sítí a přestupy ze sestavení v GitHub Actions (scripts/build-search.mjs, soubor search.json); server nic nestaví,
  // okno dní zůstává od data sestavení (nová data přijdou denně a službu restartují)
  let built = null, nodes = null, liveAt = 0, liveJob = null, meters, manifest = null;
  const dirOf = () => prebuilt ?? cacheDir;
  // délky chůze po chodnících (scripts/build-walk.mjs); bez souboru se měří vzdušnou čarou
  const walkTable = () => { if (meters === undefined) meters = walk && existsSync(walk) ? loadWalk(walk) : null; return meters; };
  const localDate = (ms) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz }).format(ms).replaceAll('-', '');

  // Stavba balíku celé Belgie trvá přes minutu, načtení z disku zlomek sekundy. Klíč: den okna, soubory s řády
  // a kód, který je čte; starší soubory se při zápisu smažou.
  function cached(base) {
    if (prebuilt) {
      const { name } = manifest;
      const meta = JSON.parse(readFileSync(join(prebuilt, `${name}.json`), 'utf8'));
      return { net: deserialize(readFileSync(join(prebuilt, `${name}.bin`)), meta.tripIds), stops: meta.stops, ends: meta.ends, name };
    }
    const table = walk && existsSync(walk) ? walk : null;
    const make = () => buildFromGtfs(zips.length > 1 ? zips : zips[0], { base, days: DAYS, keepIds: true, fills, walk: walkTable() ?? undefined });
    if (!cacheDir) return make();
    const code = ['gtfs.js', 'net.js', 'transfer.js', 'pathways.js', 'walk.js', 'exit-hint.js'].map((f) => fileURLToPath(new URL(f, import.meta.url)));
    const stamp = [...zips, ...code, RULES_FILE, BLOCKED_FILE, ...(table ? [table] : [])].map((f) => { const s = statSync(f); return `${basename(f)}:${s.size}:${Math.round(s.mtimeMs)}`; }).join('|');
    const name = `net-${base}-${createHash('sha1').update(`${DAYS}|${stamp}`).digest('hex').slice(0, 12)}`;
    try {
      const meta = JSON.parse(readFileSync(join(cacheDir, `${name}.json`), 'utf8'));
      return { net: deserialize(readFileSync(join(cacheDir, `${name}.bin`)), meta.tripIds), stops: meta.stops, ends: meta.ends, name };
    } catch { /* ještě není */ }
    const out = make();
    try {
      mkdirSync(cacheDir, { recursive: true });
      for (const f of readdirSync(cacheDir)) if (/^(net|tb)-.*\.(bin|json)$/.test(f)) rmSync(join(cacheDir, f));
      writeFileSync(join(cacheDir, `${name}.bin`), serialize(out.net));
      writeFileSync(join(cacheDir, `${name}.json`), JSON.stringify({ tripIds: out.net.tripIds, stops: out.stops, ends: out.ends }));
      out.name = name;
    } catch (e) { log(`hledání: balík se neuložil: ${e.message}`); }
    return out;
  }

  // Předpočítané přestupy pro dnešek a zítřek (den 0 okna je včerejšek): ze souboru, jinak je spočítá vedlejší proces
  // (minuty); do té doby hledá RAPTOR. Po jednom, ať to nesežere paměť.
  async function prepareFast(b, name) {
    for (const day of prebuilt ? manifest.days : [1, 2]) {
      const file = join(dirOf(), `tb-${name.slice(4)}-${day}.bin`);
      if (!existsSync(file) && prebuilt) continue; // den bez přestupů: hledá RAPTOR
      if (!existsSync(file)) await queueBuild([cacheDir, name, String(day), file]);
      if (built !== b) return; // mezitím se postavil nový balík
      const t = deserializeTransfers(readFileSync(file));
      const engine = t && makeTripBased(b.net, t);
      if (engine) b.planner.setFast(engine); else log(`hledání: přestupy ${basename(file)} nesedí k balíku`);
    }
  }

  // okno začíná včerejškem (v noci ještě jedou spoje, které začaly včera); o půlnoci se balík postaví znovu
  function load() {
    if (prebuilt) manifest ??= JSON.parse(readFileSync(join(prebuilt, 'search.json'), 'utf8'));
    const base = prebuilt ? manifest.base : localDate(now() - 86_400_000);
    if (built?.base === base) return built;
    const { net, stops, ends = [], name } = cached(base);
    const byId = new Map(stops.map((s, i) => [s.id, i]));
    const platformNo = new Map(nodesById().flatMap((n) => n.s.flatMap((s) => (s.p ? s.g.map((id) => [id, s.p]) : []))));
    built = { base, ends, net, stops, byId, platformNo, planner: makePlanner(net), rail: railStations(nodesById()), index: new Map(net.tripIds.map((id, g) => [id, g])), known: new Set(), fed: new Map(), liveSet: false };
    liveAt = 0;
    if (fast && dirOf() && name) prepareFast(built, name).catch((e) => log(`hledání: přestupy: ${e.message}`));
    return built;
  }

  async function refreshLive(b) {
    if (now() - liveAt < LIVE_MS) return;
    liveJob ??= (async () => {
      const changes = [], known = new Set(), reports = new Map(), t0 = Date.now();
      let ok = false, fresh = false;
      live?.retain(feeds.map((f) => f.id));
      if (live) await live.wake(feeds.map((f) => f.id), now() - liveAt >= STALE_MS ? 3000 : LIVE_WAIT_MS).catch(() => {});
      // feedy se zpožděním (-tu) sítě; podle zipů by to na serveru nešlo (hotová síť je bez GTFS zipů) a „-rest“ (zbytek JDF) sdílí feed s hlavním zipem
      for (const feed of feeds.filter((f) => f.id.endsWith('-tu'))) {
        if (live) { // sdílená data tabulí: žádné další stahování
          const l = live.latest(feed.id);
          if (!l || now() - l.at > STALE_MS) continue;
          // feed, který se od minula nezměnil, se nepřepočítává (přepočet PID zabere sekundy procesoru a zastavuje server)
          let hit = b.fed.get(feed.id);
          if (hit?.at !== l.at) {
            const ids = new Set();
            hit = { at: l.at, ids, out: changesFromFeed(b.net, l.tripUpdates, { index: b.index, base: b.base, today: 1, tz, known: ids, prefix: feed.prefix ?? '' }) };
            b.fed.set(feed.id, hit);
            fresh = true;
          }
          changes.push(...hit.out.changes);
          for (const [k, v] of hit.out.reports) reports.set(k, v);
          for (const g of hit.ids) known.add(g);
          ok = true;
          continue;
        }
        try {
          const [url, headers] = pickSource(feed, env);
          const res = await doFetch(url, { headers: Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k, String(v).replace(/\$\{(\w+)\}/g, (_, n) => env[n] ?? '')])), signal: AbortSignal.timeout(8000) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = decodeFeed(new Uint8Array(await res.arrayBuffer()), { stopIds: true });
          const out = changesFromFeed(b.net, data.tripUpdates, { index: b.index, base: b.base, today: 1, tz, known, prefix: feed.prefix ?? '' });
          changes.push(...out.changes);
          for (const [k, v] of out.reports) reports.set(k, v);
          ok = fresh = true;
        } catch (e) { log(`hledání: živá data ${feed.id}: ${e.message}`); }
      }
      const t1 = Date.now();
      if (ok && (fresh || !b.liveSet)) { b.liveSet = true; const all = bridgeChanges(b.net, changes, reports); const t2 = Date.now(); b.planner.setLive(all); b.known = known; b.delays = null; b.liveChanges = all; if (process.env.HLEDANI_PROFIL) log(`hledání: živá data ${all.length} změn: feedy ${t1 - t0} ms, dvojčata ${t2 - t1} ms, síť ${Date.now() - t2} ms`); } // vlaky přes hranici dostanou i hlášení dvojčete
      liveAt = now();
    })().finally(() => { liveJob = null; });
    // Po delší pauze se na nová zpoždění čeká (první načtení až 3,5 s), pokud už nějaká jsou, jen do 1 s: pomalý dopravce
    // nemá zdržet odpověď o vteřiny, zpoždění se dotáhnou na pozadí a platí od dalšího dotazu.
    if (now() - liveAt >= STALE_MS) await Promise.race([liveJob, new Promise((done) => setTimeout(done, liveAt ? 1000 : 3500).unref?.())]);
  }

  const nodesById = () => { nodes ??= new Map([appStops].flat().flatMap((file) => JSON.parse(readFileSync(file, 'utf8')).nodes).map((n) => [String(n.id), n])); return [...nodes.values()]; };
  // metry po chodnících mezi nejbližšími z vybraných míst, pokud je tabulka zná
  function walkBetween(a, b) {
    const table = walkTable();
    if (!table) return undefined;
    let best;
    for (const x of String(a).split(',')) for (const y of String(b).split(',')) {
      const p = nodes.get(x), r = nodes.get(y), d = p && r ? table(p, r) : undefined;
      if (d !== undefined && !(d >= best)) best = d;
    }
    return best;
  }

  const query = createQuery({
    ready: async () => { const b = load(); await refreshLive(b); return b; },
    nodes: () => { nodesById(); return nodes; }, walkBetween, tz, now, liveAt: () => liveAt,
  });
  const withPlatforms = (run) => async (q) => {
    const out = await run(q);
    return platforms && !out.error ? livePlatforms(out, load().rail, platforms, now()) : out;
  };
  const search = withPlatforms(query.search), alternatives = withPlatforms(query.alternatives);

  // Balík pro hledání v telefonu (stejná síť, jakou hledá server), po částech s otiskem: telefon stáhne jen ty,
  // které se od minula změnily. Se stejnými řády se mezi dny mění jen kalendář (kB), zastávky, přestupy a trasy ne.
  const GROUPS = {
    misto: ['lat', 'lon', 'stopNode', 'stopChange'],
    presuny: ['fpStart', 'fpNear', 'fpTo', 'fpSec'],
    trasy: ['patStart', 'patStops', 'patFlags', 'patSeq', 'patTag'],
    jizdy: ['patTripStart', 'patMax', 'tripDep0', 'tripProf', 'tripSvc', 'prof'],
    kalendar: ['svcMask'],
  };
  const squeeze = {
    // asynchronně (vlákna zlibu): na serveru s jedním jádrem stlačení balíku trvá desítky sekund a synchronně by zastavilo
    // všechno ostatní včetně tabulí (18. 12.: offline cz 18 s, be 24 s, hledání mezitím čekala)
    br: (raw) => promisify(brotliCompress)(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
    gzip: (raw) => promisify(gzip)(raw),
  };
  const squeezed = new Map(); // otisk + kódování -> příslib stlačených dat; nezměněné části se nestlačují znovu, souběžné žádosti sdílejí jeden výpočet
  const raws = new Map(); // long -> { base, parts: [{ name, hash, data }] }
  function parts(b, long) {
    if (raws.get(long)?.base !== b.base) {
      const net = slimFootpaths(long ? b.net : withoutFar(b.net));
      const list = [
        ...Object.entries(GROUPS).map(([name, keys]) => [name, serialize(net, keys)]),
        ['zastavky', Buffer.from(JSON.stringify(b.stops))],
        ['cisla', Buffer.from(JSON.stringify(b.net.tripIds))],
      ].map(([name, data]) => ({ name, data, hash: createHash('sha1').update(data).digest('hex').slice(0, 16) }));
      raws.set(long, { base: b.base, parts: list });
    }
    return raws.get(long).parts;
  }
  // long = i s delšími přesuny pěšky; encoding = 'br' (menší) nebo 'gzip'; want = jméno části
  async function pack(long = false, encoding = 'gzip', want = null) {
    const b = load();
    const zipped = (p) => {
      const key = `${p.hash} ${encoding}`;
      if (!squeezed.has(key)) squeezed.set(key, squeeze[encoding](p.data).catch((e) => { squeezed.delete(key); throw e; }));
      return squeezed.get(key);
    };
    const list = parts(b, long);
    if (want) { const p = list.find((one) => one.name === want); return p ? { encoding, data: await zipped(p) } : null; }
    const sizes = await Promise.all(list.map(async (p) => (await zipped(p)).length));
    return { base: b.base, days: DAYS, tz, ends: b.ends, long, parts: list.map((p, i) => ({ name: p.name, hash: p.hash, size: sizes[i], raw: p.data.length })) };
  }

  // Živá zpoždění pro telefon (GET /v1/delays): hotové změny z posledního přepočtu, kódované proti balíku; null = zatím nejsou
  async function delays() {
    const b = load();
    await refreshLive(b); // nejvýš jednou za minutu (LIVE_MS), jinak hotové
    if (!b.liveChanges) return null;
    if (!b.delays) {
      const ids = parts(b, false).find((p) => p.name === 'cisla').hash;
      const body = JSON.stringify(encodeDelays(b.net, b.liveChanges, b.known, { ids, at: liveAt }));
      b.delays = promisify(gzip)(body).then((gz) => ({ at: liveAt, gz, etag: `"${createHash('sha1').update(gz).digest('hex').slice(0, 16)}"` }));
    }
    return b.delays;
  }

  // Po startu serveru: postavit balík a jedním hledáním oběma směry i zrcadlenou síť, ať první uživatel nečeká
  function warm() {
    const b = load(), n = b.net.stopNode.length;
    b.planner.search({ from: [0], to: [n - 1], day: 1, time: 43_200 });
    nodesById();
    refreshLive(b).catch((e) => log(`hledání: živá data: ${e.message}`));
    // balík pro telefon se stlačí předem na pozadí, ať ho první telefon po restartu nečeká (a nic neblokuje)
    for (const enc of ['br', 'gzip']) pack(false, enc).catch((e) => log(`hledání: balík pro telefon: ${e.message}`));
  }

  // Kudy při přestupu mezi dvěma zastávkami (sledované cesty); undefined = zastávky z jiné sítě
  function hint(from, to) {
    const b = load(), a = b.stops[b.byId.get(from)], c = b.stops[b.byId.get(to)];
    return a && c ? exitHint(a, c) : undefined;
  }

  const knows = (nodeId) => { nodesById(); return nodes.has(String(nodeId).split(',')[0]); };

  // Sestavení souborů pro server (scripts/build-search.mjs): síť a přestupy dnešních dní do cacheDir; vrací obsah search.json
  async function prepareFiles(days = [1, 2]) {
    const base = localDate(now() - 86_400_000);
    const { name } = cached(base);
    // dny po jednom (každý vedlejší proces chce ~3 GB); na stroji s víc jádry a pamětí (GitHub Actions) TB_PARALLEL=2 je počítá souběžně
    const todo = days.map((day) => [day, join(cacheDir, `tb-${name.slice(4)}-${day}.bin`)]).filter(([, file]) => !existsSync(file));
    const par = Math.max(1, Number(process.env.TB_PARALLEL) || 1);
    for (let i = 0; i < todo.length; i += par) await Promise.all(todo.slice(i, i + par).map(([day, file]) => spawnBuild([cacheDir, name, String(day), file])));
    return { name, base, days, tz, built: new Date(now()).toISOString() };
  }

  return { search, alternatives, until: query.until, hint, warm, knows, pack, delays, prepareFiles };
}

// jeden předpočet najednou i přes víc sítí (Belgie, Česko)
let builds = Promise.resolve();
const spawnBuild = (args) => new Promise((done, fail) => {
  const child = spawn(process.execPath, [`--max-old-space-size=${process.env.TB_HEAP ?? 3072}`, fileURLToPath(new URL('tb-build.js', import.meta.url)), ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
  try { setPriority(child.pid, 10); } catch { /* nejde-li, poběží s běžnou prioritou */ } // uživatelova hledání mají přednost
  child.on('error', fail);
  child.on('exit', (code) => (code === 0 ? done() : fail(new Error(`tb-build skončil s kódem ${code}`))));
});
function queueBuild(args) {
  const run = builds.then(() => spawnBuild(args));
  builds = run.catch(() => {});
  return run;
}

// Víc sítí vedle sebe (Belgie, Česko): dotaz patří té, která zná výchozí stanici; mezi nimi se nehledá
export function combineSearch(list) {
  const pick = (q) => list.find((s) => s.knows(q.from)) ?? list[0];
  const pack = (region, long, encoding, want) => (list.find((s) => s.region === region) ?? (list.some((s) => s.region) ? null : list[region === 'cz' ? 1 : 0]))?.pack(long, encoding, want);
  const hint = (from, to) => { for (const s of list) { const h = s.hint(from, to); if (h !== undefined) return h; } return undefined; };
  return { search: (q) => pick(q).search(q), alternatives: (q) => pick(q).alternatives(q), until: (q) => pick({ from: q.from ?? q.to }).until(q), hint, pack, delays: (region) => (list.find((s) => s.region === region) ?? (list.some((s) => s.region) ? null : list[region === 'cz' ? 1 : 0]))?.delays(), warm: () => { for (const s of list) s.warm(); } };
}
