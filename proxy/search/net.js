// Kompaktní síť pro hledání spojení (prototyp, 11. 12. 2026). Čistý modul bez I/O: vstup jsou pole, výstup typed arrays,
// které se dají uložit a načíst beze změny (zatím jen v paměti). Postup a odhady: docs/HLEDANI.md.
//
// Vstup buildNet(inp):
//   stops:     [{ id, name?, lat?, lon?, node }]   node = stanice (zastávky stejné stanice mají přestup `defaultTransfer`)
//   services:  [bitová maska dní od `base`, bit i = jede v den i]   (nejvýš 32 dní)
//   days:      počet dní okna
//   trips:     [{ id, svc, stops: [idx], arr: [s], dep: [s], flags?: [1 = nástup, 2 = výstup] }]
//              časy v sekundách od půlnoci dne zahájení, po půlnoci i přes 86 400
//              seq?: [stop_sequence] (bez něj pořadí 0, 1, …) – podle něj se párují živá hlášení (live.js)
//              tag?: index do `lines` (linka spoje) – podle něj se skryté linky a druhy dopravy vynechají
//   lines?:    [{ scope, name, kind }]
//   transfers: [{ from, to, sec }]  (indexy zastávek) – přepíše výchozí přestup
// Výstup: typed arrays ve „vzorech“ (patterns): spoje se stejnou posloupností zastávek, seřazené podle odjezdu a rozdělené
// tak, aby se nepředjížděly (jinak by binární vyhledávání spoje v zastávce nebylo správně).
export const INF = 0x3fffffff;
export const DAY = 86_400;

