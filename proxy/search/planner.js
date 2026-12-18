// Hledání spojení nad balíkem: odjezd od / příjezd do, minimální přestup, nejvýš přestupů, živá zpoždění.
// Výsledek je vždy „těsný“: nejdřívější příjezd a k němu nejpozdější odjezd (u příjezdu: nejpozdější odjezd a k němu
// nejdřívější příjezd), ať se zbytečně nečeká na prvním přestupu. Proto se hledá i pozpátku (zrcadlená síť).
import { INF, DAY, mirrorNet, transferNeed, OUTSIDE_BUFFER } from './net.js';
import { distM, walkSecs } from './transfer.js';
import { patchNet, mirrorChanges, schedule, tripPattern } from './live.js';
import { makeRaptor } from './raptor.js';
import { makeBounds } from './bound.js';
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
const FEWER_SLACK = 30 * 60; // o kolik později smí dojet varianta s méně přestupy, aby stála za nabídnutí
// Za přestup navíc musí spojení ušetřit aspoň tolik (vyrazit později nebo dojet dřív), jinak se nenabídne: k letišti
// vycházely tři přestupy kvůli 2 minutám (zkouška 14. 12.)
const CHANGE_COST = 5 * 60;
const cheaper = (a, b) => a.transfers < b.transfers && a.legs.some((l) => l.type === 'ride')
  && Math.max(0, b.depart - a.depart) + Math.max(0, a.arrive - b.arrive) <= (b.transfers - a.transfers) * CHANGE_COST;

// potřebný čas na přestup s rezervou od uživatele; ubraná rezerva nejde pod nulu
const pad = (base, extra = 0) => Math.max(0, base + extra);

