// Hledání spojení nad balíkem: odjezd od / příjezd do, minimální přestup, nejvýš přestupů, živá zpoždění.
// Výsledek je vždy „těsný“: nejdřívější příjezd a k němu nejpozdější odjezd (u příjezdu: nejpozdější odjezd a k němu
// nejdřívější příjezd), ať se zbytečně nečeká na prvním přestupu. Proto se hledá i pozpátku (zrcadlená síť).
import { INF, DAY, mirrorNet, transferNeed, OUTSIDE_BUFFER, nodeWalks, stepFree } from './net.js';
import { distM, walkSecs } from './transfer.js';
import { patchNet, mirrorChanges, schedule, tripPattern, withThrough } from './live.js';
import { splitThrough, throughOf } from './net.js';
import { makeRaptor, makeScratch } from './raptor.js';
import { makeBounds, mirrorBounds } from './bound.js';
import { hiddenLineKey } from '../../web/src/core.js';

const DEFAULT_WALK = 120; // přestup v rámci stanice, pro který není spočítaná pěší cesta
const RAIL_SLACK = 10 * 60; // o kolik později smí dojet spojení bez autobusu a tramvaje (je jistější)
const WALK_ONLY_M = 1500; // do téhle vzdálenosti se nabídne i celá cesta pěšky (je zadarmo)
const WALK_ONLY_PATH_M = 2000; // po chodnících smí být cesta o něco delší než vzdušnou čarou
const WALK_ONLY_SLACK = 10 * 60; // o kolik hůř smí vyjít než nejlepší spoj
const BOARD_SLACK = 5 * 60; // o kolik dřív stojí za to vyrazit, aby se do téhož vlaku nastoupilo dřív na trase
const BOARD_STOPS = 4; // jak daleko zpátky po trase se nástup zkouší
const ROAD = ['bus', 'tram']; // jízdy po silnici: zdržení v provozu, nejisté přípoje; autobus váží dvojnásob
const SAFER_EARLIER = 45 * 60; // o kolik dřív než nejrychlejší se jistější varianta ještě hledá
const DERIVED_IDLE = 20; // po kolika nových zpožděních bez dotazu se zahodí plánovač zvláštní volby
const DIRECT_EARLIER = 10 * 60, DIRECT_LATER = 10 * 60; // přímý spoj smí oproti cestě s přestupem vyjet nejvýš o tolik dřív a dojet o tolik později
const FEWER_SLACK = 30 * 60; // o kolik později smí dojet varianta s méně přestupy, aby stála za nabídnutí
// Za přestup navíc musí spojení ušetřit aspoň tolik (vyrazit později nebo dojet dřív), jinak se nenabídne: k letišti
// vycházely tři přestupy kvůli 2 minutám (zkouška 14. 12.)
const CHANGE_COST = 5 * 60;
// Jistější přestup: k cestě s rezervou na přestup pod TIGHT_SPARE se hledá cesta, která dojede nanejvýš o SAFER_LATE později
// a má o SAFER_GAIN víc rezervy, i když vyráží dřív (20. 12.: Viktoria Žižkov → Bulovka, tram 9 + 3 s přestupem 2 min byla jediná,
// protože vyráží později a dojede stejně; tram 26 + 3 s přestupem 8 min ji „přebíjela“ jen odjezdem a nenabídla se)
const TIGHT_SPARE = 3 * 60; // s rezervy nad požadovaný čas na přestup, pod to se hledá jistější
const SAFER_GAIN = 4 * 60; // o kolik víc rezervy musí jistější mít
const SAFER_LATE = 2 * 60; // o kolik později smí dojet
// Těsný přestup smí kvůli větší rezervě přejít v téže zastávce o kus dál (1. 1. 2027, Bulovka → Ocelářská: tram 10 → 7 na Krejcárku 2–3 min, na Palmovce, kam
// desítka dojede dřív, 7 min, ale přechází se o necelé 2 min déle)
const ROOM_WALK = 3 * 60; // o kolik déle smí jít
const ROOM_GAIN = 2 * 60; // o kolik víc času nad potřebu musí zbýt
const SAFER_BEFORE = 25 * 60; // o kolik dřív než těsná cesta smí vyrazit
const cheaper = (a, b) => a.transfers < b.transfers && a.legs.some((l) => l.type === 'ride')
  && Math.max(0, b.depart - a.depart) + Math.max(0, a.arrive - b.arrive) <= (b.transfers - a.transfers) * CHANGE_COST;

// potřebný čas na přestup s rezervou od uživatele; ubraná rezerva nejde pod nulu
const pad = (base, extra = 0) => Math.max(0, base + extra);