// Stavba po spojích (bez objektů na spoj): builder.addTrip(...) a nakonec builder.finish().
// Časy spoje se ukládají jako první odjezd + „profil“ (příjezdy a odjezdy vůči prvnímu odjezdu); profily se sdílejí mezi
// spoji (stejná linka jezdí po celý den stejně dlouho), takže na spoj zbývá jen odjezd, odkaz na profil a kalendář.
const STAY_MAX_S = 300; // delší čekání najde hledání i jako běžný přestup
export function makeBuilder(inp) {
  const { nodes, days, services, keepIds = false } = inp; // inp.lines se jen předá do sítě
  if (days > 32) throw new Error('okno nejvýš 32 dní');
  const groups = new Map();
  const profMap = new Map();
  const profData = [];
  let nTripsIn = 0;
  const flagsDefault = (n) => new Array(n).fill(3);
  let anyWc = false;
  // wc = nízkopodlažní vůz: 1 ano, 2 ne, 0 zdroj neříká (GTFS wheelchair_accessible)
  function addTrip(id, svc, st, arr, dep, flags = null, seq = null, tag = 0, wc = 0) {
    const n = st.length;
    if (n < 2) return;
    const key = st.join(',') + (flags ? `|${flags.join('')}` : '') + (seq ? `#${seq.join(',')}` : '') + `~${tag}`; // vzor = vždy jedna linka
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { tag, stops: st.slice(), seq: seq ? seq.slice() : st.map((_, i) => i), flags: flags ? flags.slice() : flagsDefault(n), dep0: [], prof: [], svc: [], wc: [], ids: [] }));
    const d0 = dep[0];
    const prof = new Array(2 * n);
    for (let i = 0; i < n; i++) { prof[2 * i] = arr[i] - d0; prof[2 * i + 1] = dep[i] - d0; }
    const pk = prof.join(',');
    let po = profMap.get(pk);
    if (po === undefined) { po = profData.length; for (const v of prof) profData.push(v); profMap.set(pk, po); }
    g.dep0.push(d0); g.prof.push(po); g.svc.push(svc); g.wc.push(wc);
    if (wc) anyWc = true;
    if (keepIds) g.ids.push(id);
    nTripsIn++;
  }

  // Vlak nebo tramvaj pokračuje pod jiným označením jako další spoj (through: [{ a, b, mask }], ID spojů a dny): kdo sedí, zůstane sedět. Do sítě se přidá spojená jízda (zastávky
  // prvního i druhého), takže ji každé hledání najde jako obyčejný spoj; do výsledku ji zase rozdělí splitThrough. thru = trojice [spojená, první, druhá].
  function join(through) {
    const want = new Set(through.flatMap((t) => [t.a, t.b])), at = new Map(), out = [], lines = inp.lines ?? [], both = new Map();
    for (const g of groups.values()) g.ids.forEach((id, k) => { if (want.has(id)) at.set(id, [g, k]); });
    for (const t of through) {
      const [A, i] = at.get(t.a) ?? [], [B, j] = at.get(t.b) ?? [];
      if (!A || !B || A.stops.at(-1) !== B.stops[0]) continue; // vůz přejíždí na jiné stanoviště: možná se musí vystoupit, „zůstaň sedět“ se neslibuje
      const mask = (t.mask & services[A.svc[i]] & services[B.svc[j]]) >>> 0, na = A.stops.length;
      const time = (g, k, x, o) => g.dep0[k] + profData[g.prof[k] + 2 * x + o];
      const end = time(A, i, na - 1, 0), wait = time(B, j, 0, 1) - end;
      if (!mask || wait < 0 || wait > STAY_MAX_S) continue;
      const been = new Set(A.stops.map((s) => nodes[s] ?? s));
      if (B.stops.every((s) => been.has(nodes[s] ?? s))) continue; // tam a zpátky po stejné trati: druhým spojem se nikam dál nedostanu
      const arr = [], dep = [];
      for (let x = 0; x < na; x++) { arr.push(time(A, i, x, 0)); dep.push(x === na - 1 ? end : time(A, i, x, 1)); }
      for (let x = 0; x < B.stops.length; x++) { arr.push(Math.max(end, time(B, j, x, 0))); dep.push(time(B, j, x, 1)); }
      const flags = [...A.flags, ...B.flags];
      flags[na - 1] &= ~1; flags[na] &= ~2; // na konečné se do spojené jízdy nenastupuje ani z ní nevystupuje, na to jsou původní spoje
      let tag = A.tag;
      if (A.tag !== B.tag && lines.length) { // skrytá druhá linka skryje i spojenou jízdu
        const key = `${A.tag}|${B.tag}`;
        tag = both.get(key);
        if (tag === undefined) both.set(key, (tag = lines.push({ ...lines[A.tag], with: B.tag }) - 1));
      }
      let svc = services.lastIndexOf(mask);
      if (svc < 0) svc = services.push(mask) - 1;
      const wa = A.wc[i], wb = B.wc[j];
      addTrip({ a: t.a, b: t.b }, svc, [...A.stops, ...B.stops], arr, dep, flags, null, tag, wa === wb ? wa : wa === 2 || wb === 2 ? 2 : 0);
      out.push(t);
    }
    return out.length;
  }

  function finish(extra = {}) {
    const joined = keepIds && extra.through?.length ? join(extra.through) : 0;
    const nStops = nodes.length;
    const { transfers = [], far = [], change = null, defaultTransfer = 120, maxNodeSize = 40, maxWalk = 900, hop = 0, coords = null, stopWc = null } = { ...inp, ...extra };
    // spoje ve vzoru podle odjezdu; pruhy bez předjíždění (první vhodný pruh)
    const patterns = [];
    for (const g of groups.values()) {
      const n = g.stops.length;
      const idx = g.dep0.map((_, k) => k);
      const lastArr = (k) => g.dep0[k] + profData[g.prof[k] + 2 * (n - 1)];
      idx.sort((a, b) => g.dep0[a] - g.dep0[b] || lastArr(a) - lastArr(b));
      const lanes = [];
      for (const k of idx) {
        let placed = false;
        for (const lane of lanes) {
          const L = lane[lane.length - 1];
          let ok = true;
          for (let i = 0; i < n; i++) {
            if (g.dep0[L] + profData[g.prof[L] + 2 * i + 1] > g.dep0[k] + profData[g.prof[k] + 2 * i + 1] || g.dep0[L] + profData[g.prof[L] + 2 * i] > g.dep0[k] + profData[g.prof[k] + 2 * i]) { ok = false; break; }
          }
          if (ok) { lane.push(k); placed = true; break; }
        }
        if (!placed) lanes.push([k]);
      }
      for (const lane of lanes) patterns.push({ g, lane });
    }
    const nPat = patterns.length;
    let nPS = 0, nTr = 0;
    for (const p of patterns) { nPS += p.g.stops.length; nTr += p.lane.length; }
    const patStart = new Int32Array(nPat + 1), patStops = new Int32Array(nPS), patFlags = new Uint8Array(nPS), patSeq = new Int32Array(nPS);
    const patTripStart = new Int32Array(nPat + 1), patMax = new Int32Array(nPat), patTag = new Uint16Array(nPat);
    const tripDep0 = new Int32Array(nTr), tripProf = new Int32Array(nTr);
    const tripSvc = services.length < 65536 ? new Uint16Array(nTr) : new Uint32Array(nTr);
    const tripIds = keepIds ? new Array(nTr) : null;
    const whole = joined ? new Map() : null, thru = []; // ID -> spoj; spojené jízdy se doplní po očíslování
    const tripWc = anyWc ? new Uint8Array(Math.ceil(nTr / 4)) : null; // 2 bity na spoj
    let ps = 0, tg = 0;
    patterns.forEach(({ g, lane }, pi) => {
      const n = g.stops.length;
      patStart[pi] = ps; patTripStart[pi] = tg; patTag[pi] = g.tag;
      for (let i = 0; i < n; i++) { patStops[ps + i] = g.stops[i]; patFlags[ps + i] = g.flags[i]; patSeq[ps + i] = g.seq[i]; }
      let mx = 0;
      for (const k of lane) {
        tripDep0[tg] = g.dep0[k]; tripProf[tg] = g.prof[k]; tripSvc[tg] = g.svc[k];
        if (keepIds) {
          const id = g.ids[k];
          if (id?.a !== undefined) { tripIds[tg] = id.a; thru.push([tg, id.a, id.b]); } else { tripIds[tg] = id; whole?.set(id, tg); }
        }
        if (tripWc) tripWc[tg >> 2] |= g.wc[k] << ((tg & 3) * 2);
        const e = g.dep0[k] + Math.max(profData[g.prof[k] + 2 * (n - 1)], profData[g.prof[k] + 2 * (n - 1) + 1]);
        if (e > mx) mx = e;
        tg++;
      }
      patMax[pi] = mx;
      ps += n;
    });
    patStart[nPat] = ps; patTripStart[nPat] = tg;

    // pěší přestupy: stejná stanice + zadané, pak přechodné uzavření do maxWalk (RAPTOR bere jeden pěší krok za kolo,
    // Dijkstra by jinak řetězil kroky a výsledky by se rozcházely)
    const fp = Array.from({ length: nStops }, () => new Map());
    const byNode = new Map();
    nodes.forEach((nd, i) => { if (nd != null) { let a = byNode.get(nd); if (!a) byNode.set(nd, (a = [])); a.push(i); } });
    for (const a of byNode.values()) {
      if (a.length < 2 || a.length > maxNodeSize) continue;
      for (const x of a) for (const y of a) if (x !== y) fp[x].set(y, defaultTransfer);
    }
    for (const t of transfers) if (t.from !== t.to && t.from >= 0 && t.to >= 0) fp[t.from].set(t.to, Math.max(0, t.sec));
    for (let pass = 0, changed = true; changed && pass < 4; pass++) {
      changed = false;
      for (let x = 0; x < nStops; x++) {
        const nx = fp[x];
        if (nx.size === 0) continue;
        for (const [y, c1] of [...nx]) for (const [z, c2] of fp[y]) {
          if (z === x) continue;
          // hop = stálá přirážka každého kroku (zorientování): při řetězení se počítá jen jednou
          const c = Math.max(c1, c2, c1 + c2 - hop);
          if (c <= maxWalk && (!nx.has(z) || nx.get(z) > c)) { nx.set(z, c); changed = true; }
        }
      }
    }
    // delší přesuny (jen na přání): přímé dvojice navíc, neřetězí se; v poli jsou až za běžnými
    const near = fp.map((m) => m.size);
    for (const t of far) if (t.from !== t.to && t.from >= 0 && t.to >= 0 && !fp[t.from].has(t.to)) fp[t.from].set(t.to, Math.max(0, t.sec));
    const fpStart = new Int32Array(nStops + 1), fpNear = new Int32Array(nStops);
    for (let k = 0; k < nStops; k++) { fpStart[k + 1] = fpStart[k] + fp[k].size; fpNear[k] = fpStart[k] + near[k]; }
    const fpTo = new Int32Array(fpStart[nStops]), fpSec = new Int32Array(fpStart[nStops]);
    for (let k = 0, q = 0; k < nStops; k++) for (const [y, sec] of fp[k]) { fpTo[q] = y; fpSec[q++] = sec; }
    // stanice zastávky jako číslo (pro „jiné spoje téže etapy“)
    const nodeNo = new Map();
    const stopNode = Int32Array.from(nodes, (nd, i) => { const k = nd ?? `#${i}`; let n = nodeNo.get(k); if (n === undefined) nodeNo.set(k, (n = nodeNo.size)); return n; });
    return fromArrays({
      stopChange: change ? Uint16Array.from(change) : new Uint16Array(nStops), lines: inp.lines ?? [], stopNode, patTag, days, nStops, patStart, patStops, patFlags, patSeq, patTripStart, patMax, tripDep0, tripProf, tripSvc,
      prof: Int32Array.from(profData), svcMask: Uint32Array.from(services), fpStart, fpNear, fpTo, fpSec,
      ...(coords ? { lat: Float32Array.from(coords.lat), lon: Float32Array.from(coords.lon) } : {}),
      ...(thru.length ? { thru: Int32Array.from(thru.flatMap(([g, a, b]) => [g, whole.get(a), whole.get(b)])) } : {}),
      ...(tripWc ? { tripWc } : {}), ...(stopWc ? { stopWc: Uint8Array.from(stopWc) } : {}),
    }, tripIds);
  }
  return { addTrip, finish, get trips() { return nTripsIn; } };
}