export function makePlanner(net, { maxRounds = 8 } = {}) {
  let changes = [], live = net, mirrored = null;
  let fwd = makeRaptor(net, maxRounds), bwd = null;
  const fast = new Map(); // den okna -> Trip-Based nad předpočítanými přestupy (tb.js); bez něj hledá RAPTOR
  let bounds = null;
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
    changes = list ?? [];
    live = changes.length ? patchNet(net, changes) : net;
    fwd = makeRaptor(live, maxRounds);
    bwd = null;
    bounds = null;
    for (const engine of fast.values()) engine.setLive(changes);
  }
  // zrcadlená síť vzniká až při prvním použití (u celé Belgie trvá pár sekund), pak se jen přidávají zpoždění
  function backward() {
    if (!bwd) {
      mirrored ??= mirrorNet(net);
      bwd = makeRaptor(changes.length ? patchNet(mirrored, mirrorChanges(net, mirrored, changes)) : mirrored, maxRounds);
    }
    return bwd;
  }
  // den a čas do tvaru 0 <= t < 24 h; offset = o kolik sekund je posunutý den
  const norm = (d, t) => { const k = Math.floor(t / DAY); return { d: d + k, t: t - k * DAY, offset: k * DAY }; };
  // Skryté v aplikaci: druhy dopravy (kinds) a linky (klíče „rozsah:číslo“ jako v nastavení, i starší „be:číslo“).
  function skipOf(exclude) {
    const kinds = new Set(exclude?.kinds), lines = new Set(exclude?.lines);
    if (!kinds.size && !lines.size) return null;
    return Uint8Array.from(net.lines, (l) => (kinds.has(l.kind) || lines.has(hiddenLineKey(l.scope, l.name)) || lines.has(hiddenLineKey(l.scope.split(':')[0], l.name)) ? 1 : 0));
  }
  // Dá se z `from` vyrazit v čase t a být v `to` nejpozději v `deadline`? (s od půlnoci dne q.day). Rychlá odpověď přes
  // Trip-Based, null = nevím (není předpočet nebo jiné nastavení) – volající pak použije latestDeparture.
  function reachable(q, from, to, t, deadline, maxRides) {
    const n = norm(q.day, t), engine = !q.long && !q.extra && (q.minChange ?? 0) === 180 ? fast.get(n.d) : null;
    if (!engine) { // bez Trip-Based (telefon): jeden dopředný běh RAPTORu odpoví přesně a stojí zlomek zpětného hledání nejpozdějšího odjezdu
      const r = fwd(from, to, n.d, n.t, false, { minChange: q.minChange ?? 0, extra: q.extra ?? 0, long: q.long, maxRides, skip: skipOf(q.exclude), access: q.access });
      return r.arrival < INF && n.offset + r.arrival <= deadline;
    }
    bounds ??= makeBounds(live);
    const found = engine.profile(from, to, n.t, n.t + 3600, { maxRides, skip: skipOf(q.exclude), access: q.access, lb: bounds(to, null) });
    return found.some((r) => n.offset + r.arrive <= deadline);
  }
  // nejpozdější odjezd (s od půlnoci dne d), abych byl v cíli nejpozději v `until`; null = nejde
  function latestDeparture(from, to, d, until, opt) {
    const n = norm(d, until);
    // zpětně jsou startovní zastávky cílem: chůze k nim se přičítá na konci
    const r = backward()(to, from, net.days - n.d, DAY - n.t, false, { ...opt, access: null, egress: opt.access });
    return r.arrival >= INF ? null : n.offset + DAY - r.arrival;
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
    const key = JSON.stringify([q.from, q.to, q.day, q.time, q.arriveBy, q.minChange, q.extra, q.maxTransfers, q.exclude, q.fromRide, q.lucky, q.long, q.access && [...q.access]]);
    if (memo.has(key)) return memo.get(key);
    const found = searchNow(q);
    if (memo.size > 500) memo.clear();
    memo.set(key, found);
    return found;
  }
  function searchNow({ from, to, day, time, arriveBy = false, minChange = 0, extra = 0, maxTransfers = maxRounds - 1, exclude = null, fromRide = false, lucky = 0, long = false, access = null }) {
    const opt = { minChange, extra, long, maxRides: maxTransfers + 1, skip: skipOf(exclude), access };
    let until = time;
    if (!arriveBy) {
      const n = norm(day, time);
      const first = fwd(from, to, n.d, n.t, false, { ...opt, fromRide });
      if (first.arrival >= INF) return null;
      until = n.offset + first.arrival;
    }
    let start = latestDeparture(from, to, day, until, opt);
    if (!arriveBy) start = Math.max(time, (start ?? time) - (fromRide ? pad(change(from[0], minChange), extra) : 0));
    if (start === null) return null;
    const n = norm(day, start);
    const r = fwd(from, to, n.d, n.t, true, { ...opt, fromRide });
    if (r.arrival >= INF || (arriveBy && n.offset + r.arrival > time)) return null;

    return shape(r.legs, n.offset, start, n.offset + r.arrival, { minChange, extra, lucky, access });
  }

  // úseky z algoritmu (časy od půlnoci jeho dne) do spojení s časy od půlnoci dne dotazu
  function shape(raw, offset, depart, arrive, q) {
    let t = depart + (q.access?.get(raw[0].from) ?? 0); // depart = kdy vyrazit z polohy, první úsek až po dojití
    const legs = raw.map((leg) => {
      if (leg.type === 'walk') { const out = { ...leg, dep: t, arr: t + walkSec(leg.from, leg.to) }; t = out.arr; return out; }
      const out = { ...leg, dep: offset + leg.dep, arr: offset + leg.arr, line: lineOf(leg.pattern), ...delays(leg.tripIndex, leg.fromPos, leg.toPos, leg.dep, leg.arr) };
      t = out.arr;
      return out;
    });
    const rides = legs.filter((l) => l.type === 'ride').length;
    return markTransfers(markLucky(lessWalking({ depart, arrive, transfers: Math.max(0, rides - 1), legs }, q), q), q);
  }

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
      if (prev) { const base = Math.round(need(prev, l, { ...q, extra: 0 })); l.xfer = { need: base, req: base + (q.extra ?? 0), wait: nextRun(l) }; }
      prev = l;
    }
    return c;
  }
  function markLucky(c, q) {
    let prev = null;
    for (const l of c.legs) {
      if (l.type !== 'ride') continue;
      if (prev && (prev.arrDelay || l.depDelay)) {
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
  const optOf = (q, exclude) => ({ minChange: q.minChange ?? 0, extra: q.extra ?? 0, long: q.long, maxRides: (q.maxTransfers ?? maxRounds - 1) + 1, skip: skipOf(exclude), access: q.access });
  // until = zajímají jen cesty s příjezdem nejpozději tehdy (hledání pak většinu sítě vůbec neprojde)
  function between(q, t0, t1, exclude = q.exclude, until = null) {
    const id = JSON.stringify([q.from, q.to, q.day, t0, t1, q.minChange, q.extra, q.lucky, q.long, q.maxTransfers, exclude, until, q.access && [...q.access]]);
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
    const engine = !opt.long && !opt.extra && opt.minChange === 180 ? fast.get(n.d) : null; // 180 = TB_MIN_CHANGE (tb.js)
    const raw = engine ? engine.profile(q.from, q.to, n.t, n.t + (t1 - t0), { ...opt, lb: (bounds ??= makeBounds(live))(q.to, null) })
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
      all.push(...between(q, t - len + 1, t).filter((c) => c.arrive <= until));
      main = fastest(all);
      t -= len;
      len = nextLen(len, main.length, end - t);
    }
    return { all, main: main.slice(-count) };
  }

  // Ze stejných spojů se dá často přestoupit na víc místech a algoritmus bere první, které časově vyjde (vystup na
  // Divadle pod Palmovkou a dojdi na Palmovku). Přestoupí se tam, kde se jde nejméně; stejně dlouho = víc času.
  function lessWalking(c, q) {
    const at = c.legs.map((l, i) => (l.type === 'ride' ? i : -1)).filter((i) => i >= 0);
    if (at.length < 2) return c;
    const rides = at.map((i) => ({ ...c.legs[i] })), walks = [];
    for (let k = 0; k + 1 < rides.length; k++) {
      const a = rides[k], b = rides[k + 1];
      const psA = live.patStart[a.pattern], endA = live.patStart[a.pattern + 1] - psA, psB = live.patStart[b.pattern];
      const pa = schedule(net, a.tripIndex), pb = schedule(net, b.tripIndex);
      const walkOf = (x, y) => (x === y ? 0 : walkSec(x, y) || null);
      let best = { w: walkOf(a.to, b.from) ?? DEFAULT_WALK, spare: b.dep - a.arr, i: a.toPos, j: b.fromPos };
      const was = best.w;
      for (let i = a.fromPos + 1; i < endA; i++) {
        if (!(live.patFlags[psA + i] & 2)) continue;
        const x = live.patStops[psA + i], arr = a.arr + late(pa.arr[i], pa.arr[a.toPos]);
        for (let j = 0; j < b.toPos; j++) {
          if (!(live.patFlags[psB + j] & 1)) continue;
          const y = live.patStops[psB + j], w = walkOf(x, y);
          if (w === null || w > best.w) continue;
          const spare = b.dep + late(pb.dep[j], pb.dep[b.fromPos]) - arr;
          const needed = pad(x === y ? change(x, q.minChange) : transferNeed(net, x, y, w, q.minChange), q.extra);
          if (spare >= needed && (w < best.w || spare > best.spare)) best = { w, spare, i, j };
        }
      }
      if (best.w > was - 30) best = { i: a.toPos, j: b.fromPos }; // kvůli pár metrům se nemění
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
      const quick = reachable(q, q.from, station(stop), earliest, dep - OUTSIDE_BUFFER, i);
      if (quick === false) continue;
      if (quick === null) {
        const lat = latestDeparture(q.from, station(stop), q.day, dep - OUTSIDE_BUFFER, { minChange: q.minChange ?? 0, extra: q.extra ?? 0, long: q.long, maxRides: i, skip: skipOf(q.exclude), access: q.access });
        if (lat === null || lat < c.depart - BOARD_SLACK || (!q.arriveBy && lat < q.time)) continue;
      }
      const v = search({ ...q, to: station(stop), time: dep - OUTSIDE_BUFFER, arriveBy: true, maxTransfers: i - 1 });
      if (!v || v.depart < c.depart - BOARD_SLACK || (!q.arriveBy && v.depart < q.time) || road(v) > before) continue;
      const head = [...v.legs], last = head.filter((l) => l.type === 'ride').at(-1);
      if (!last || head.some((l) => l.tripIndex === train.tripIndex) || last.arr + need(last, { from: stop }, q) > dep) continue;
      const end = head.at(-1);
      if (end.type === 'walk') head[head.length - 1] = { ...end, to: stop };
      else if (end.to !== stop) head.push({ type: 'walk', from: end.to, to: stop, dep: end.arr, arr: end.arr + (walkSec(end.to, stop) || DEFAULT_WALK) });
      const legs = [...head, { ...train, from: stop, fromPos: pos, dep }, ...c.legs.slice(c.legs.indexOf(train) + 1)];
      return { depart: v.depart, arrive: c.arrive, transfers: legs.filter((l) => l.type === 'ride').length - 1, legs };
    }
    return c;
  }

  // Celá cesta pěšky, když je to kousek a nevyjde o moc hůř než jet (nejbližší dvojice zastávek; q.walkM = metry po
  // chodnících mezi místy, když je služba zná – přes řeku nebo koleje se pak nenabídne)
  function walkOnly(q, list) {
    if (!net.lat || list.some((c) => c.legs.every((l) => l.type === 'walk'))) return null;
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
    const moved = variants ? found.map((c) => boardEarlier(q, c)) : found;
    const out = [...shown], seen = new Set(shown.map(key));
    for (const c of moved) {
      if (seen.has(key(c)) || out.some((o) => beats(o, c)) || [...moved, ...shown].some((o) => cheaper(o, c))) continue;
      seen.add(key(c));
      // nové se navzájem přebíjejí, už zobrazené zůstávají
      for (let i = out.length - 1; i >= shown.length; i--) if (beats(c, out[i])) out.splice(i, 1);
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
    if (x && y && lastRide === legs.length - 1 && firstRide === 0 && x.tripIndex === y.tripIndex && y.dep >= x.arr && y.dep - x.arr < 1800) {
      legs[lastRide] = { ...x, to: y.to, toPos: y.toPos, arr: y.arr, arrDelay: y.arrDelay };
      rest = rest.slice(1);
    } else {
      if (x && y && x.arr + need(x, y, q) > y.dep) return null; // na pokračování by se to nestihlo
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
    const transfers = Math.max(0, legs.filter((l) => l.type === 'ride').length - 1);
    if (transfers > (q.maxTransfers ?? maxRounds - 1)) return null;
    return markLucky({ depart: a.depart, arrive: b.arrive, transfers, legs }, q);
  }
  // K vybranému pokračování co nejpozdější cesta k zastávce „přes“, ať se tam nečeká (hlavní nádraží 54 min)
  function tighten(q, stops, c, b) {
    const ride = b.legs.find((l) => l.type === 'ride');
    if (!ride) return c;
    for (const time of [b.depart, b.depart - pad(change(ride.from, q.minChange ?? 0), q.extra ?? 0)]) {
      const a = search({ ...q, to: stops, time, arriveBy: true });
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
  const need = (a, b, q) => pad(a.to === b.from ? change(a.to, q.minChange ?? 0) : transferNeed(net, a.to, b.from, walkSec(a.to, b.from) || DEFAULT_WALK, q.minChange ?? 0), q.extra ?? 0);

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
      fits: prev && prev.arr + need(prev, o, q) > o.dep ? 'missPrev' : next && o.arr + need(o, next, q) > next.dep ? 'missNext' : 'ok',
    }));
  }

  // Spojení s vyměněnou i-tou jízdou. Sousední jízdy zůstávají, dokud na sebe sedí; jinak se ta strana dohledá znovu.
  // broken: 'prev' = k vybranému spoji se nedá dostat, 'next' = po něm už do cíle nic nejede.
  function swap(q, conn, i, option) {
    const rides = conn.legs.filter((l) => l.type === 'ride'), max = q.maxTransfers ?? maxRounds - 1;
    const { current, fits, ...ride } = option;
    let head = rides.slice(0, i), tail = rides.slice(i + 1), lead = null, trail = null;
    if (conn.legs[0]?.type === 'walk') lead = conn.legs[0];
    if (conn.legs.at(-1)?.type === 'walk') trail = conn.legs.at(-1);
    if (head.length && head.at(-1).arr + need(head.at(-1), ride, q) > ride.dep) {
      const front = search({ ...q, to: [ride.from], time: ride.dep - pad(change(ride.from, q.minChange ?? 0), q.extra ?? 0), arriveBy: true, maxTransfers: Math.max(0, max - 1 - tail.length) });
      if (!front) return { broken: 'prev' };
      head = front.legs.filter((l) => l.type === 'ride');
      lead = front.legs[0].type === 'walk' ? front.legs[0] : null;
    }
    if (tail.length && ride.arr + need(ride, tail[0], q) > tail[0].dep) {
      const back = search({ ...q, from: [ride.to], time: ride.arr, arriveBy: false, fromRide: true, maxTransfers: Math.max(0, max - 1 - head.length) });
      if (!back) return { broken: 'next' };
      tail = back.legs.filter((l) => l.type === 'ride');
      trail = back.legs.at(-1).type === 'walk' ? back.legs.at(-1) : null;
    }
    const all = [...head, ride, ...tail], legs = [];
    // pěší úseky: na začátek a konec ty z cesty, mezi jízdami podle zastávek, kde se vystupuje a nastupuje
    if (lead && lead.to === all[0].from) legs.push({ ...lead, dep: all[0].dep - (lead.arr - lead.dep), arr: all[0].dep });
    all.forEach((r, k) => {
      const a = all[k - 1];
      if (a && a.to !== r.from) legs.push({ type: 'walk', from: a.to, to: r.from, dep: a.arr, arr: a.arr + (walkSec(a.to, r.from) || DEFAULT_WALK) });
      legs.push(r);
    });
    if (trail && trail.from === all.at(-1).to) legs.push({ ...trail, dep: all.at(-1).arr, arr: all.at(-1).arr + (trail.arr - trail.dep) });
    return { depart: legs[0].dep, arrive: legs.at(-1).arr, transfers: all.length - 1, legs };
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
    return { depart: legs[0].dep, arrive: legs.at(-1).arr, legs };
  }

  return { search, first, connections, via, restore, alternatives, swap, setLive, setFast, get net() { return live; } };
}
