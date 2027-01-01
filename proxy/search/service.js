// Hledání spojení jako služba proxy (GET /v1/search). Zatím jen pro lokální zkoušení (SEARCH=zip[+zip] v dev-serveru):
// balík se staví z GTFS zipů při prvním dotazu a drží v paměti. Telefon posílá ID uzlů ze seznamu zastávek aplikace.
import { readFileSync, openSync, readSync, closeSync, writeFileSync, mkdirSync, statSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { readFile, writeFile, rename, readdir, stat, unlink } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { buildFromGtfs, RULES_FILE, BLOCKED_FILE } from './gtfs.js';
import { loadWalk } from './walk.js';
import { exitHint } from './exit-hint.js';
import { createQuery, parseQuery, DAYS, railStations, stationOf } from './query.js';
import { spawn } from 'node:child_process';
import { setPriority } from 'node:os';
import { deserializeTransfers, makeTripBased } from './tb.js';
import { gzip, brotliCompress, brotliDecompress, constants } from 'node:zlib';
import { promisify } from 'node:util';
import { nodeMap, nodeAt } from '../stops-pack.js';
import { oneByOne } from '../one-by-one.js';
import { serialize, deserialize, withoutFar, slimFootpaths, symFootpaths, tripIndexOf } from './net.js';
import { makePlanner } from './planner.js';
import { changesFromFeed } from './live.js';
import { bridgeChanges } from './twins.js';
import { encodeDelays, packKey } from './delays.js';
import { saveBounds, loadBounds } from './bound.js';
import { decodeFeed } from '../timetable/gtfs-rt.js';
import { pickSource } from '../timetable/source.js';

const LIVE_MS = 60_000; // zpoždění se stahují, jen když se hledá, a nanejvýš jednou za minutu
const STALE_MS = 5 * 60_000; // takhle stará se ještě použijí hned a nová se dotáhnou na pozadí
const PACK_LATER_MS = 60_000;
const FAST_LATER_MS = 10_000; // když se hledá pořád, přestupy se načtou i tak
const HEAT = 10; // hledání na síť po startu, viz heat
// soubor do paměti mimo dohled úklidu (viz bigArray v net.js)
function readBig(file) {
  const size = statSync(file).size, buf = Buffer.from(new SharedArrayBuffer(size)), fd = openSync(file, 'r');
  try { for (let at = 0; at < size;) { const n = readSync(fd, buf, at, size - at, at); if (!n) throw new Error(`${file}: neúplný soubor`); at += n; } } finally { closeSync(fd); }
  return buf;
}
const breath = () => new Promise((ok) => setImmediate(ok));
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

const brTurn = oneByOne(), gzTurn = oneByOne(); // společné pro všechny sítě
const CHILD_BYTES = 300_000; // menší (rozdíly pro telefon) jsou hotové hned, proces by se nevyplatil
const brotliHere = (raw) => promisify(brotliCompress)(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
// velké části stlačuje vedlejší proces s nízkou prioritou (squeeze-child.js); kdyby nešel spustit, stlačí se tady
function squeezeAside(raw) {
  return new Promise((ok, no) => {
    const p = spawn(process.execPath, [fileURLToPath(new URL('./squeeze-child.js', import.meta.url))], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }), out = [];
    p.on('error', no);
    p.stdin.on('error', () => {}); // proces skončil dřív: ozve se close
    p.stdout.on('data', (d) => out.push(d));
    p.on('close', (code) => (code === 0 && out.length ? ok(Buffer.concat(out)) : no(new Error(`stlačení: kód ${code}`))));
    p.stdin.end(raw);
  });
}

export function createSearch({ fast = false, zips = [], appStops, prebuilt = null, fills = null, through = null, platforms = null, walk = null, cacheDir = null, histDir = null, feeds = [], live = null, env = {}, tz = 'Europe/Brussels', now = Date.now, fetch: doFetch = (...a) => fetch(...a), log = () => {}, turn = null }) {
  // turn = pořadník výpočtů (turns.js); bez něj (testy, skripty) se počítá hned
  // prebuilt: složka s hotovou sítí a přestupy ze sestavení v GitHub Actions (scripts/build-search.mjs, soubor search.json); server nic nestaví,
  // okno dní zůstává od data sestavení (nová data přijdou denně a službu restartují)
  let idle = async () => {}; // počká, dokud se počítá skutečný dotaz (dá ho warm)
  let built = null, nodes = null, liveAt = 0, liveJob = null, meters, manifest = null;
  const dirOf = () => prebuilt ?? cacheDir;
  // délky chůze po chodnících (scripts/build-walk.mjs); bez souboru se měří vzdušnou čarou
  const walkTable = () => { if (meters === undefined) meters = walk && existsSync(walk) ? loadWalk(walk) : null; return meters; };
  const localDate = (ms) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz }).format(ms).replaceAll('-', '');

  // Načtení hotové sítě po krocích: warm je dělá po jednom a mezi nimi pustí dotazy; dotaz, který přijde dřív, si zbytek dodělá sám (load)
  const once = (make) => { let v; return () => (v ??= make()); };
  const readManifest = () => { manifest ??= JSON.parse(readFileSync(join(prebuilt, 'search.json'), 'utf8')); return manifest; };
  const readMeta = once(() => JSON.parse(readFileSync(join(prebuilt, `${readManifest().name}.json`), 'utf8')));
  const readNet = once(() => deserialize(readBig(join(prebuilt, `${readManifest().name}.bin`)), readMeta().tripIds, true));

  const graphFile = (name) => join(dirOf(), `graf-${name.slice(4)}.bin`);
  const readGraph = once(() => { try { return loadBounds(readNet(), readFileSync(graphFile(readManifest().name))); } catch { return false; } }); // starší data soubor nemají: spočítá se

  // Stavba balíku celé Belgie trvá přes minutu, načtení z disku zlomek sekundy. Klíč: den okna, soubory s řády
  // a kód, který je čte; starší soubory se při zápisu smažou.
  function cached(base) {
    if (prebuilt) { const meta = readMeta(); readGraph(); return { net: readNet(), stops: meta.stops, ends: meta.ends, name: manifest.name }; }
    const table = walk && existsSync(walk) ? walk : null;
    const make = () => buildFromGtfs(zips.length > 1 ? zips : zips[0], { base, days: DAYS, keepIds: true, fills, through, walk: walkTable() ?? undefined });
    if (!cacheDir) return make();
    const code = ['gtfs.js', 'net.js', 'transfer.js', 'pathways.js', 'walk.js', 'exit-hint.js', '../timetable/buckets.js'].map((f) => fileURLToPath(new URL(f, import.meta.url)));
    const stamp = [...zips, ...code, RULES_FILE, BLOCKED_FILE, ...(table ? [table] : [])].map((f) => { const s = statSync(f); return `${basename(f)}:${s.size}:${Math.round(s.mtimeMs)}`; }).join('|');
    const name = `net-${base}-${createHash('sha1').update(`${DAYS}|${stamp}|${through?.length ?? 0}`).digest('hex').slice(0, 12)}`;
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
      await Promise.race([idle(), new Promise((ok) => setTimeout(ok, FAST_LATER_MS).unref?.())]); // stovky MB: ať se o ně první dotaz nepere
      if (built !== b) return; // mezitím se postavil nový balík
      const bytes = await readFile(file); // stovky MB: čtení nesmí zastavit hledání (disk serveru 67 MB/s, tj. vteřiny), do té doby hledá RAPTOR
      if (built !== b) return;
      const t = deserializeTransfers(bytes);
      const engine = t && makeTripBased(b.net, t);
      if (engine) b.planner.setFast(engine); else log(`hledání: přestupy ${basename(file)} nesedí k balíku`);
    }
  }

  // okno začíná včerejškem (v noci ještě jedou spoje, které začaly včera); o půlnoci se balík postaví znovu
  function load() {
    const base = prebuilt ? readManifest().base : localDate(now() - 86_400_000);
    if (built?.base === base) return built;
    const { net, stops, ends = [], name } = cached(base);
    const tripIndex = once(() => tripIndexOf(net)); // až pro živá data (skoro vteřina na serveru), první seznam ho nepotřebuje
    const byId = new Map(stops.map((s, i) => [s.id, i]));
    const platformNo = new Map(nodesById().flatMap((n) => n.s.flatMap((s) => (s.p ? s.g.map((id) => [id, s.p]) : []))));
    built = { base, ends, net, stops, byId, platformNo, planner: makePlanner(net, { lasting: Boolean(prebuilt) }), rail: railStations(nodesById()), get index() { return tripIndex(); }, known: new Set(), fed: new Map(), liveSet: false };
    liveAt = 0;
    if (fast && dirOf() && name) prepareFast(built, name).catch((e) => log(`hledání: přestupy: ${e.message}`));
    return built;
  }

  async function refreshLive(b, fresh = false) { // fresh = obnovování otevřených výsledků: stará zpoždění už telefon má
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
          const rev = l.rev ?? l.at; // rev = kolikátý obsah feedu; čas se posouvá i u nezměněného
          if (hit?.rev !== rev) try {
            const ids = new Set();
            hit = { rev, ids, out: changesFromFeed(b.net, l.tripUpdates, { index: b.index, base: b.base, today: 1, tz, known: ids, prefix: feed.prefix ?? '', zeroUnknown: Boolean(feed.zeroUnknown), now: now() }) };
            b.fed.set(feed.id, hit);
            fresh = true;
          } catch (e) { log(`hledání: živá data ${feed.id}: ${e.message}`); } // zůstane, co z něj bylo minule
          if (!hit) continue;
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
          const out = changesFromFeed(b.net, data.tripUpdates, { index: b.index, base: b.base, today: 1, tz, known, prefix: feed.prefix ?? '', zeroUnknown: Boolean(feed.zeroUnknown), now: now() });
          changes.push(...out.changes);
          for (const [k, v] of out.reports) reports.set(k, v);
          ok = fresh = true;
        } catch (e) { log(`hledání: živá data ${feed.id}: ${e.message}`); }
      }
      const t1 = Date.now();
      if (ok && (fresh || !b.liveSet)) { b.liveSet = true; const all = bridgeChanges(b.net, changes, reports, { now: now(), base: b.base, tz, known }); b.delays = null; b.liveChanges = all; b.liveKnown = known; b.unused = true; if (process.env.HLEDANI_PROFIL) log(`hledání: živá data ${all.length} změn: feedy ${t1 - t0} ms, dvojčata ${Date.now() - t1} ms`); } // vlaky přes hranici dostanou i hlášení dvojčete
      liveAt = now();
    })().catch((e) => log(`hledání: přepočet zpoždění: ${e.stack ?? e.message}`)).finally(() => { liveJob = null; }); // na pozadí na něj nikdo nečeká: nezachycená chyba by shodila celé vlákno
    // Po delší pauze se na nová zpoždění čeká (první načtení až 3,5 s), pokud už nějaká jsou, jen do 1 s: pomalý dopravce
    // nemá zdržet odpověď o vteřiny, zpoždění se dotáhnou na pozadí a platí od dalšího dotazu.
    if (fresh || now() - liveAt >= STALE_MS) await Promise.race([liveJob, new Promise((done) => setTimeout(done, liveAt ? 1000 : 3500).unref?.())]);
  }

  // Nová zpoždění se do sítě promítnou, až když někdo hledá (desetiny sekundy výpočtu). Telefony se stahovaným řádem se ptají jen na /v1/delays
  // a kvůli nim se dřív síť přestavovala každou minutu zbytečně.
  function applyLive(b) {
    if (!b.unused) return;
    b.unused = false;
    const t = Date.now();
    b.planner.setLive(b.liveChanges);
    b.known = b.liveKnown;
    if (process.env.HLEDANI_PROFIL) log(`hledání: zpoždění do sítě ${Date.now() - t} ms`);
  }

  const nodesById = () => { nodes ??= nodeMap([appStops].flat().flatMap((file) => JSON.parse(readFileSync(file, 'utf8')).nodes)); return [...nodes.values()]; };
  // metry po chodnících mezi nejbližšími z vybraných míst, pokud je tabulka zná
  function walkBetween(a, b) {
    const table = walkTable();
    if (!table) return undefined;
    let best;
    for (const x of String(a).split(',')) for (const y of String(b).split(',')) {
      const p = nodeAt(nodes, x), r = nodeAt(nodes, y), d = p && r ? table(p, r) : undefined;
      if (d !== undefined && !(d >= best)) best = d;
    }
    return best;
  }

  const query = createQuery({
    // první rychlý seznam po startu nečeká na zpoždění (na serveru až 6 s): hned po něm si telefon řekne o úplnou odpověď a ta už je má
    ready: async (how) => { const b = load(); if (liveAt || !how?.quick) await refreshLive(b, how?.fresh); if (turn) await turn(how); applyLive(b); return b; },
    nodes: () => { nodesById(); return nodes; }, walkBetween, tz, now, liveAt: () => liveAt,
  });
  const withPlatforms = (run) => async (q, how) => {
    const out = await run(q, how);
    return platforms && !out.error ? livePlatforms(out, load().rail, platforms, now()) : out;
  };
  const search = withPlatforms(query.search), alternatives = withPlatforms(query.alternatives);

  // Balík pro hledání v telefonu (stejná síť, jakou hledá server), po částech s otiskem: telefon stáhne jen ty,
  // které se od minula změnily. Se stejnými řády se mezi dny mění jen kalendář (kB), zastávky, přestupy a trasy ne.
  const GROUPS = {
    misto: ['lat', 'lon', 'stopNode', 'stopChange', 'stopWc'],
    presuny: ['fpStart', 'fpNear', 'fpTo', 'fpSec'],
    trasy: ['patStart', 'patStops', 'patFlags', 'patSeq', 'patTag'],
    jizdy: ['patTripStart', 'patMax', 'tripDep0', 'tripProf', 'tripSvc', 'prof', 'tripWc', 'thru'],
    kalendar: ['svcMask'],
  };
  // Formát 2 (telefon si ho říká parametrem fmt=2): přesuny jen v jednom směru a čísla jako varint (rozdíly) – část presuny o polovinu menší, ostatní ~15 %.
  // Formát 1 zůstává pro starší verze aplikace, které druhý zápis neumí číst.
  const ENC2 = {
    misto: { stopNode: 'd' },
    presuny: { fpStart: 'd', fpNear: 'd', fpTo: 'z', fpSec: 'z', fpxS: 'd', fpxT: 'z', fpxSec: 'z', fpxG: 'z' },
    // patStops jako rozdíly: číslování zastávek se při vložení jedné zastávky posune a absolutní čísla by se změnila všude (20. 12.: rozdíl trasy 3,3 MB místo 0,07 MB)
    trasy: { patStart: 'd', patStops: 'd', patSeq: 'z', patTag: 'd' },
    jizdy: { patTripStart: 'd', tripDep0: 'd', tripProf: 'd', tripSvc: 'd', prof: 'd', thru: 'z' },
  };
  const squeeze = {
    // asynchronně (vlákna zlibu): na serveru s jedním jádrem stlačení balíku trvá desítky sekund a synchronně by zastavilo
    // všechno ostatní včetně tabulí (18. 12.: offline cz 18 s, be 24 s, hledání mezitím čekala)
    // kvalita 11 a okno 16 MB (největší, které umí prohlížeče): o 14–33 % menší než 9 (19. 12.: balík cz 11,0 → ~8,2 MB); stlačí se jednou na verzi a leží na disku
    br: (raw) => brTurn(raw.length, () => (raw.length > CHILD_BYTES ? squeezeAside(raw).catch(() => brotliHere(raw)) : brotliHere(raw))),
    gzip: (raw) => gzTurn(raw.length, () => promisify(gzip)(raw)),
  };
  const squeezed = new Map(); // otisk + kódování -> příslib stlačených dat; nezměněné části se nestlačují znovu, souběžné žádosti sdílejí jeden výpočet
  const raws = new Map(); // long -> { base, parts: [{ name, hash, data }] }
  function parts(b, long, fmt = 2) {
    const vk = `${long}/${fmt}`;
    if (raws.get(vk)?.base !== b.base) {
      let slim;
      const net = () => (slim ??= (fmt === 2 ? symFootpaths : slimFootpaths)(long ? b.net : withoutFar(b.net)));
      const keys2 = (name, keys) => (fmt === 2 && name === 'presuny' ? [...keys, 'fpxS', 'fpxT', 'fpxSec', 'fpxG'] : keys);
      // každá část se připraví, až když je potřeba: najednou by na serveru zastavily hledání na vteřiny
      const list = [
        ...Object.entries(GROUPS).map(([name, keys]) => [name, () => serialize(net(), keys2(name, keys), fmt === 2 ? ENC2[name] : null)]),
        ['zastavky', () => Buffer.from(JSON.stringify(b.stops))],
        ['cisla', () => Buffer.from(JSON.stringify(b.net.tripIds))],
      ].map(([name, make]) => { let data, hash; return { name, get data() { return (data ??= make()); }, get hash() { return (hash ??= createHash('sha1').update(this.data).digest('hex').slice(0, 16)); } }; });
      raws.set(vk, { base: b.base, parts: list });
      if (fmt === 2) saveHistory(vk, list).then(() => precompute(vk, list)).catch((e) => log(`hledání: rozdíly balíku: ${e.message}`)); // starý formát se na disk neukládá
    }
    return raws.get(vk).parts;
  }

  // ---- rozdíly mezi verzemi částí balíku (delta.js): telefon se starší verzí stáhne jen rozdíl ----
  // Dřívější verze (jen k výpočtu rozdílů) leží stlačené ve složce histDir, od každé části posledních HIST_KEEP (telefon, který aplikaci dlouho neotevřel, dostane rozdíl i po dvou týdnech).
  const HIST_KEEP = 13; // balík platí 14 dní: telefon starší než to stejně stahuje znovu (stlačené ~5 MB na den a síť)
  const histFile = (name, hash) => join(histDir, `${name}-${hash}.br`); // obsah je totéž, co se posílá telefonům (Brotli), stejný pro obě varianty `long`
  // Stlačená část z disku (po restartu se nestlačuje znovu, Brotli 11 trvá desítky sekund na část), jinak se stlačí a uloží
  function brOf(p) {
    const key = `${p.hash} br`;
    if (!squeezed.has(key)) {
      squeezed.set(key, (async () => {
        const file = histDir ? histFile(p.name, p.hash) : null;
        if (file && existsSync(file)) return readFile(file);
        const ready = prebuilt ? join(prebuilt, 'balik', `${p.name}-${p.hash}.br`) : null; // stlačené už při sestavení v GitHub Actions (packFiles)
        const z = ready && existsSync(ready) ? await readFile(ready) : await squeeze.br(p.data);
        if (file) try { mkdirSync(histDir, { recursive: true }); await writeFile(`${file}.tmp`, z); await rename(`${file}.tmp`, file); } catch (e) { log(`hledání: uložení stlačené části: ${e.message}`); } // bez disku se jen stlačí znovu po restartu
        return z;
      })().catch((e) => { squeezed.delete(key); throw e; }));
    }
    return squeezed.get(key);
  }
  async function saveHistory(long, list) {
    if (!histDir) return;
    for (const p of list) { await breath(); await brOf(p); }
    const names = await readdir(histDir);
    for (const n of names.filter((x) => /^[SL]-/.test(x))) await unlink(join(histDir, n)).catch(() => {}); // starší pojmenování souborů
    for (const p of list) { // nejnovější HIST_KEEP verzí od každé části, starší pryč
      const prefix = `${p.name}-`;
      const mine = await Promise.all(names.filter((n) => n.startsWith(prefix) && /^[0-9a-f]{16}\.br$/.test(n.slice(prefix.length))).map(async (n) => ({ n, t: (await stat(join(histDir, n))).mtimeMs })));
      for (const old of mine.sort((x, y) => y.t - x.t).slice(HIST_KEEP)) await unlink(join(histDir, old.n)).catch(() => {});
    }
  }
  // Spočítané rozdíly leží na disku: po restartu bez nových dat se nic nepočítá (dřív po každém startu minuty práce souběžně s hledáním). Prázdný soubor = nevyplatí se.
  const deltaFile = (name, from, to) => join(histDir, `rozdil-${name}-${from}-${to}.br`);
  async function keepDelta(file, z) { try { await writeFile(`${file}.tmp`, z); await rename(`${file}.tmp`, file); } catch (e) { log(`hledání: uložení rozdílu: ${e.message}`); } }
  const deltas = new Map(); // `dlouhé|část|z>na` -> příslib rozdílu | null (nevyplatí se nebo stará verze chybí)
  const packedDeltas = new WeakMap(); // rozdíl -> { br, gzip }: přísliby stlačených dat (dřív se při každém dotazu telefonu stlačoval znovu, i jen kvůli velikosti)
  function squeezeDelta(raw, encoding) {
    const z = packedDeltas.get(raw) ?? packedDeltas.set(raw, {}).get(raw);
    return (z[encoding] ??= squeeze[encoding](raw).catch((e) => { delete z[encoding]; throw e; }));
  }
  function deltaRaw(long, name, from, cur) {
    if (!histDir || cur.hash === from || !/^[0-9a-f]{16}$/.test(from)) return Promise.resolve(null);
    const key = `${long}|${name}|${from}>${cur.hash}`;
    if (!deltas.has(key)) {
      if (deltas.size > 200) deltas.delete(deltas.keys().next().value);
      deltas.set(key, (async () => {
        const file = histFile(name, from), kept = deltaFile(name, from, cur.hash);
        if (existsSync(kept)) {
          const z = await readFile(kept);
          if (!z.length) return null;
          const raw = await promisify(brotliDecompress)(z);
          packedDeltas.set(raw, { br: Promise.resolve(z) });
          return raw;
        }
        if (!existsSync(file)) return null;
        const old = await promisify(brotliDecompress)(await readFile(file));
        const out = await new Promise((ok, no) => {
          const w = new Worker(new URL('./delta-worker.js', import.meta.url), { workerData: { old, next: cur.data } });
          w.once('message', ok); w.once('error', no);
        });
        if (out.length >= cur.data.length * 0.6) { await keepDelta(kept, Buffer.alloc(0)); return null; } // pošle se celá část
        const raw = Buffer.from(out.buffer, out.byteOffset, out.length);
        await keepDelta(kept, await squeezeDelta(raw, 'br'));
        return raw;
      })().catch((e) => { deltas.delete(key); log(`hledání: rozdíl ${name}: ${e.message}`); return null; }));
    }
    return deltas.get(key);
  }
  // po nové verzi se rozdíly proti dřívějším verzím spočítají předem na pozadí (první telefon nečeká)
  async function precompute(long, list) {
    if (!histDir) return;
    for (const p of list) {
      const prefix = `${p.name}-`;
      for (const n of await readdir(histDir)) {
        if (!n.startsWith(prefix) || !/^[0-9a-f]{16}\.br$/.test(n.slice(prefix.length))) continue;
        const from = n.slice(prefix.length, -3);
        if (!existsSync(deltaFile(p.name, from, p.hash))) await deltaRaw(long, p.name, from, p);
      }
    }
    // rozdíly k verzím, které už neplatí (dva dny rezerva: delší varianta balíku má vlastní otisky)
    const valid = new Set(list.map((p) => p.hash));
    for (const n of await readdir(histDir)) {
      const to = /^rozdil-.*-([0-9a-f]{16})\.br$/.exec(n)?.[1], file = join(histDir, n);
      if (to && !valid.has(to) && Date.now() - (await stat(file)).mtimeMs > 2 * 86_400_000) await unlink(file).catch(() => {});
    }
  }
  // long = i s delšími přesuny pěšky; encoding = 'br' (menší) nebo 'gzip'; want = jméno části
  // extra: { have: { část: otisk }, from: otisk } – verze, kterou telefon už má (v seznamu části nabídne velikost rozdílu; s `from` pošle rozdíl)
  async function pack(long = false, encoding = 'gzip', want = null, extra = {}) {
    const b = load();
    const zipped = (p) => {
      if (encoding === 'br') return brOf(p);
      const key = `${p.hash} ${encoding}`;
      if (!squeezed.has(key)) squeezed.set(key, squeeze[encoding](p.data).catch((e) => { squeezed.delete(key); throw e; }));
      return squeezed.get(key);
    };
    const fmt = 2, vk = `${long}/${fmt}`; // starý formát 1 se už nenabízí (20. 12.): parametr fmt se ignoruje
    const list = parts(b, long, fmt);
    if (want) {
      const p = list.find((one) => one.name === want);
      if (!p) return null;
      if (extra.from) {
        const raw = fmt === 2 ? await deltaRaw(vk, want, extra.from, p) : null;
        return raw ? { encoding, data: await squeezeDelta(raw, encoding) } : null;
      }
      return { encoding, data: await zipped(p) };
    }
    const sizes = [];
    for (const p of list) { p.hash; await breath(); } // připravit po částech, ať se mezi ně vejde hledání
    for (const z of list.map(zipped)) sizes.push((await z).length);
    // velikost rozdílu proti verzi, kterou telefon má (jen když už je spočítaný; jinak telefon počítá s celou částí)
    const diff = await Promise.all(list.map(async (p) => {
      const from = extra.have?.[p.name];
      const key = `${vk}|${p.name}|${from}>${p.hash}`;
      if (!from || from === p.hash) return null;
      const raw = await deltaRaw(vk, p.name, from, p); // spočítá se na požádání (a uloží do paměti); druhý telefon už čeká jen na hotovou hodnotu
      return raw ? (await squeezeDelta(raw, encoding)).length : null;
    }));
    return { base: b.base, days: DAYS, tz, ends: b.ends, long, fmt, parts: list.map((p, i) => ({ name: p.name, hash: p.hash, size: sizes[i], raw: p.data.length, ...(diff[i] ? { delta: diff[i] } : {}) })) };
  }

  // Živá zpoždění pro telefon (GET /v1/delays): hotové změny z posledního přepočtu, kódované proti balíku; null = zatím nejsou
  async function delays() {
    const b = load();
    await refreshLive(b); // nejvýš jednou za minutu (LIVE_MS), jinak hotové
    if (!b.liveChanges) return null;
    if (!b.delays) {
      const hashes = Object.fromEntries(parts(b, false).map((p) => [p.name, p.hash]));
      const body = JSON.stringify(encodeDelays(b.net, b.liveChanges, b.liveKnown, { ids: hashes.cisla, at: liveAt, pack: packKey(hashes) }));
      b.delays = promisify(gzip)(body).then((gz) => ({ at: liveAt, gz, etag: `"${createHash('sha1').update(gz).digest('hex').slice(0, 16)}"` }));
    }
    return b.delays;
  }

  // Po startu serveru: postavit balík a jedním hledáním oběma směry i zrcadlenou síť, ať první uživatel nečeká
  // free() počká, dokud se počítá něco skutečného: na jednom jádře by dotaz jinak čekal na přípravu věcí, které nepotřebuje.
  const wake = () => live?.wake(feeds.map((f) => f.id), 3000).catch(() => {}); // stahuje hlavní vlákno; než se načte síť, jsou živá data tady
  async function prepareNet(free = async () => {}) {
    idle = free;
    await free();
    for (const step of [...(prebuilt ? [readMeta, readNet, readGraph] : []), nodesById, walkTable, load]) { step(); await free(); }
  }
  async function warm(free = async () => {}) {
    await prepareNet(free);
    const b = load(), n = b.net.stopNode.length;
    b.planner.search({ from: [0], to: [n - 1], day: 1, time: 43_200 });
    await free();
    refreshLive(b).catch((e) => log(`hledání: živá data: ${e.message}`));
    // balík pro telefon (formát 2) se stlačí předem na pozadí minutu po startu (hned by zdržel první hledání), tj. po nočním přísunu nových dat, ať ho první telefon nečeká (a nic neblokuje); starý formát 1 se stlačí až na požádání
    // gzip ne: prohlížeče berou br, výjimka si počká
    setTimeout(() => { pack(false, 'br', null, { fmt: 2 }).catch((e) => log(`hledání: balík pro telefon: ${e.message}`)); }, PACK_LATER_MS).unref?.();
  }

  // Pár skutečných hledání hned po startu. První hledání v novém procesu jsou 3–10× pomalejší (Node teprve překládá kód a načítá zpoždění),
  // tak ať je neodnese člověk. free() počká, dokud se počítá něco skutečného. Za tři hodiny: vlaky tak brzy nemají živá nástupiště, nic se nestahuje navíc.
  async function heat(free = async () => {}) {
    const big = nodesById().filter((n) => n.s.length > 1).sort((a, b) => b.s.length - a.s.length).slice(0, HEAT * 2);
    const [date, clock] = new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'short' }).format(now() + 3 * 3_600_000).split(' ');
    for (let i = 0; i < HEAT && big.length > 1; i++) {
      await free();
      const to = big[big.length - 1 - i];
      const q = to !== big[i] && parseQuery(new URLSearchParams({ from: big[i].id, to: to.id, date: date.replaceAll('-', ''), time: clock, ...(i % 4 === 3 ? { arrive: '1' } : {}) }));
      if (q) await search(q, { order: 3 });
    }
  }

  // Stlačené části balíku pro telefon rovnou ze sestavení (scripts/build-search.mjs): na serveru to s jedním jádrem trvalo minuty po každých nových datech
  async function packFiles(dir) {
    mkdirSync(dir, { recursive: true });
    const list = parts(load(), false).map((p) => ({ name: p.name, hash: p.hash, data: p.data }));
    await Promise.all(list.map(async (p) => writeFile(join(dir, `${p.name}-${p.hash}.br`), await brotliHere(p.data))));
    return list.length;
  }

  // Kudy při přestupu mezi dvěma zastávkami (sledované cesty); undefined = zastávky z jiné sítě
  function hint(from, to) {
    const b = load(), a = b.stops[b.byId.get(from)], c = b.stops[b.byId.get(to)];
    return a && c ? exitHint(a, c) : undefined;
  }

  const knows = (nodeId) => { nodesById(); return Boolean(nodeAt(nodes, String(nodeId).split(',')[0])); };

  // Sestavení souborů pro server (scripts/build-search.mjs): síť a přestupy dnešních dní do cacheDir; vrací obsah search.json
  async function prepareFiles(days = [1, 2]) {
    const base = localDate(now() - 86_400_000);
    const { name, net } = cached(base);
    writeFileSync(graphFile(name), saveBounds(net));
    // dny po jednom (každý vedlejší proces chce ~3 GB); na stroji s víc jádry a pamětí (GitHub Actions) TB_PARALLEL=2 je počítá souběžně
    const todo = days.map((day) => [day, join(cacheDir, `tb-${name.slice(4)}-${day}.bin`)]).filter(([, file]) => !existsSync(file));
    const par = Math.max(1, Number(process.env.TB_PARALLEL) || 1);
    for (let i = 0; i < todo.length; i += par) await Promise.all(todo.slice(i, i + par).map(([day, file]) => spawnBuild([cacheDir, name, String(day), file])));
    return { name, base, days, tz, built: new Date(now()).toISOString() };
  }

  return { search, alternatives, times: query.times, until: query.until, hint, wake, prepareNet, warm, heat, knows, pack, delays, prepareFiles, packFiles };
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
  const net = (region) => list.find((s) => s.region === region);
  const pack = (region, long, encoding, want, extra) => net(region)?.pack(long, encoding, want, extra);
  const hint = (from, to) => { for (const s of list) { const h = s.hint(from, to); if (h !== undefined) return h; } return undefined; };
  return { search: (q, how) => pick(q).search(q, how), alternatives: (q, how) => pick(q).alternatives(q, how), times: (q, how) => pick(q).times(q, how), until: (q) => pick({ from: q.from ?? q.to }).until(q), hint, pack, delays: (region) => net(region)?.delays(), 
    // nejdřív načíst všechny sítě, pak teprve rozehřívat: kdo mezitím hledá, nečeká na přípravu cizí sítě
    warm: async (free) => { for (const s of list) s.wake?.(); for (const s of list) await s.prepareNet?.(free); for (const s of list) { await s.warm(free); await breath(); } },
    heat: async (free) => { for (const s of list) await s.heat?.(free); } };
}