export function buildNet(inp) {
  const b = makeBuilder({ nodes: inp.stops.map((s) => s.node), days: inp.days, services: inp.services, lines: inp.lines, keepIds: true });
  for (const t of inp.trips) b.addTrip(t.id, t.svc, t.stops, t.arr, t.dep, t.flags ?? null, t.seq ?? null, t.tag ?? 0, t.wc ?? 0);
  return b.finish(inp);
}

// z uložených polí: odvozené (zastávka → vzory) a hledání spoje
// Čas na přestup mezi různými zastávkami a a b, pěšky `walk` s. Hodnota stanice (dopravce ji udává pro vlak → vlak)
// platí mezi jejími nástupišti; kdo přijde zvenčí (tramvaj před nádražím), potřebuje nejvýš chůzi a minutu navíc.
// Vychází stejně v obou směrech, aby se hledání podle odjezdu a podle příjezdu neneshodla.
export const OUTSIDE_BUFFER = 60; // v chůzi už jedna minuta rezervy je
// nejmenší rezerva nad samotnou chůzi mezi dvěma sloupky: na metro Invalidovna vycházela 2 s (zkouška 14. 12.); 40 s zvolil uživatel
export const WALK_SPARE = 40;
export function transferNeed({ stopNode, stopChange }, a, b, walk, minChange = 0) {
  const c = Math.max(stopChange?.[a] || minChange, stopChange?.[b] || minChange);
  return Math.max(a === b ? walk : walk + WALK_SPARE, stopNode && stopNode[a] !== stopNode[b] ? Math.min(c, walk + OUTSIDE_BUFFER) : c);
}