// lasting = plánovač na celý běh serveru: jeho pracovní pole jdou mimo úklid paměti (bigArray); varianty níž se po čase zahazují, ty ne
export function makePlanner(net, { maxRounds = 8, lasting = false } = {}) {
  let changes = [], live = net, mirrored = null;
  const derived = new Map(); // volba -> { planner, changes, idle }: plánovač nad upravenou sítí (jen v uzlu, bezbariérově)
  const scratch = makeScratch(net.nStops, maxRounds, lasting); // pracovní pole sdílí oba směry a přežijí nová zpoždění
  let fwd = makeRaptor(net, maxRounds, scratch), bwd = null;
  const fast = new Map(); // den okna -> Trip-Based nad předpočítanými přestupy (tb.js); bez něj hledá RAPTOR
  // engine = makeTripBased(net, přestupy) z tb.js (plánovač ho neimportuje, ať se nezvětší balík pro telefon)
  function setFast(engine) {
    engine.setLive(changes);
    fast.set(engine.d, engine);
    windows.clear();
  }

  // stejná hledání se v rámci seznamu i mezi prvním a úplným dotazem opakují; platí do nových zpoždění
  const memo = new Map();
  const windows = new Map(); // prošlá časová okna: rychlá a úplná odpověď na tentýž dotaz je nepočítají dvakrát
  function setLive(list) {
    memo.clear();
    windows.clear();
    changes = withThrough(net, list ?? []);
    live = changes.length ? patchNet(net, changes) : net;
    fwd = makeRaptor(live, maxRounds, scratch);
    bwd = null;
    for (const engine of fast.values()) engine.setLive(changes);
    for (const [k, d] of derived) if (++d.idle > DERIVED_IDLE) derived.delete(k);
  }
  // Plánovač nad upravenou sítí (volby v nastavení, které má málokdo): vzniká až při prvním použití, bez Trip-Based (ten počítá
  // s běžnými přesuny). Zpoždění dostane, až když se ho někdo zeptá, a po delší době bez dotazu se zahodí – na serveru by
  // jinak kvůli jedinému dotazu zůstala v paměti další síť a s každým zpožděním se přepočítávala.
  function variant(name, make) {
    let d = derived.get(name);
    if (!d) derived.set(name, (d = { planner: makePlanner(make(net), { maxRounds }), changes: null, idle: 0 }));
    if (d.changes !== changes) { d.planner.setLive(changes); d.changes = changes; }
    d.idle = 0;
    return d.planner;
  }
  const node = () => variant('node', nodeWalks); // chůze jen v rámci uzlu
  const accessible = () => variant('wc', stepFree); // bez schodů: nízkopodlažní spoje a přístupné stanice
  // zrcadlená síť vzniká až při prvním použití (u celé Belgie trvá pár sekund), pak se jen přidávají zpoždění
  function backward() {
    if (!bwd) {
      if (!mirrored) { mirrored = mirrorNet(net); mirrorBounds(net, mirrored); } // graf ze sítě bez zpoždění, i když už nějaká jsou
      bwd = makeRaptor(changes.length ? patchNet(mirrored, mirrorChanges(net, mirrored, changes)) : mirrored, maxRounds, scratch);
    }
    return bwd;
  }
  // den a čas do tvaru 0 <= t < 24 h; offset = o kolik sekund je posunutý den
  const norm = (d, t) => { const k = Math.floor(t / DAY); return { d: d + k, t: t - k * DAY, offset: k * DAY }; };
  // Skryté v aplikaci: druhy dopravy (kinds) a linky (klíče „rozsah:číslo“ jako v nastavení, i starší „be:číslo“).
  const skips = new Map(); // volba -> pole po linkách (v jednom dotazu se ptá desítkykrát)
  function skipOf(exclude) {
    if (!exclude?.kinds?.length && !exclude?.lines?.length) return null;
    const id = `${exclude.kinds ?? ''}|${exclude.lines ?? ''}`;
    let out = skips.get(id);
    if (!out) { if (skips.size > 40) skips.clear(); skips.set(id, (out = skipNow(exclude))); }
    return out;
  }
  function skipNow(exclude) {
    const kinds = new Set(exclude.kinds), lines = new Set(exclude.lines);
    const hidden = (l) => kinds.has(l.kind) || lines.has(hiddenLineKey(l.scope, l.name)) || lines.has(hiddenLineKey(l.scope.split(':')[0], l.name));
    return Uint8Array.from(net.lines, (l) => (hidden(l) || (l.with !== undefined && hidden(net.lines[l.with])) ? 1 : 0));
  }
  // Trip-Based pro den a nastavení dotazu (180 = TB_MIN_CHANGE v tb.js: s jinou rezervou na přestup ani s delší chůzí nepočítá); null = hledá jen RAPTOR
  const engineOf = (opt, d) => (!opt.long && !opt.exact && !opt.extra && (opt.minChange ?? 0) === 180 ? fast.get(d) ?? null : null);
  // Příjezd, který určitě jde stihnout s odjezdem v t (s od půlnoci dne day), nebo INF = nevím. Jen horní mez pro RAPTOR: ten hledá
  // přesně, ale díky ní neprochází místa, odkud už se dřív dojet nedá (6–20× méně práce, výsledek stejný).
  function knownArrival(from, to, day, t, opt, before = 0, until = INF - 1) {
    const n = norm(day, t), engine = engineOf(opt, n.d);
    if (!engine) return INF;
    const a = engine.earliest(from, to, n.t, { maxRides: opt.maxRides, skip: opt.skip, access: opt.access, first: before, until: until - n.offset, lb: makeBounds(live)(to, null, until < INF - 1 ? until - t + 1 : INF) });
    return a >= INF ? INF : n.offset + a;
  }
  // Dá se z `from` vyrazit v čase t a být v `to` nejpozději v `deadline`? (s od půlnoci dne q.day)
  function reachable(q, from, to, t, deadline, maxRides) {
    const opt = { minChange: q.minChange ?? 0, extra: q.extra ?? 0, long: q.long, exact: q.exact, maxRides, skip: skipOf(q.exclude), access: q.access };
    if (knownArrival(from, to, q.day, t, opt, 0, deadline) <= deadline) return true;
    const n = norm(q.day, t);
    if (engineOf(opt, n.d)) return false;
    // bez Trip-Based (telefon): jeden dopředný běh RAPTORu odpoví přesně a stojí zlomek zpětného hledání nejpozdějšího odjezdu
    return n.offset + fwd(from, to, n.d, n.t, false, { ...opt, cap: deadline - n.offset }).arrival <= deadline;
  }
  // nejpozdější odjezd (s od půlnoci dne d), abych byl v cíli nejpozději v `until`; null = nejde
  // notBefore = dřívější odjezd volajícího nezajímá (vrátí se null)
  function latestDeparture(from, to, d, until, opt, notBefore = null) {
    const n = norm(d, until);
    // zpětně jsou startovní zastávky cílem: chůze k nim se přičítá na konci
    const back = (cap) => backward()(to, from, net.days - n.d, DAY - n.t, false, { ...opt, access: null, egress: opt.access, cap }).arrival;
    const capOf = (t) => n.offset + DAY - t;
    if (notBefore !== null) { const a = back(capOf(notBefore)); return a > capOf(notBefore) ? null : n.offset + DAY - a; }
    // nejdřív odhad: s jakým odjezdem to určitě jde (čím dál dřív, dokud Trip-Based neřekne ano); hledá se pak jen mezi ním a cílem
    if (engineOf(opt, n.d)) {
      const lb = makeBounds(live)(to, null);
      let ride = INF;
      for (const s of from) ride = Math.min(ride, lb[s] + (opt.access?.get(s) ?? 0));
      if (ride < INF) for (let spare = 600; spare <= 4 * 3600; spare *= 2.4) {
        const t = Math.floor(until - 1.3 * ride - spare);
        if (knownArrival(from, to, d, t, opt, 0, until) > until) continue;
        const a = back(capOf(t));
        if (a <= capOf(t)) return n.offset + DAY - a;
        break;
      }
    }
    const a = back(INF - 1);
    return a >= INF ? null : n.offset + DAY - a;
  }

  const change = (stop, fallback) => net.stopChange?.[stop] || fallback;
  function walkSec(a, b) {
    for (let e = net.fpStart[a]; e < net.fpStart[a + 1]; e++) if (net.fpTo[e] === b) return net.fpSec[e];
    return 0;
  }
  const lineOf = (pattern) => live.lines[live.patTag[pattern]] ?? null;
  const late = (real, planned) => { const x = real - planned; return x - DAY * Math.round(x / DAY); };
  function delays(tripIndex, fromPos, toPos, dep, arr) {
    const s = schedule(net, tripIndex);
    return { depDelay: late(dep, s.dep[fromPos]), arrDelay: late(arr, s.arr[toPos]) };
  }

  // from/to: indexy zastávek (všechna nástupiště stanice); day: den okna; time: s od půlnoci (odjezd od, nebo příjezd do)
  // minChange v s, maxTransfers = nejvýš přestupů, exclude = { kinds, lines } skryté, fromRide = v `time` vystupuju
  // z jízdy (i první nástup potřebuje minChange). Vrací null (nic nejede) nebo { depart, arrive, transfers, legs }.
  function search(q) {
    const key = JSON.stringify([q.from, q.to, q.day, q.time, q.arriveBy, q.minChange, q.extra, q.maxTransfers, q.exclude, q.fromRide, q.lucky, q.long, q.exact, q.access && [...q.access], q.notBefore]);
    if (memo.has(key)) return memo.get(key);
    const found = searchNow(q);
    if (memo.size > 500) memo.clear();
    memo.set(key, found);
    return found;
  }
  function searchNow({ from, to, day, time, arriveBy = false, minChange = 0, extra = 0, maxTransfers = maxRounds - 1, exclude = null, fromRide = false, lucky = 0, long = false, exact = false, access = null, notBefore = null }) {
    // notBefore (jen u příjezdu do): dřívější odjezd volající stejně zahodí, tak se ani nehledá
    const opt = { minChange, extra, long, exact, maxRides: maxTransfers + 1, skip: skipOf(exclude), access };
    let until = time;
    if (!arriveBy) {
      const n = norm(day, time);
      const known = knownArrival(from, to, day, time, opt, fromRide ? pad(change(from[0], minChange), extra) : 0) - n.offset;
      let first = known < INF / 2 ? fwd(from, to, n.d, n.t, false, { ...opt, fromRide, cap: known }).arrival : INF;
      if (first > known || first >= INF) first = fwd(from, to, n.d, n.t, false, { ...opt, fromRide }).arrival;
      if (first >= INF) return null;
      until = n.offset + first;
    }
    let start = latestDeparture(from, to, day, until, opt, arriveBy ? notBefore : time); // odjezd v `time` určitě jde, dřív ne
    if (!arriveBy) start = Math.max(time, (start ?? time) - (fromRide ? pad(change(from[0], minChange), extra) : 0));
    if (start === null) return null;
    let n = norm(day, start);
    let r = fwd(from, to, n.d, n.t, true, { ...opt, fromRide, cap: until - n.offset });
    if (fromRide && start > time) { // co nejpozdější začátek nenechá čas na delší přesun pěšky: vyrazit hned, jak jízda dojela, je lepší, když to ušetří přestup
      const m = norm(day, time), soon = fwd(from, to, m.d, m.t, true, { ...opt, fromRide, cap: until - m.offset }), rides = (x) => x.legs.filter((l) => l.type === 'ride').length;
      if (m.offset + soon.arrival <= until && (n.offset + r.arrival > until || rides(soon) < rides(r))) { r = soon; n = m; start = time; }
    }
    if (!arriveBy && r.arrival > until - n.offset) r = fwd(from, to, n.d, n.t, true, { ...opt, fromRide }); // zpětně a dopředně se můžou o přestup lišit
    if (r.arrival >= INF || (arriveBy && n.offset + r.arrival > time)) return null;

    return shape(r.legs, n.offset, start, n.offset + r.arrival, { minChange, extra, lucky, access });
  }

  // úseky z algoritmu (časy od půlnoci jeho dne) do spojení s časy od půlnoci dne dotazu
  function shape(raw, offset, depart, arrive, q) {
    let t = depart + (q.access?.get(raw[0].from) ?? 0); // depart = kdy vyrazit z polohy, první úsek až po dojití
    const legs = settle(raw.flatMap((leg) => splitThrough(live, leg)).map((leg) => {
      if (leg.type === 'walk') { const out = { ...leg, dep: t, arr: t + walkSec(leg.from, leg.to) }; t = out.arr; return out; }
      const out = { ...leg, dep: offset + leg.dep, arr: offset + leg.arr, line: lineOf(leg.pattern), ...delays(leg.tripIndex, leg.fromPos, leg.toPos, leg.dep, leg.arr) };
      t = out.arr;
      return out;
    }));
    return markTransfers(markLucky(lessWalking({ depart, arrive, transfers: changesIn(legs), legs }, q), q), q);
  }
  // b je spoj, kterým vůz jízdy a z konečné pokračuje: zůstává se sedět, není to přestup a rezerva není potřeba
  const goesOn = (a, b) => (throughOf(net).next.get(a.tripIndex)?.includes(b.tripIndex) ?? false) && b.fromPos === 0 && Math.abs(b.dep - a.arr) < 1800
    && a.toPos === schedule(net, a.tripIndex).stops.length - 1;
  // označí takové jízdy (stay) a vynechá mezi nimi chůzi
  function settle(legs) {
    const out = [];
    for (const l of legs) {
      if (l.type === 'ride') {
        const k = out.findLastIndex((x) => x.type === 'ride');
        if (k >= 0 && goesOn(out[k], l)) { out.length = k + 1; out.push({ ...l, stay: true }); continue; }
        if (l.stay) { const { stay, ...ride } = l; out.push(ride); continue; }
      }
      out.push(l);
    }
    return out;
  }
  const changesIn = (legs) => Math.max(0, legs.filter((l) => l.type === 'ride' && !l.stay).length - 1);

  // Přípoj, který se stíhá jen díky jeho zpoždění (podle řádu by ujel): na jízdě lucky = rezerva v min. Řidič může
  // zpoždění dohnat, proto se s rezervou pod q.lucky minut vůbec nenabídne (c.risky); q.lucky = 0 nevyřazuje.
  // Za kolik s odjede po spoji (jízdě) leg další spoj téže linky z téže zastávky (null = dnes už žádný). Jen spoje jedoucí
  // aspoň v jeden stejný den (jiná pracovní/víkendová varianta se nepočítá).
  function nextRun(leg) {
    // podle plánu (základní síť): zpožděný spoj má v živé síti vlastní vzor bez sourozenců, proto zpátky na původní spoj
    const own = live.origin ? live.origin(leg.tripIndex) : leg.tripIndex, p = tripPattern(net)[own];
    const stop = net.patStops[net.patStart[p] + leg.fromPos], nextStop = net.patStops[net.patStart[p] + leg.fromPos + 1], tag = net.patTag[p];
    const t0 = net.time(p, own - net.patTripStart[p], leg.fromPos, 1), mask = net.svcMask[net.tripSvc[own]];
    let best = null;
    // všechny vzory téže linky, které z této zastávky pokračují stejným směrem (linka jezdí často ve zkrácených variantách)
    for (let k = net.stopPatStart[stop]; k < net.stopPatStart[stop + 1]; k++) {
      const q = net.stopPatP[k], i = net.stopPatI[k];
      if (net.patTag[q] !== tag || net.patStops[net.patStart[q] + i + 1] !== nextStop) continue;
      for (let g = net.patTripStart[q], end = net.patTripStart[q + 1]; g < end; g++) {
        if (g === own || !(net.svcMask[net.tripSvc[g]] & mask)) continue;
        const d = net.time(q, g - net.patTripStart[q], i, 1) - t0;
        if (d > 0 && (best === null || d < best)) best = d;
      }
    }
    return best;
  }
  // U každého přestupu: co hledání požadovalo (need = pravidlo zastávky/stanice + chůze, bez tvé volby „přestup ±N min“;
  // req = need + tvoje rezerva navíc) a za kolik s jede další spoj téže linky (wait, null = dnes už žádný). Z toho aplikace
  // sama pozná těsný přestup (web/src/journey.js tightOf): na hraně a zároveň by zmeškání bolelo (řídká linka); v MHD ne.
  // Stejné číslo používají i Sledované, aby seznam, detail a upozornění neříkaly pokaždé něco jiného.
  function markTransfers(c, q) {
    let prev = null;
    for (const l of c.legs) {
      if (l.type !== 'ride') continue;
      if (prev && !l.stay) { const base = Math.round(need(prev, l, { ...q, extra: 0 })); l.xfer = { need: base, req: base + (q.extra ?? 0), wait: nextRun(l) }; }
      prev = l;
    }
    return c;
  }
  function markLucky(c, q) {
    let prev = null;
    for (const l of c.legs) {
      if (l.type !== 'ride') continue;
      if (prev && !l.stay && (prev.arrDelay || l.depDelay)) {
        const needed = need(prev, l, q);
        if (prev.arr - prev.arrDelay + needed > l.dep - l.depDelay) {
          const spare = Math.floor((l.dep - prev.arr - needed) / 60);
          l.lucky = Math.max(0, spare);
          if (spare < (q.lucky ?? 0)) Object.defineProperty(c, 'risky', { value: true, configurable: true }); // ven se neposílá
        }
      }
      prev = l;
    }
    return c;
  }

  // ---------- všechny výhodné cesty v časovém okně (jedním průchodem, viz raptor.js profile) ----------
  const CHUNK = 2400, CHUNK_MIN = 900, CHUNK_MAX = 6 * 3600, HORIZON = 30 * 3600;
  // další okno podle toho, jak hustě zatím spojení vycházejí (nic nenalezeno = dvojnásobek)
  const nextLen = (len, found, done) => Math.min(CHUNK_MAX, Math.max(CHUNK_MIN, found ? Math.ceil((done / found) * 5) : len * 2));
  const optOf = (q, exclude) => ({ minChange: q.minChange ?? 0, extra: q.extra ?? 0, long: q.long, exact: q.exact, maxRides: (q.maxTransfers ?? maxRounds - 1) + 1, skip: skipOf(exclude), access: q.access });
  // until = zajímají jen cesty s příjezdem nejpozději tehdy (hledání pak většinu sítě vůbec neprojde)
  function between(q, t0, t1, exclude = q.exclude, until = null) {
    const id = JSON.stringify([q.from, q.to, q.day, t0, t1, q.minChange, q.extra, q.lucky, q.long, q.exact, q.maxTransfers, exclude, until, q.access && [...q.access]]);
    let list = windows.get(id);
    if (!list) {
      list = scan(q, t0, t1, exclude, until);
      if (windows.size >= 60) windows.delete(windows.keys().next().value);
      windows.set(id, list);
    }
    return list;
  }
  function scan(q, t0, t1, exclude, until) {
    const n = norm(q.day, t0);
    const opt = { ...optOf(q, exclude), ...(until === null ? {} : { until: until - n.offset }) };
    // Trip-Based: jen s výchozí rezervou na přestup a bez delší chůze, jinak RAPTOR. Skryté druhy a linky jdou přes stejné
    // přestupy (v pokusech se nic neztratilo: bez autobusu 0 z 58 spojení, po kolejích 0 z 50).
    const engine = engineOf(opt, n.d);
    const raw = engine ? engine.profile(q.from, q.to, n.t, n.t + (t1 - t0), { ...opt, lb: makeBounds(live)(q.to, null, until === null ? INF : until - t0 + 1) })
      : fwd.profile(q.from, q.to, n.d, n.t, n.t + (t1 - t0), opt);
    return raw.map((r) => {
      const i = r.legs.findIndex((l) => l.type === 'ride');
      let depart = n.offset + r.legs[i].dep;
      for (let w = 0; w < i; w++) depart -= walkSec(r.legs[w].from, r.legs[w].to);
      depart -= q.access?.get(r.legs[0].from) ?? 0;
      const c = shape(r.legs, n.offset, depart, n.offset + r.arrive, q);
      return r.slow ? Object.defineProperty(c, 'slow', { value: true }) : c; // jen pro výběr, ven se neposílá
    }).filter((c) => !c.risky);
  }
  // z nich ty, kde pozdější odjezd vždy znamená pozdější příjezd (vzestupně podle odjezdu)
  function fastest(list) {
    const out = [];
    let arrive = Infinity;
    for (const c of [...list].sort((a, b) => b.depart - a.depart || a.arrive - b.arrive || a.transfers - b.transfers)) {
      if (c.arrive < arrive && !c.slow) { out.push(c); arrive = c.arrive; }
    }
    return out.reverse();
  }
  // `count` spojení s odjezdem od `from` / s příjezdem do `until`; all = i ta s méně přestupy, která nejsou nejrychlejší
  // aspoň tři spojení, ale déle než trojnásobek rozpočtu se na ně nečeká
  const enough = (main, start, budget) => { const ms = performance.now() - start; return main.length >= 3 ? ms > budget : main.length > 0 && ms > 3 * budget; };
  // budget (ms): rychlá odpověď nečeká na plný počet – jakmile něco má a čas vypršel, vrátí to; úplná odpověď pak
  // prošlá okna nepočítá znovu
  function later(q, from, count, budget = Infinity) {
    const all = [], start = performance.now();
    let main = [];
    for (let t = from, len = CHUNK; main.length < count && t < from + HORIZON && !enough(main, start, budget);) {
      all.push(...between(q, t, t + len - 1));
      main = fastest(all);
      t += len;
      len = nextLen(len, main.length, t - from);
    }
    return { all, main: main.slice(0, count) };
  }
  function earlier(q, until, count, budget = Infinity) {
    const all = [], start = performance.now();
    let main = [];
    const end = latestDeparture(q.from, q.to, q.day, until, optOf(q, q.exclude));
    for (let t = end, len = CHUNK; end !== null && main.length < count && t > end - HORIZON && !enough(main, start, budget);) {
      all.push(...between(q, t - len + 1, t, q.exclude, until));
      main = fastest(all);
      t -= len;
      len = nextLen(len, main.length, end - t);
    }
    return { all, main: main.slice(-count) };
  }

  // Ze stejných spojů se dá často přestoupit na víc místech a algoritmus bere první, které časově vyjde (vystup na
  // Divadle pod Palmovkou a dojdi na Palmovku). Přestoupí se tam, kde se jde nejméně; stejně dlouho = víc času.
  const MIN_GAIN = 60, COMFORT_SPARE = 120, MAX_WAIT = 15 * 60; // s: o kolik víc rezervy stojí za přesun, jaká rezerva stačí a nejdéle se čeká
  function lessWalking(c, q) {
    const at = c.legs.map((l, i) => (l.type === 'ride' ? i : -1)).filter((i) => i >= 0);
    if (at.length < 2) return c;
    const rides = at.map((i) => ({ ...c.legs[i] })), walks = [];
    for (let k = 0; k + 1 < rides.length; k++) {
      const a = rides[k], b = rides[k + 1];
      if (b.stay) { walks[k] = null; continue; }
      const psA = live.patStart[a.pattern], endA = live.patStart[a.pattern + 1] - psA, psB = live.patStart[b.pattern];
      const pa = schedule(net, a.tripIndex), pb = schedule(net, b.tripIndex);
      const walkOf = (x, y) => (x === y ? 0 : walkSec(x, y) || null);
      let best = { w: walkOf(a.to, b.from) ?? DEFAULT_WALK, spare: b.dep - a.arr, i: a.toPos, j: b.fromPos };
      const was = best.w, cands = [], room = [];
      const tight = best.spare - need(a, b, q);
      for (let i = a.fromPos + 1; i < endA; i++) {
        if (!(live.patFlags[psA + i] & 2)) continue;
        const x = live.patStops[psA + i], arr = a.arr + late(pa.arr[i], pa.arr[a.toPos]);
        for (let j = 0; j < b.toPos; j++) {
          if (!(live.patFlags[psB + j] & 1)) continue;
          const y = live.patStops[psB + j], w = walkOf(x, y);
          const far = w > best.w;
          if (w === null || (far && (tight >= TIGHT_SPARE || i >= a.toPos || w > was + ROOM_WALK || net.stopNode?.[x] !== net.stopNode?.[y]))) continue;
          const spare = b.dep + late(pb.dep[j], pb.dep[b.fromPos]) - arr;
          const needed = pad(x === y ? change(x, q.minChange) : transferNeed(net, x, y, w, q.minChange), q.extra);
          if (far) { if (spare <= MAX_WAIT && spare - needed >= tight + ROOM_GAIN) room.push({ w, i, j }); continue; }
          if (spare >= needed) cands.push({ w, spare, needed, i, j });
          if (spare >= needed && (w < best.w || spare > best.spare)) best = { w, spare, i, j };
        }
      }
      if (best.w > was - 30) best = { i: a.toPos, j: b.fromPos }; // kvůli pár metrům se nemění
      // Přestup co nejdřív (20. 12., tramvaj 10 → 16: na Orionce 2 min, ačkoli spoje spolu jedou po stejné trati): neproběhla-li výše úprava kvůli chůzi,
      // vystoupí se na PRVNÍM společném místě, kde to jde bez větší chůze, a čeká se tam. Cílový spoj je tentýž, příjezd se nemění, jen je rezerva největší
      // (zpoždění první linky se vstřebá) a první linka jede kratší. Platí pro všechny přestupy, ne jen těsné; aspoň o minutu víc rezervy a nejvýš 15 min čekání.
      if (best.i === a.toPos && best.j === b.fromPos) {
        const now = b.dep - a.arr;
        const ok = cands.filter((x) => x.w <= was && x.i < a.toPos && x.spare >= x.needed + COMFORT_SPARE && x.spare <= MAX_WAIT && x.spare >= now + MIN_GAIN).sort((p, r) => p.i - r.i || p.w - r.w || r.spare - p.spare)[0];
        if (ok) best = ok;
        else if (room.length) best = room.sort((p, r) => p.i - r.i || p.w - r.w)[0]; // těsný přestup: radši pár kroků navíc než honička
      }
      a.arr += late(pa.arr[best.i], pa.arr[a.toPos]);
      a.toPos = best.i; a.to = live.patStops[psA + best.i]; a.arrDelay = late(a.arr, pa.arr[best.i]);
      b.dep += late(pb.dep[best.j], pb.dep[b.fromPos]);
      b.fromPos = best.j; b.from = live.patStops[psB + best.j]; b.depDelay = late(b.dep, pb.dep[best.j]);
      walks[k] = a.to === b.from ? null : { type: 'walk', from: a.to, to: b.from, dep: a.arr, arr: a.arr + (walkSec(a.to, b.from) || DEFAULT_WALK) };
    }
    const legs = c.legs.slice(0, at[0]);
    rides.forEach((r, k) => { legs.push(r); if (walks[k]) legs.push(walks[k]); });
    legs.push(...c.legs.slice(at.at(-1) + 1));
    return { ...c, legs };
  }

  // ---------- seznam spojení ----------
  const key = (c) => `${c.depart}|${c.arrive}|` + c.legs.filter((l) => l.type === 'ride').map((l) => `${l.tripIndex}@${l.dep}`).join();
  // b je ve všem aspoň tak dobré jako a (vyrazím později, dojedu dřív, nepřestupuju víc)
  const uses = (c, kinds) => c.legs.some((l) => l.type === 'ride' && kinds.includes(l.line?.kind));
  const road = (c) => c.legs.reduce((n, l) => n + (l.type !== 'ride' ? 0 : l.line?.kind === 'bus' ? 2 : l.line?.kind === 'tram' ? 1 : 0), 0);
  const beats = (b, a) => b.depart >= a.depart && b.arrive <= a.arrive && b.transfers <= a.transfers && road(b) <= road(a);

  // Do téhož vlaku jde často nastoupit o pár stanic dřív (ULB: tramvají 25 na Etterbeek místo osmičkou do Boitsfortu).
  // Je to jistější: ujede-li přípoj, dá se vlak dohnat na další stanici. Vrací upravené spojení, nebo původní.
  function boardEarlier(q, c) {
    const rides = c.legs.filter((l) => l.type === 'ride');
    const i = rides.findIndex((l) => l.line?.kind === 'train');
    if (i < 1) return c; // před vlakem nic nejede
    const train = rides[i], ps = live.patStart[train.pattern], planned = schedule(net, train.tripIndex);
    const before = road({ legs: rides.slice(0, i) });
    for (let pos = Math.max(0, train.fromPos - BOARD_STOPS); pos < train.fromPos; pos++) {
      if (!(live.patFlags[ps + pos] & 1)) continue;
      const stop = live.patStops[ps + pos], dep = train.dep - late(planned.dep[train.fromPos], planned.dep[pos]);
      // levná kontrola: vyplatí se to vůbec hledat? (dá se tam dojet dost brzy a nevyrazit o moc dřív?)
      const earliest = Math.max(c.depart - BOARD_SLACK, q.arriveBy ? -Infinity : q.time);
      if (!reachable(q, q.from, station(stop), earliest, dep - OUTSIDE_BUFFER, i)) continue;
      const v = search({ ...q, to: station(stop), time: dep - OUTSIDE_BUFFER, arriveBy: true, maxTransfers: i - 1, notBefore: earliest });
      if (!v || v.depart < c.depart - BOARD_SLACK || (!q.arriveBy && v.depart < q.time) || road(v) > before) continue;
      const head = [...v.legs], last = head.filter((l) => l.type === 'ride').at(-1);
      if (!last || head.some((l) => l.tripIndex === train.tripIndex) || last.arr + need(last, { from: stop }, q) > dep) continue;
      const end = head.at(-1);
      if (end.type === 'walk') head[head.length - 1] = { ...end, to: stop };
      else if (end.to !== stop) head.push({ type: 'walk', from: end.to, to: stop, dep: end.arr, arr: end.arr + (walkSec(end.to, stop) || DEFAULT_WALK) });
      const legs = [...head, { ...train, from: stop, fromPos: pos, dep }, ...c.legs.slice(c.legs.indexOf(train) + 1)];
      return { depart: v.depart, arrive: c.arrive, transfers: changesIn(legs), legs };
    }
    return c;
  }

  // Celá cesta pěšky, když je to kousek a nevyjde o moc hůř než jet (nejbližší dvojice zastávek; q.walkM = metry po
  // chodnících mezi místy, když je služba zná – přes řeku nebo koleje se pak nenabídne)
  function walkOnly(q, list) {
    if (q.exact || !net.lat || list.some((c) => c.legs.every((l) => l.type === 'walk'))) return null;
    let from = -1, to = -1, m = Infinity, best = Infinity;
    for (const a of q.from) for (const b of q.to) {
      const d = distM({ lat: net.lat[a], lon: net.lon[a] }, { lat: net.lat[b], lon: net.lon[b] });
      const all = d + (q.access?.get(a) ?? 0) * 1.2;
      if (all < best) { best = all; m = d; from = a; to = b; }
    }
    if (!(m <= WALK_ONLY_M) || from === to || q.walkM > WALK_ONLY_PATH_M) return null;
    const lead = q.access?.get(from) ?? 0, w = lead + walkSecs(q.walkM ?? m);
    if (q.arriveBy) {
      if (list.length && q.time - w < Math.max(...list.map((c) => c.depart)) - WALK_ONLY_SLACK) return null;
    } else if (list.length && q.time + w > Math.min(...list.map((c) => c.arrive)) + WALK_ONLY_SLACK) return null;
    const depart = q.arriveBy ? q.time - w : q.time;
    return { depart, arrive: depart + w, transfers: 0, legs: [{ type: 'walk', from, to, dep: depart + lead, arr: depart + w }] };
  }

  // Jen první spojení (tři běhy algoritmu): ukáže se hned, než se dopočítá celý seznam
  function first(q) {
    const c = search(q), list = c && !c.risky ? [c] : [];
    const w = walkOnly(q, list);
    if (w) list.push(w);
    return list.sort((a, b) => a.depart - b.depart || a.arrive - b.arrive);
  }

  // Víc spojení seřazených podle odjezdu. Bez `shown` první stránka (u příjezdu poslední, která to ještě stihnou);
  // se `shown` a dir 'earlier' / 'later' se k zobrazeným přidá `count` dřívějších / pozdějších – zobrazené nezmizí.
  function connections(q, { count = 4, shown = [], dir = q.arriveBy ? 'earlier' : 'later', variants = true, budget = Infinity } = {}) {
    const back = dir === 'earlier', bounded = q.arriveBy && !shown.length;
    // další v řadě: později = odjezd po posledním zobrazeném, dřív = příjezd před prvním
    const edge = back ? (shown.length ? Math.min(...shown.map((c) => c.arrive)) - 1 : q.time)
      : (shown.length ? Math.max(...shown.map((c) => c.depart)) + 1 : q.time);
    const { all, main } = (back ? earlier : later)(q, edge, count, budget);
    const found = [...main];
    // k nejrychlejším i varianta s méně přestupy, když nedojede o moc později
    for (const c of main) {
      const v = all.filter((x) => x.depart >= c.depart && x.transfers < c.transfers && x.arrive <= c.arrive + FEWER_SLACK && (!bounded || x.arrive <= q.time))
        .sort((x, y) => x.arrive - y.arrive || y.depart - x.depart)[0];
      if (v) found.push(v);
    }
    // Jistější varianty: bez autobusu (tramvaj 25 k nádraží) a úplně po kolejích (k nádraží pěšky); smí dojet o chvíli později
    for (const kinds of variants ? [['bus'], ROAD] : []) {
      const want = main.filter((c) => uses(c, kinds));
      if (!want.length) continue;
      const exclude = { kinds: [...(q.exclude?.kinds ?? []), ...kinds], lines: q.exclude?.lines };
      const lo = q.arriveBy || back ? want[0].depart - SAFER_EARLIER : Math.max(q.time, want[0].depart - SAFER_EARLIER);
      const latestArrive = Math.max(...want.map((c) => c.arrive)) + RAIL_SLACK;
      const other = between(q, lo, want.at(-1).depart + CHUNK / 2, exclude, bounded ? Math.min(q.time, latestArrive) : latestArrive);
      for (const c of want) {
        const latest = bounded ? Math.min(q.time, c.arrive + RAIL_SLACK) : c.arrive + RAIL_SLACK;
        const v = other.filter((x) => x.arrive <= latest).sort((x, y) => y.depart - x.depart || x.arrive - y.arrive)[0];
        if (v) found.push(v);
      }
    }
    // O přestup chudší cesty, které za přestup navíc skoro nic nepřinesou, nahradí ty s přestupem navíc. Profil je má
    // už spočítané (pro každý počet jízd zvlášť), žádné další hledání není potřeba.
    const most = Math.max(0, ...main.map((c) => c.transfers));
    if (most >= 1) found.push(...all.filter((c) => c.transfers < most && (!bounded || c.arrive <= q.time) && (!back || !shown.length || c.arrive <= edge) && main.some((m) => cheaper(c, m))));
    // Přímý spoj se ukáže, i když přestup ušetří pár minut (1. 1. 2027 v noci: 95 na Bulovku 1:28–1:52 chyběla vedle C+201 1:33–1:50, v detailu sousedního
    // spoje ale byla). Jen ty, které jiný přímý spoj nepřekoná – `all` je v rámci počtu přestupů už vybrané.
    if (most >= 1) found.push(...all.filter((c) => c.transfers === 0 && (!bounded || c.arrive <= q.time) && (!back || !shown.length || c.arrive <= edge)
      && main.some((m) => m.transfers > 0 && m.depart - c.depart <= DIRECT_EARLIER && m.depart >= c.depart && c.arrive - m.arrive <= DIRECT_LATER)));
    // Jistější přestup: těsné cesty z `main` dostanou k sobě variantu s větší rezervou (vyrazí dřív, dojede stejně); není „přebita“
    const safer = new WeakSet();
    if (variants) {
      const tight = main.filter((c) => spareOf(c, q) < TIGHT_SPARE);
      if (tight.length) {
        const hi = Math.max(...tight.map((c) => c.depart)) + 5 * 60;
        const roomy = { ...q, extra: (q.extra ?? 0) + SAFER_GAIN };
        // těsné cesty, které jedou blízko sebe, mají společné okno; vzdálené každá svoje (jedno okno přes půl dne s příjezdem podle té
        // poslední bylo nejdražší částí celého hledání)
        const groups = [];
        for (const c of [...tight].sort((a, b) => a.depart - b.depart)) { const g = groups.at(-1); if (g && c.depart - g[0].depart < SAFER_BEFORE) g.push(c); else groups.push([c]); }
        const listOf = new Map();
        for (const g of groups) {
          const latest = Math.max(...g.map((c) => c.arrive)) + SAFER_LATE;
          // dřív než zadaný odjezd ne: na dotaz „od 16:30“ vycházel spoj v 16:22 (22. 12.)
          const wide = { ...roomy, maxTransfers: Math.max(...g.map((c) => c.transfers)) }, lo = Math.max(q.arriveBy ? 0 : q.time, g[0].depart - SAFER_BEFORE), end = bounded ? Math.min(q.time, latest) : latest;
          // nejdřív jedním během ověřit, že s větší rezervou se tam do té doby vůbec dá dojet (u delších cest většinou ne)
          const list = reachable(wide, q.from, q.to, lo, end, wide.maxTransfers + 1) ? between(wide, lo, hi, q.exclude, end) : [];
          for (const c of g) listOf.set(c, list);
        }
        for (const c of tight) {
          const list = listOf.get(c);
          const own = spareOf(c, q);
          const v = list.filter((x) => x.arrive <= c.arrive + SAFER_LATE && x.depart >= c.depart - SAFER_BEFORE && x.transfers <= c.transfers && (!bounded || x.arrive <= q.time)
            && key(x) !== key(c) && spareOf(x, q) >= own + SAFER_GAIN).sort((x, y) => spareOf(y, q) - spareOf(x, q) || y.depart - x.depart)[0];
          if (!v) continue;
          // požadavek na přestup (xfer.req) je podle původního dotazu, ne podle hledání s rezervou navíc
          for (const l of v.legs) if (l.xfer) l.xfer.req = l.xfer.need + (q.extra ?? 0);
          safer.add(v);
          found.push(v);
        }
      }
    }
    const moved = variants ? found.map((c) => { const m = boardEarlier(q, c); if (safer.has(c)) safer.add(m); return m; }) : found;
    const out = [...shown], seen = new Set(shown.map(key));
    for (const c of moved) {
      if (seen.has(key(c)) || (!safer.has(c) && (out.some((o) => beats(o, c)) || [...moved, ...shown].some((o) => cheaper(o, c))))) continue;
      seen.add(key(c));
      // nové se navzájem přebíjejí, už zobrazené zůstávají
      for (let i = out.length - 1; i >= shown.length; i--) if (beats(c, out[i]) && !safer.has(out[i])) out.splice(i, 1);
      out.push(c);
    }
    if (!shown.length) { const w = walkOnly(q, out); if (w) out.push(w); }
    return out.sort((a, b) => a.depart - b.depart || a.arrive - b.arrive);
  }

  // ---------- přes zastávku ----------
  // Dvě hledání za sebou: seznam k zastávce „přes“ a ke každému pokračování (u příjezdu pozpátku). Projíždí-li tam
  // týž spoj dál, nepřestupuje se.
  function join(q, a, b) {
    const legs = [...a.legs];
    let rest = [...b.legs];
    const lastRide = legs.findLastIndex((l) => l.type === 'ride'), firstRide = rest.findIndex((l) => l.type === 'ride');
    const x = legs[lastRide], y = rest[firstRide];
    if (x && y && lastRide === legs.length - 1 && firstRide === 0 && sameRun(x, y)) {
      legs[lastRide] = ridden(x, y);
      rest = rest.slice(1);
    } else {
      if (x && y && !catches(x, y, q)) return null; // na pokračování by se to nestihlo
      const end = legs.at(-1), start = rest[0];
      if (end && start && end.to !== start.from) legs.push({ type: 'walk', from: end.to, to: start.from, dep: end.arr, arr: end.arr + (walkSec(end.to, start.from) || DEFAULT_WALK) });
    }
    legs.push(...rest);
    // konec první části a začátek druhé bývá pěšky: jeden úsek, ne dva za sebou
    for (let i = legs.length - 1; i > 0; i--) {
      const u = legs[i - 1], v = legs[i];
      if (u.type !== 'walk' || v.type !== 'walk') continue;
      const sec = walkSec(u.from, v.to) || (u.arr - u.dep) + (v.arr - v.dep);
      legs.splice(i - 1, 2, ...(u.from === v.to ? [] : [{ type: 'walk', from: u.from, to: v.to, dep: u.dep, arr: u.dep + sec }]));
    }
    const all = settle(legs), transfers = changesIn(all);
    if (transfers > (q.maxTransfers ?? maxRounds - 1)) return null;
    return markLucky({ depart: a.depart, arrive: b.arrive, transfers, legs: all }, q);
  }
  // K vybranému pokračování co nejpozdější cesta k zastávce „přes“, ať se tam nečeká (hlavní nádraží 54 min)
  function tighten(q, stops, c, b) {
    const ride = b.legs.find((l) => l.type === 'ride');
    if (!ride) return c;
    for (const time of [b.depart, b.depart - pad(change(ride.from, q.minChange ?? 0), q.extra ?? 0)]) {
      const a = search({ ...q, to: stops, time, arriveBy: true, notBefore: c.depart + 1 });
      const v = a && join(q, a, b);
      if (v && !v.risky && v.depart > c.depart && v.arrive <= c.arrive && v.transfers <= c.transfers) return v;
    }
    return c;
  }
  // dojedou-li dvě stejně, zůstane pozdější odjezd (a u stejného odjezdu dřívější příjezd)
  function latest(list) {
    let arrive = Infinity;
    return [...list].sort((a, b) => b.depart - a.depart || a.arrive - b.arrive).filter((c) => c.arrive < arrive && (arrive = c.arrive, true)).reverse();
  }
  function via(q, stops, { count = 4 } = {}) {
    const out = [];
    const add = (c) => { if (c && !c.risky) out.push(c); };
    if (!q.arriveBy) {
      // několik odjezdů k zastávce „přes“ často chytá týž spoj dál: hledá se i od dalšího času, dokud jich není dost
      for (let from = q.time, round = 0; round < 3 && latest(out).length < count; round++) {
        const before = out.length;
        for (const a of connections({ ...q, to: stops, time: from }, { count })) {
          const next = { ...q, from: stops, time: a.arrive, access: null };
          let b = search(next), joined = b && join(q, a, b);
          if (!joined) { b = search({ ...next, fromRide: true }); joined = b && join(q, a, b); }
          if (joined) add(tighten(q, stops, joined, b));
        }
        if (out.length === before) break;
        from = Math.max(...out.map((c) => c.depart)) + 1;
      }
    } else {
      for (const b of connections({ ...q, from: stops, access: null }, { count, dir: 'earlier' })) {
        const prev = { ...q, to: stops, time: b.depart };
        const through = search(prev), joined = through && join(q, through, b);
        if (joined) { add(joined); continue; }
        const ride = b.legs.find((l) => l.type === 'ride');
        const a = ride && search({ ...prev, time: b.depart - pad(change(ride.from, q.minChange ?? 0), q.extra ?? 0) });
        add(a && join(q, a, b));
      }
    }
    return latest(out);
  }

  // ---------- posouvání jedné etapy: dřívější a pozdější spoje mezi stejnými stanicemi ----------
  let byNode = null;
  function station(stop) {
    if (!byNode) { byNode = new Map(); net.stopNode.forEach((nd, i) => { (byNode.get(nd) ?? byNode.set(nd, []).get(nd)).push(i); }); }
    return byNode.get(net.stopNode[stop]);
  }
  // čas potřebný na přestup z jízdy a na jízdu b (q = dotaz: minChange, extra)
  // nejmenší rezerva (s) nad požadovaný čas na přestup přes všechny přestupy cesty; bez přestupu nekonečno
  function spareOf(c, q) {
    let m = Infinity, prev = null;
    for (const l of c.legs) {
      if (l.type !== 'ride') continue;
      if (prev && !l.stay) m = Math.min(m, l.dep - prev.arr - need(prev, l, q));
      prev = l;
    }
    return m;
  }
  const need = (a, b, q) => pad(a.to === b.from ? change(a.to, q.minChange ?? 0) : transferNeed(net, a.to, b.from, walkSec(a.to, b.from) || DEFAULT_WALK, q.minChange ?? 0), q.extra ?? 0);

  // b je tentýž spoj, který z místa výstupu z a jede dál: nepřestupuje se
  const sameRun = (a, b) => a.tripIndex === b.tripIndex && b.dep >= a.arr && b.dep - a.arr < 1800;
  const ridden = (a, b) => ({ ...a, to: b.to, toPos: b.toPos, arr: b.arr, arrDelay: b.arrDelay });
  const catches = (a, b, q) => sameRun(a, b) || goesOn(a, b) || a.arr + need(a, b, q) <= b.dep;

  // všechny přímé jízdy mezi stanicemi etapy v okolí jejího odjezdu (časy od půlnoci dne q.day)
  function directRides(leg, day, exclude) {
    const skip = skipOf(exclude), targets = new Set(station(leg.to)), found = new Map();
    const d = day + Math.floor(leg.dep / DAY);
    for (const s of station(leg.from)) {
      for (let e = live.stopPatStart[s]; e < live.stopPatStart[s + 1]; e++) {
        const p = live.stopPatP[e], i = live.stopPatI[e];
        if (skip && skip[live.patTag[p]]) continue;
        const ps = live.patStart[p], len = live.patStart[p + 1] - ps;
        let j = i + 1;
        while (j < len && !(targets.has(live.patStops[ps + j]) && (live.patFlags[ps + j] & 2))) j++;
        if (j === len) continue;
        for (let g = live.patTripStart[p], end = live.patTripStart[p + 1]; g < end; g++) {
          for (let di = d - 1; di <= d + 1; di++) {
            if (di < 0 || di >= net.days || !(live.svcMask[live.tripSvc[g]] & (1 << di))) continue;
            const off = DAY * (di - day), local = g - live.patTripStart[p];
            const dep = live.time(p, local, i, 1) + off, arr = live.time(p, local, j, 0) + off;
            const tripIndex = live.origin ? live.origin(g) : g;
            if (throughOf(net).whole.has(tripIndex)) break; // karty vybírají skutečné spoje, ne spojené jízdy
            const key = `${tripIndex}|${di}`, old = found.get(key);
            if (old && old.dep >= dep) continue; // ve stanici staví víckrát: nástup co nejpozději
            found.set(key, { type: 'ride', trip: net.tripIds ? net.tripIds[tripIndex] : tripIndex, tripIndex, pattern: p, fromPos: i, toPos: j,
              from: s, to: live.patStops[ps + j], dep, arr, line: lineOf(p), ...delays(tripIndex, i, j, dep - off, arr - off) });
          }
        }
      }
    }
    return [...found.values()].sort((a, b) => a.dep - b.dep || a.arr - b.arr);
  }

  // Jiné spoje i-té jízdy (počítáno jen po jízdách): `before` dřívějších, vybraný, `after` pozdějších.
  // fits: ok = sedí na sousední jízdy, missPrev = z předchozí se to nestíhá, missNext = další jízda by ujela.
  function alternatives(q, conn, i, { before = 3, after = 3 } = {}) {
    const rides = conn.legs.filter((l) => l.type === 'ride'), leg = rides[i], prev = rides[i - 1], next = rides[i + 1];
    const all = directRides(leg, q.day, q.exclude);
    let at = all.findIndex((o) => o.tripIndex === leg.tripIndex && o.dep === leg.dep);
    if (at < 0) at = all.findIndex((o) => o.dep >= leg.dep);
    if (at < 0) at = all.length;
    return all.slice(Math.max(0, at - before), at + after + 1).map((o) => ({
      ...o, current: o.tripIndex === leg.tripIndex && o.dep === leg.dep,
      fits: prev && !catches(prev, o, q) ? 'missPrev' : next && !catches(o, next, q) ? 'missNext' : 'ok',
    }));
  }

  // Spojení s vyměněnou i-tou jízdou. Sousední jízdy zůstávají, dokud na sebe sedí; jinak se ta strana dohledá znovu.
  // Navazuje-li na sebe tentýž spoj, je z toho jedna jízda. miss = kolikátá jízda se ani tak nestíhá (telefon poslal cestu, kde na sebe nesedí jiné dvě).
  // broken: 'prev' = k vybranému spoji se nedá dostat, 'next' = po něm už do cíle nic nejede.
  function swap(q, conn, i, option) {
    const rides = conn.legs.filter((l) => l.type === 'ride'), max = q.maxTransfers ?? maxRounds - 1;
    const { current, fits, ...ride } = option;
    let head = rides.slice(0, i), tail = rides.slice(i + 1), lead = null, trail = null;
    if (conn.legs[0]?.type === 'walk') lead = conn.legs[0];
    if (conn.legs.at(-1)?.type === 'walk') trail = conn.legs.at(-1);
    // Sousední jízda se nestíhá: hledá se nové navázání, a zkusí se i zůstat sedět ve vybraném spoji až tam, kam (nebo odkud) cesta stejně vede.
    // Přestup „ze sebe do sebe“ by hledání nenašlo, chce na něj čas (Jihlava – Praha: R9 stojí v Havlíčkově Brodě 3 min).
    const sameTrip = (from, to) => directRides({ from, to, dep: ride.dep }, q.day, null).find((o) => o.tripIndex === ride.tripIndex && Math.abs(o.dep - ride.dep) < DAY / 2);
    let mine = ride;
    if (head.length && !catches(head.at(-1), ride, q)) {
      const kept = [];
      head.forEach((h, j) => { const r = sameTrip(h.from, ride.to); if (r && r.dep < ride.dep && (!j || catches(head[j - 1], r, q))) kept.push({ mine: r, head: head.slice(0, j), depart: j ? head[0].dep : r.dep }); });
      const seated = kept.sort((a, b) => b.depart - a.depart)[0];
      const front = search({ ...q, to: [ride.from], time: ride.dep - pad(change(ride.from, q.minChange ?? 0), q.extra ?? 0), arriveBy: true, maxTransfers: Math.max(0, max - 1 - tail.length) });
      if (!front && !seated) return { broken: 'prev' };
      if (seated && !(front?.depart > seated.depart)) { mine = seated.mine; head = seated.head; } else {
        head = front.legs.filter((l) => l.type === 'ride');
        lead = front.legs[0].type === 'walk' ? front.legs[0] : null;
      }
    }
    if (tail.length && !catches(ride, tail[0], q)) {
      const onward = (r) => {
        const back = search({ ...q, from: [r.to], time: r.arr, arriveBy: false, fromRide: true, maxTransfers: Math.max(0, max - 1 - head.length) });
        return back && { mine: r, tail: back.legs.filter((l) => l.type === 'ride'), trail: back.legs.at(-1).type === 'walk' ? back.legs.at(-1) : null, arrive: back.arrive };
      };
      const found = [onward(ride)], tailWalk = trail ? trail.arr - trail.dep : 0;
      tail.forEach((h, j) => {
        const r = sameTrip(ride.from, h.to), rest = tail.slice(j + 1);
        if (!r || r.arr <= ride.arr) return;
        found.push(!rest.length || catches(r, rest[0], q) ? { mine: r, tail: rest, trail, arrive: (rest.at(-1) ?? r).arr + tailWalk } : onward(r));
      });
      const best = found.filter(Boolean).sort((a, b) => a.arrive - b.arrive || a.tail.length - b.tail.length)[0];
      if (!best) return { broken: 'next' };
      if (best.mine !== ride) mine = mine === ride ? best.mine : ridden(mine, best.mine);
      tail = best.tail;
      trail = best.trail;
    }
    const all = [], legs = [];
    for (const r of [...head, mine, ...tail]) if (all.length && sameRun(all.at(-1), r)) all.push(ridden(all.pop(), r)); else all.push(r);
    const miss = all.findIndex((r, k) => k && !catches(all[k - 1], r, q));
    // pěší úseky: na začátek a konec ty z cesty, mezi jízdami podle zastávek, kde se vystupuje a nastupuje
    if (lead && lead.to === all[0].from) legs.push({ ...lead, dep: all[0].dep - (lead.arr - lead.dep), arr: all[0].dep });
    all.forEach((r, k) => {
      const a = all[k - 1];
      if (a && a.to !== r.from && !goesOn(a, r)) legs.push({ type: 'walk', from: a.to, to: r.from, dep: a.arr, arr: a.arr + (walkSec(a.to, r.from) || DEFAULT_WALK) });
      legs.push(r);
    });
    if (trail && trail.from === all.at(-1).to) legs.push({ ...trail, dep: all.at(-1).arr, arr: all.at(-1).arr + (trail.arr - trail.dep) });
    const done = settle(legs);
    return { depart: done[0].dep, arrive: done.at(-1).arr, transfers: changesIn(done), legs: done, ...(miss > 0 ? { miss } : {}) };
  }

  // Cesta z toho, co si pamatuje telefon: jízda = { tripIndex, from, to, dep }, pěšky = { from, to, dep, arr }; časy od
  // půlnoci dne day. Zpoždění se mezitím mohlo změnit, proto se spoj hledá podle stanic a bere nejbližší v čase.
  function restore(day, refs) {
    const legs = [];
    for (const r of refs) {
      if (r.type === 'walk') { legs.push({ ...r }); continue; }
      const near = directRides(r, day, null).filter((o) => o.tripIndex === r.tripIndex && Math.abs(o.dep - r.dep) < DAY / 2)
        .sort((a, b) => Math.abs(a.dep - r.dep) - Math.abs(b.dep - r.dep))[0];
      if (!near) return null;
      legs.push(near);
    }
    const done = settle(legs);
    return { depart: done[0].dep, arrive: done.at(-1).arr, transfers: changesIn(done), legs: done };
  }

  // Kdy jízda, kterou telefon ukazuje, jede teď (r = { tripIndex, from, to, dep }); 'gone' = po hledání ji zrušili, null = neznámá
  function rideNow(day, r) {
    const near = directRides(r, day, null).filter((o) => o.tripIndex === r.tripIndex && Math.abs(o.dep - r.dep) < DAY / 2)
      .sort((a, b) => Math.abs(a.dep - r.dep) - Math.abs(b.dep - r.dep))[0];
    return near ?? (throughOf(net).whole.has(r.tripIndex) ? null : 'gone');
  }

  return { search, first, connections, via, restore, rideNow, alternatives, swap, setLive, setFast, node, accessible, get net() { return live; } };
}