export const SAVED = ['patStart', 'patStops', 'patFlags', 'patSeq', 'patTripStart', 'patMax', 'tripDep0', 'tripProf', 'tripSvc', 'prof', 'svcMask', 'fpStart', 'fpNear', 'fpTo', 'fpSec', 'lat', 'lon', 'patTag', 'stopNode', 'stopChange', 'tripWc', 'stopWc', 'thru'];
export function fromArrays(a, tripIds = null) {
  const { days, nStops, patStart, patStops, patFlags, patTripStart, patMax, tripDep0, tripProf, tripSvc, prof, svcMask } = a;
  const nPat = patStart.length - 1;
  const cnt = new Int32Array(nStops + 1);
  for (let p = 0; p < nPat; p++) for (let i = patStart[p], e = patStart[p + 1] - 1; i < e; i++) if (patFlags[i] & 1) cnt[patStops[i] + 1]++;
  for (let s = 0; s < nStops; s++) cnt[s + 1] += cnt[s];
  const stopPatStart = cnt.slice(), stopPatP = new Int32Array(cnt[nStops]), stopPatI = new Int32Array(cnt[nStops]);
  const fill = cnt.slice(0, nStops);
  for (let p = 0; p < nPat; p++) {
    for (let i = patStart[p], e = patStart[p + 1] - 1; i < e; i++) {
      if (!(patFlags[i] & 1)) continue;
      const s = patStops[i];
      stopPatP[fill[s]] = p; stopPatI[fill[s]++] = i - patStart[p];
    }
  }
  // pohled na den: pro každý vzor seznam spojů, které ten den jedou (vzniká líně při prvním použití dne, celá síť naráz);
  // hledání nástupu pak nepřeskakuje lineárně spoje, které nejedou
  const dayStart = new Array(days).fill(null), dayList = new Array(days).fill(null);
  function dayView(di) {
    const st = new Int32Array(nPat + 1);
    let total = 0;
    const bit = 1 << di;
    for (let g = 0; g < tripDep0.length; g++) if (svcMask[tripSvc[g]] & bit) total++;
    const list = new Int32Array(total);
    let k = 0;
    for (let p = 0; p < nPat; p++) {
      st[p] = k;
      for (let g = patTripStart[p], e = patTripStart[p + 1]; g < e; g++) if (svcMask[tripSvc[g]] & bit) list[k++] = g - patTripStart[p];
    }
    st[nPat] = k;
    dayStart[di] = st; dayList[di] = list;
  }
  // nejdřívější spoj ve vzoru z pozice i s odjezdem >= tau (den okna d); zkouší spoje dne d−1 (po půlnoci), d a d+1
  const R = { local: -1, shift: 0, dep: INF, idx: -1 }; // idx = pořadí spoje v seznamu dne (pro sooner)
  function board(p, i, tau, d) {
    R.local = -1; R.dep = INF;
    const g0 = patTripStart[p], o = 2 * i + 1;
    for (let j = -1; j <= 1; j++) {
      const di = d + j;
      if (di < 0 || di >= days) continue;
      if (j === -1 && patMax[p] < DAY) continue;
      if (j === 1 && R.dep < DAY) continue;
      if (dayStart[di] === null) dayView(di);
      const list = dayList[di], s0 = dayStart[di][p];
      const t0 = tau - DAY * j;
      let lo = s0, hi = dayStart[di][p + 1];
      const e = hi;
      while (lo < hi) { const m = (lo + hi) >>> 1; const g = g0 + list[m]; if (tripDep0[g] + prof[tripProf[g] + o] < t0) lo = m + 1; else hi = m; }
      if (lo < e) {
        const g = g0 + list[lo];
        const dep = tripDep0[g] + prof[tripProf[g] + o] + DAY * j;
        if (dep < R.dep) { R.dep = dep; R.local = list[lo]; R.shift = j; R.idx = lo; }
      }
    }
    return R;
  }
  // Může od času tau odsud jet něco dřív než spoj, ve kterém už sedím (idx, dnešní, odjezd dep)? false = určitě ne: předchozí spoj
  // vzoru už odjel. Ušetří většinu půlení v board (hledání se na každé zlepšené zastávce ptalo znovu).
  function sooner(p, i, tau, d, idx, shift, dep) {
    if (shift !== 0 || dep >= DAY || patMax[p] >= DAY) return true; // noční spoje: ptát se pořádně
    if (idx <= dayStart[d][p]) return false;
    const g = patTripStart[p] + dayList[d][idx - 1];
    return tripDep0[g] + prof[tripProf[g] + 2 * i + 1] >= tau;
  }
  // spoje jedoucí ten den: [začátky po vzorech, čísla spojů ve vzoru] (pro výčet odjezdů v okně bez procházení všech)
  const day = (di) => { if (dayStart[di] === null) dayView(di); return [dayStart[di], dayList[di]]; };
  // ve které dny okna vzor vůbec jede (bity): vzory, které ten den nejedou, hledání přeskočí
  let patDays = null;
  const running = () => {
    if (patDays) return patDays;
    patDays = new Uint32Array(nPat);
    for (let p = 0; p < nPat; p++) for (let g = patTripStart[p], e = patTripStart[p + 1]; g < e; g++) patDays[p] |= svcMask[tripSvc[g]];
    return patDays;
  };
  let bytes = 0;
  for (const k of SAVED) if (a[k]) bytes += a[k].byteLength;
  return { ...a, nPat, nTrips: tripDep0.length, tripIds, stopPatStart, stopPatP, stopPatI, board, sooner, day, running, bytes,
    // čas příjezdu (o=0) nebo odjezdu (o=1) spoje `local` ve vzoru p na pozici i, bez posunu dne
    time: (p, local, i, o) => tripDep0[patTripStart[p] + local] + prof[tripProf[patTripStart[p] + local] + 2 * i + o] };
}

// jedna jízda ze záznamu o předchůdci (pro oba algoritmy stejně)
export function rideLeg(net, p, local, shift, i0, i1) {
  const ps = net.patStart[p];
  const g = net.patTripStart[p] + local;
  const tripIndex = net.origin ? net.origin(g) : g;
  return {
    type: 'ride', trip: net.tripIds ? net.tripIds[tripIndex] : tripIndex, tripIndex, pattern: p, fromPos: i0, toPos: i1,
    from: net.patStops[ps + i0], to: net.patStops[ps + i1],
    dep: net.time(p, local, i0, 1) + DAY * shift, arr: net.time(p, local, i1, 0) + DAY * shift,
    ...(net.thru && throughOf(net).whole.has(tripIndex) ? { at: g } : {}), // spojená jízda: spoj v živé síti, ať splitThrough zná skutečné časy
  };
}

// spojené jízdy sítě: whole = spojená -> { a, b }, next = první -> spoje, jimiž její vůz pokračuje, parts = první i druhá -> spojené
const THROUGH = new WeakMap();
const NONE = { whole: new Map(), next: new Map(), parts: new Map() };
export function throughOf(net) {
  if (!net.thru?.length) return NONE;
  let t = THROUGH.get(net.thru);
  if (!t) {
    THROUGH.set(net.thru, (t = { whole: new Map(), next: new Map(), parts: new Map() }));
    const add = (m, k, v) => (m.get(k) ?? m.set(k, []).get(k)).push(v);
    for (let i = 0; i < net.thru.length; i += 3) {
      const [g, a, b] = net.thru.subarray(i, i + 3);
      t.whole.set(g, { a, b }); add(t.next, a, b); add(t.parts, a, g); add(t.parts, b, g);
    }
  }
  return t;
}
// ID spoje -> číslo; spojená jízda nese ID první, proto se vynechá
export function tripIndexOf(net) {
  const { whole } = throughOf(net), out = new Map();
  net.tripIds.forEach((id, g) => { if (!whole.has(g)) out.set(id, g); });
  return out;
}
const patternAt = (net, g) => { let p = 0, hi = net.patStart.length - 2; while (p < hi) { const m = (p + hi + 1) >>> 1; if (net.patTripStart[m] <= g) p = m; else hi = m - 1; } return p; };
// jízda z hledání -> skutečné spoje: jeden, nebo dva za sebou (na druhém se zůstává sedět)
export function splitThrough(net, leg) {
  const t = leg.type === 'ride' ? throughOf(net).whole.get(leg.tripIndex) : null;
  if (!t) return [leg];
  const pa = patternAt(net, t.a), pb = patternAt(net, t.b), na = net.patStart[pa + 1] - net.patStart[pa], { at, ...ride } = leg;
  const as = (g, pattern) => ({ ...ride, trip: net.tripIds ? net.tripIds[g] : g, tripIndex: g, pattern });
  if (leg.toPos < na) return [as(t.a, pa)];
  if (leg.fromPos >= na) return [{ ...as(t.b, pb), fromPos: leg.fromPos - na, toPos: leg.toPos - na }];
  const ps = net.patStart[leg.pattern], local = at - net.patTripStart[leg.pattern], when = (i, o) => leg.dep + net.time(leg.pattern, local, i, o) - net.time(leg.pattern, local, leg.fromPos, 1);
  return [{ ...as(t.a, pa), toPos: na - 1, to: net.patStops[ps + na - 1], arr: when(na - 1, 0) }, { ...as(t.b, pb), fromPos: 0, toPos: leg.toPos - na, from: net.patStops[ps + na], dep: when(na, 1) }];
}

// uložení do jednoho bloku (hlavička JSON + pole za sebou); gzip dělá volající
// Úsporný zápis celých čísel (formát 2 balíku pro telefon): zigzag varint, 'z' = hodnota, 'd' = rozdíl od předchozí; stlačí se líp než čtyřbajtová čísla
function varintEncode(arr, delta) {
  const out = new Uint8Array(arr.length * 5 + 8);
  let p = 0, prev = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = delta ? (arr[i] - prev) | 0 : arr[i] | 0;
    prev = arr[i] | 0;
    let z = ((v << 1) ^ (v >> 31)) >>> 0;
    while (z > 127) { out[p++] = (z & 127) | 128; z >>>= 7; }
    out[p++] = z;
  }
  return out.slice(0, p);
}
function varintDecode(bytes, C, n, delta) {
  const out = new C(n);
  let p = 0, acc = 0;
  for (let i = 0; i < n; i++) {
    let z = 0, shift = 0, b;
    do { b = bytes[p++]; z |= (b & 127) << shift; shift += 7; } while (b & 128);
    const v = (z >>> 1) ^ -(z & 1);
    acc = delta ? (acc + v) | 0 : v;
    out[i] = acc;
  }
  return out;
}
export function serialize(net, keys = SAVED, enc = null) {
  const coded = new Map(keys.filter((k) => net[k] && enc?.[k]).map((k) => [k, varintEncode(net[k], enc[k] === 'd')]));
  const meta = { days: net.days, nStops: net.nStops, ...(keys.includes('patStart') ? { lines: net.lines } : {}), ...(net.fpDelta ? { fpDelta: true } : {}), ...(net.fpSym && keys.includes('fpTo') ? { fpSym: true } : {}), arrays: keys.filter((k) => net[k]).map((k) => (coded.has(k) ? [k, net[k].constructor.name, net[k].length, enc[k], coded.get(k).length] : [k, net[k].constructor.name, net[k].length])) };
  const head = Buffer.from(JSON.stringify(meta));
  const parts = [Buffer.alloc(4), head];
  parts[0].writeUInt32LE(head.length);
  let len = 4 + head.length;
  for (const k of keys.filter((x) => net[x])) { const pad = (4 - (len % 4)) % 4; if (pad) { parts.push(Buffer.alloc(pad)); len += pad; } const b = coded.has(k) ? Buffer.from(coded.get(k)) : Buffer.from(net[k].buffer, net[k].byteOffset, net[k].byteLength); parts.push(b); len += b.length; }
  return Buffer.concat(parts);
}
// jedna nebo víc zapsaných částí (balík pro telefon je má zvlášť) -> síť
// inPlace = pole ukazují rovnou do buf (server: soubor sítě se nekopíruje, buf pak nikdo jiný nesmí měnit)
export const deserialize = (buf, tripIds = null, inPlace = false) => assemble([buf], tripIds, inPlace);
export function assemble(bufs, tripIds = null, inPlace = false) {
  const a = {};
  let delta = false;
  for (const buf of bufs) delta = readPart(buf, a, inPlace) || delta;
  if (delta) undelta(a);
  if (a.fpSym) unsym(a);
  return fromArrays(a, tripIds);
}
// Velké pole mimo dohled úklidu paměti, jen pro to, co žije po celý běh (zahozená by se hromadila). V8 kvůli každému většímu přírůstku obyčejných polí prochází celou paměť i se statisíci textů
// (ID spojů, zastávky); při startu serveru to dělalo až třetinu času prvního hledání. V telefonu tenhle druh paměti není, tam je pole obyčejné.
export const bigArray = (C, n) => (typeof SharedArrayBuffer === 'function' && n > 1000 ? new C(new SharedArrayBuffer(n * C.BYTES_PER_ELEMENT)) : new C(n));

function readPart(buf, a, inPlace) {
  // buf = Uint8Array (v Node i Buffer): tahle část musí běžet i v telefonu
  const hl = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0, true);
  const meta = JSON.parse(new TextDecoder().decode(Uint8Array.from(buf.subarray(4, 4 + hl))));
  const T = { Int32Array, Uint8Array, Uint16Array, Uint32Array, Float32Array };
  let off = 4 + hl;
  Object.assign(a, { days: meta.days, nStops: meta.nStops }, meta.lines ? { lines: meta.lines } : {});
  for (const [k, type, n, code, size] of meta.arrays) {
    off += (4 - (off % 4)) % 4;
    const C = T[type];
    if (code) { a[k] = varintDecode(buf.subarray(off, off + size), C, n, code === 'd'); off += size; continue; }
    a[k] = inPlace && (buf.byteOffset + off) % 4 === 0 ? new C(buf.buffer, buf.byteOffset + off, n) : new C(buf.buffer.slice(buf.byteOffset + off, buf.byteOffset + off + n * C.BYTES_PER_ELEMENT));
    off += n * C.BYTES_PER_ELEMENT;
  }
  if (meta.fpSym) a.fpSym = true;
  return Boolean(meta.fpDelta);
}

// Pěší přestupy zapsané úsporně (balík pro telefon): sousedé seřazení a cíl jako rozdíl od předchozího – malá čísla
// se stlačí mnohem lépe. Běžné a delší přesuny se řadí zvlášť, dělení (fpNear) zůstává.
export function slimFootpaths(net) {
  const { nStops, fpStart, fpNear, fpTo, fpSec } = net;
  const to = new Int32Array(fpTo.length), sec = new Int32Array(fpSec.length);
  for (let s = 0; s < nStops; s++) {
    let prev = s;
    for (const [a, b] of [[fpStart[s], fpNear?.[s] ?? fpStart[s + 1]], [fpNear?.[s] ?? fpStart[s + 1], fpStart[s + 1]]]) {
      const k = b - a, order = new Float64Array(k);
      for (let i = 0; i < k; i++) order[i] = fpTo[a + i] * k + i; // cíl a pořadí v jednom čísle: řadí se bez porovnávací funkce
      order.sort();
      for (let q = a; q < b; q++) { const e = a + order[q - a] % k; to[q] = fpTo[e] - prev; prev = fpTo[e]; sec[q] = fpSec[e]; }
    }
  }
  return { ...net, fpTo: to, fpSec: sec, fpDelta: true };
}
function undelta({ nStops, fpStart, fpTo }) {
  for (let s = 0; s < nStops; s++) for (let e = fpStart[s], prev = s; e < fpStart[s + 1]; e++) { prev += fpTo[e]; fpTo[e] = prev; }
}

// Přesuny pěšky jsou skoro vždy souměrné (a→b i b→a stejně dlouho: 99,6 %), proto se zapíše jen směr z nižšího čísla zastávky na vyšší
// a druhý směr se v telefonu dopočítá; dvojice, kde to neplatí (nebo ze zastávky sama na sebe), jdou celé do polí fpx* (zdroj, cíl, vteřiny, 1 = delší přesun).
// Výsledek po rozbalení je shodný s tím, co vyrobí slimFootpaths (řádky seřazené podle cíle, zvlášť běžné a delší). Půlka dat.
export function symFootpaths(net) {
  const n = net.nStops, { fpStart, fpTo, fpSec } = net;
  const near = (s) => net.fpNear?.[s] ?? fpStart[s + 1];
  // Přesuny DO každé zastávky (zdroj a číslo přesunu); opačný směr se pak najde v poli podle zastávky. Dřív Map o milionech položek: 4,5 s po každém startu serveru.
  const inStart = new Int32Array(n + 1), m0 = fpTo.length;
  for (let e = 0; e < m0; e++) inStart[fpTo[e] + 1]++;
  for (let s = 0; s < n; s++) inStart[s + 1] += inStart[s];
  const inFrom = new Int32Array(m0), inEdge = new Int32Array(m0), fill = inStart.slice(0, n);
  for (let s = 0; s < n; s++) for (let e = fpStart[s]; e < fpStart[s + 1]; e++) { const q = fill[fpTo[e]]++; inFrom[q] = s; inEdge[q] = e; }
  const back = [new Int32Array(n).fill(-1), new Int32Array(n).fill(-1)]; // [běžné, delší]: zdroj -> vteřiny do s
  const rows = Array.from({ length: n }, () => [[], []]), ex = [];
  for (let s = 0; s < n; s++) {
    for (let q = inStart[s]; q < inStart[s + 1]; q++) back[inEdge[q] >= near(inFrom[q]) ? 1 : 0][inFrom[q]] = fpSec[inEdge[q]];
    for (let e = fpStart[s]; e < fpStart[s + 1]; e++) {
      const g = e >= near(s) ? 1 : 0, t = fpTo[e];
      if (fpSec[e] >= 4096 || t === s || back[g][t] !== fpSec[e]) ex.push([s, t, fpSec[e], g]);
      else if (t > s) rows[s][g].push(e);
    }
    for (let q = inStart[s]; q < inStart[s + 1]; q++) back[0][inFrom[q]] = back[1][inFrom[q]] = -1;
  }
  const m = rows.reduce((c, r) => c + r[0].length + r[1].length, 0);
  const start = new Int32Array(n + 1), nearEnd = new Int32Array(n), to = new Int32Array(m), sec = new Int32Array(m);
  for (let s = 0, q = 0; s < n; s++) {
    for (const e of rows[s][0]) { to[q] = fpTo[e]; sec[q++] = fpSec[e]; }
    nearEnd[s] = q;
    for (const e of rows[s][1]) { to[q] = fpTo[e]; sec[q++] = fpSec[e]; }
    start[s + 1] = q;
  }
  return slimFootpaths({ ...net, fpStart: start, fpNear: nearEnd, fpTo: to, fpSec: sec, fpSym: true,
    fpxS: Int32Array.from(ex, (x) => x[0]), fpxT: Int32Array.from(ex, (x) => x[1]), fpxSec: Int32Array.from(ex, (x) => x[2]), fpxG: Uint8Array.from(ex, (x) => x[3]) });
}
// opak symFootpaths (po undelta): doplní druhý směr a vrátí běžné pole přesunů
function unsym(a) {
  const n = a.nStops, { fpStart, fpNear, fpTo, fpSec } = a;
  const cnt = [new Int32Array(n + 1), new Int32Array(n + 1)];
  for (let s = 0; s < n; s++) for (let e = fpStart[s]; e < fpStart[s + 1]; e++) { const g = e >= fpNear[s] ? 1 : 0; cnt[g][s]++; cnt[g][fpTo[e]]++; }
  for (let i = 0; i < (a.fpxS?.length ?? 0); i++) cnt[a.fpxG[i]][a.fpxS[i]]++;
  const start = new Int32Array(n + 1), nearEnd = new Int32Array(n);
  for (let s = 0; s < n; s++) { nearEnd[s] = start[s] + cnt[0][s]; start[s + 1] = nearEnd[s] + cnt[1][s]; }
  const keys = new Float64Array(start[n]), pos = [Int32Array.from(start.subarray(0, n)), Int32Array.from(nearEnd)];
  const put = (g, s, t, c) => { keys[pos[g][s]++] = t * 4096 + c; };
  for (let s = 0; s < n; s++) for (let e = fpStart[s]; e < fpStart[s + 1]; e++) { const g = e >= fpNear[s] ? 1 : 0; put(g, s, fpTo[e], fpSec[e]); put(g, fpTo[e], s, fpSec[e]); }
  for (let i = 0; i < (a.fpxS?.length ?? 0); i++) put(a.fpxG[i], a.fpxS[i], a.fpxT[i], a.fpxSec[i]);
  const to = new Int32Array(keys.length), sec = new Int32Array(keys.length);
  for (let s = 0; s < n; s++) {
    for (const [x, y] of [[start[s], nearEnd[s]], [nearEnd[s], start[s + 1]]]) keys.subarray(x, y).sort();
    for (let q = start[s]; q < start[s + 1]; q++) { to[q] = Math.floor(keys[q] / 4096); sec[q] = keys[q] % 4096; }
  }
  Object.assign(a, { fpStart: start, fpNear: nearEnd, fpTo: to, fpSec: sec });
  delete a.fpSym; delete a.fpxS; delete a.fpxT; delete a.fpxSec; delete a.fpxG;
}

// síť jen s přesuny v rámci uzlu (nástupiště téže stanice): volba „pěšky jen v uzlu“; ostatní pole zůstávají sdílená
export function nodeWalks(net) {
  const n = net.nStops, { stopNode, fpStart, fpTo, fpSec } = net;
  const start = new Int32Array(n + 1), to = [], sec = [];
  for (let s = 0; s < n; s++) {
    for (let e = fpStart[s]; e < fpStart[s + 1]; e++) if (stopNode ? stopNode[s] === stopNode[fpTo[e]] : false) { to.push(fpTo[e]); sec.push(fpSec[e]); }
    start[s + 1] = to.length;
  }
  return { ...net, fpStart: start, fpNear: start.slice(1), fpTo: Int32Array.from(to), fpSec: Int32Array.from(sec) };
}

// Bezbariérovost (volba v hledání, ve výchozím stavu vypnutá). tripWc = 2 bity na spoj, stopWc = bajt na zastávku;
// 1 ano, 2 ne, 0 zdroj neříká.
export const tripAccess = (net, g) => (net.tripWc ? (net.tripWc[g >> 2] >> ((g & 3) * 2)) & 3 : 0);
export const stopAccess = (net, s) => net.stopWc?.[s] ?? 0;
// Síť bez spojů, které bezbariérové nejsou, a bez nástupu a výstupu v nepřístupných stanicích vlaku a metra (schody). Zastávka
// na ulici s „ne“ (vysoký nebo chybějící nástupní ostrůvek) zůstává: v Praze je jich 5302 z 6452 se známým údajem a hledání by
// skoro nic nenašlo; výsledek na ni upozorní (query.js). Spoj se nemaže, jen dostane kalendář, který nikdy nejede – vzory
// i čísla spojů zůstávají, takže běžné hledání se nijak nemění a živá zpoždění pasují na obě sítě.
export function stepFree(net) {
  const never = net.svcMask.length, svcMask = new Uint32Array(never + 1);
  svcMask.set(net.svcMask);
  const tripSvc = never < 65536 ? Uint16Array.from(net.tripSvc) : Uint32Array.from(net.tripSvc);
  for (let g = 0; g < tripSvc.length; g++) if (tripAccess(net, g) === 2) tripSvc[g] = never;
  const patFlags = net.patFlags.slice(), rail = net.lines.map((l) => l.kind === 'train' || l.kind === 'metro');
  for (let p = 0; p < net.patStart.length - 1; p++) {
    if (!rail[net.patTag[p]]) continue;
    for (let i = net.patStart[p]; i < net.patStart[p + 1]; i++) if (stopAccess(net, net.patStops[i]) === 2) patFlags[i] = 0;
  }
  const a = { days: net.days, nStops: net.nStops, lines: net.lines, svcMask, tripSvc, patFlags };
  for (const k of SAVED) if (!(k in a)) a[k] = net[k];
  return fromArrays(a, net.tripIds);
}

// síť bez delších přesunů (menší balík pro telefon, když je uživatel nechce)
export function withoutFar(net) {
  if (!net.fpNear) return net;
  const n = net.nStops;
  let total = 0;
  for (let s = 0; s < n; s++) total += net.fpNear[s] - net.fpStart[s];
  const fpStart = new Int32Array(n + 1), fpTo = new Int32Array(total), fpSec = new Int32Array(total);
  for (let s = 0, q = 0; s < n; s++) {
    for (let e = net.fpStart[s]; e < net.fpNear[s]; e++, q++) { fpTo[q] = net.fpTo[e]; fpSec[q] = net.fpSec[e]; }
    fpStart[s + 1] = q;
  }
  return { ...net, fpStart, fpNear: fpStart.slice(1), fpTo, fpSec };
}

// Časově zrcadlená síť: spoje jedou pozpátku v čase t' = 2 dny − t a dny jdou od konce. „Nejpozdější odjezd, abych byl
// v cíli do T“ je v ní obyčejné „nejdřívější příjezd“, takže oba algoritmy se pro hledání podle příjezdu nemění.
// tripIds zrcadlené sítě = index spoje v původní síti.
export function mirrorNet(net) {
  const { days, nStops, patStart, patStops, patFlags, patTripStart, tripSvc, svcMask, fpStart, fpNear, fpTo, fpSec } = net;
  const services = Array.from(svcMask, (m) => { let r = 0; for (let d = 0; d < days; d++) if (m & (1 << d)) r |= 1 << (days - 1 - d); return r >>> 0; });
  // Přímo z hotových polí, vzor po vzoru (dřív stavba po spojích: 5 s na síť při každém startu serveru i při prvním hledání v telefonu).
  // Spoje ve vzoru se nepředjíždějí, takže obrácené pořadí je zase seřazené; profil se obrátí jednou pro všechny spoje, které ho sdílejí.
  const nPat = patStart.length - 1, nTr = tripSvc.length, { tripDep0, tripProf, prof } = net;
  const m = { patStart, patTripStart, patTag: net.patTag, patStops: new Int32Array(patStops.length), patFlags: new Uint8Array(patStops.length), patSeq: new Int32Array(patStops.length), patMax: new Int32Array(nPat),
    tripDep0: new Int32Array(nTr), tripProf: new Int32Array(nTr), tripSvc: new tripSvc.constructor(nTr), prof: new Int32Array(prof.length), svcMask: Uint32Array.from(services), tripIds: new Int32Array(nTr) };
  const turned = new Uint8Array(prof.length);
  for (let p = 0; p < nPat; p++) {
    const ps = patStart[p], n = patStart[p + 1] - ps, first = patTripStart[p], last = patTripStart[p + 1] - 1;
    for (let i = 0; i < n; i++) { const o = ps + n - 1 - i, f = patFlags[o]; m.patStops[ps + i] = patStops[o]; m.patFlags[ps + i] = ((f & 1) << 1) | ((f & 2) >> 1); m.patSeq[ps + i] = i; }
    let max = 0;
    for (let g = last, q = first; g >= first; g--, q++) {
      const po = tripProf[g], end = prof[po + 2 * (n - 1)]; // příjezd do poslední = odjezd z první zrcadlené
      if (!turned[po]) { turned[po] = 1; for (let i = 0; i < n; i++) { const o = po + 2 * (n - 1 - i); m.prof[po + 2 * i] = end - prof[o + 1]; m.prof[po + 2 * i + 1] = end - prof[o]; } }
      m.tripIds[q] = g; m.tripProf[q] = po; m.tripSvc[q] = tripSvc[g];
      const d0 = m.tripDep0[q] = 2 * DAY - tripDep0[g] - end;
      max = Math.max(max, d0 + Math.max(m.prof[po + 2 * (n - 1)], m.prof[po + 2 * (n - 1) + 1]));
    }
    m.patMax[p] = max;
  }
  // pěší přestupy opačným směrem (už jsou přechodně uzavřené)
  const start = new Int32Array(nStops + 1);
  for (let e = 0; e < fpTo.length; e++) start[fpTo[e] + 1]++;
  for (let x = 0; x < nStops; x++) start[x + 1] += start[x];
  const to = new Int32Array(fpTo.length), sec = new Int32Array(fpTo.length), fill = start.slice(0, nStops);
  // nejdřív všechny běžné, pak delší – ať i obrácená síť má delší na konci
  const near = new Int32Array(nStops);
  for (const long of [false, true]) {
    for (let x = 0; x < nStops; x++) {
      for (let e = long ? fpNear[x] : fpStart[x], end = long ? fpStart[x + 1] : fpNear[x]; e < end; e++) { const q = fill[fpTo[e]]++; to[q] = x; sec[q] = fpSec[e]; }
    }
    if (!long) near.set(fill);
  }
  const a = { days, nStops, fpStart: start, fpNear: near, fpTo: to, fpSec: sec, lines: net.lines, stopNode: net.stopNode, stopChange: net.stopChange };
  for (const k of SAVED) if (!(k in a) && k !== 'thru') a[k] = k === 'lat' || k === 'lon' ? net[k] : m[k]; // z obrácené sítě se bere jen čas, na spojené jízdy se neptá
  return fromArrays(a, m.tripIds);
}
