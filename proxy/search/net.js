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
export function makeBuilder(inp) {
  const { nodes, days, services, keepIds = false } = inp; // inp.lines se jen předá do sítě
  if (days > 32) throw new Error('okno nejvýš 32 dní');
  const groups = new Map();
  const profMap = new Map();
  const profData = [];
  let nTripsIn = 0;
  const flagsDefault = (n) => new Array(n).fill(3);
  function addTrip(id, svc, st, arr, dep, flags = null, seq = null, tag = 0) {
    const n = st.length;
    if (n < 2) return;
    const key = st.join(',') + (flags ? `|${flags.join('')}` : '') + (seq ? `#${seq.join(',')}` : '') + `~${tag}`; // vzor = vždy jedna linka
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { tag, stops: st.slice(), seq: seq ? seq.slice() : st.map((_, i) => i), flags: flags ? flags.slice() : flagsDefault(n), dep0: [], prof: [], svc: [], ids: [] }));
    const d0 = dep[0];
    const prof = new Array(2 * n);
    for (let i = 0; i < n; i++) { prof[2 * i] = arr[i] - d0; prof[2 * i + 1] = dep[i] - d0; }
    const pk = prof.join(',');
    let po = profMap.get(pk);
    if (po === undefined) { po = profData.length; for (const v of prof) profData.push(v); profMap.set(pk, po); }
    g.dep0.push(d0); g.prof.push(po); g.svc.push(svc);
    if (keepIds) g.ids.push(id);
    nTripsIn++;
  }

  function finish(extra = {}) {
    const nStops = nodes.length;
    const { transfers = [], far = [], change = null, defaultTransfer = 120, maxNodeSize = 40, maxWalk = 900, hop = 0, coords = null } = { ...inp, ...extra };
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
    let ps = 0, tg = 0;
    patterns.forEach(({ g, lane }, pi) => {
      const n = g.stops.length;
      patStart[pi] = ps; patTripStart[pi] = tg; patTag[pi] = g.tag;
      for (let i = 0; i < n; i++) { patStops[ps + i] = g.stops[i]; patFlags[ps + i] = g.flags[i]; patSeq[ps + i] = g.seq[i]; }
      let mx = 0;
      for (const k of lane) {
        tripDep0[tg] = g.dep0[k]; tripProf[tg] = g.prof[k]; tripSvc[tg] = g.svc[k];
        if (keepIds) tripIds[tg] = g.ids[k];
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
    }, tripIds);
  }
  return { addTrip, finish, get trips() { return nTripsIn; } };
}

export function buildNet(inp) {
  const b = makeBuilder({ nodes: inp.stops.map((s) => s.node), days: inp.days, services: inp.services, lines: inp.lines, keepIds: true });
  for (const t of inp.trips) b.addTrip(t.id, t.svc, t.stops, t.arr, t.dep, t.flags ?? null, t.seq ?? null, t.tag ?? 0);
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

export const SAVED = ['patStart', 'patStops', 'patFlags', 'patSeq', 'patTripStart', 'patMax', 'tripDep0', 'tripProf', 'tripSvc', 'prof', 'svcMask', 'fpStart', 'fpNear', 'fpTo', 'fpSec', 'lat', 'lon', 'patTag', 'stopNode', 'stopChange'];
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
  const R = { local: -1, shift: 0, dep: INF };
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
        if (dep < R.dep) { R.dep = dep; R.local = list[lo]; R.shift = j; }
      }
    }
    return R;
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
  return { ...a, nPat, nTrips: tripDep0.length, tripIds, stopPatStart, stopPatP, stopPatI, board, day, running, bytes,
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
  };
}

// uložení do jednoho bloku (hlavička JSON + pole za sebou); gzip dělá volající
export function serialize(net, keys = SAVED) {
  const meta = { days: net.days, nStops: net.nStops, ...(keys.includes('patStart') ? { lines: net.lines } : {}), ...(net.fpDelta ? { fpDelta: true } : {}), arrays: keys.filter((k) => net[k]).map((k) => [k, net[k].constructor.name, net[k].length]) };
  const head = Buffer.from(JSON.stringify(meta));
  const parts = [Buffer.alloc(4), head];
  parts[0].writeUInt32LE(head.length);
  let len = 4 + head.length;
  for (const k of keys.filter((x) => net[x])) { const pad = (4 - (len % 4)) % 4; if (pad) { parts.push(Buffer.alloc(pad)); len += pad; } const b = Buffer.from(net[k].buffer, net[k].byteOffset, net[k].byteLength); parts.push(b); len += b.length; }
  return Buffer.concat(parts);
}
// jedna nebo víc zapsaných částí (balík pro telefon je má zvlášť) -> síť
export const deserialize = (buf, tripIds = null) => assemble([buf], tripIds);
export function assemble(bufs, tripIds = null) {
  const a = {};
  let delta = false;
  for (const buf of bufs) delta = readPart(buf, a) || delta;
  if (delta) undelta(a);
  return fromArrays(a, tripIds);
}
function readPart(buf, a) {
  // buf = Uint8Array (v Node i Buffer): tahle část musí běžet i v telefonu
  const hl = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0, true);
  const meta = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + hl)));
  const T = { Int32Array, Uint8Array, Uint16Array, Uint32Array, Float32Array };
  let off = 4 + hl;
  Object.assign(a, { days: meta.days, nStops: meta.nStops }, meta.lines ? { lines: meta.lines } : {});
  for (const [k, type, n] of meta.arrays) {
    off += (4 - (off % 4)) % 4;
    const C = T[type];
    a[k] = new C(buf.buffer.slice(buf.byteOffset + off, buf.byteOffset + off + n * C.BYTES_PER_ELEMENT));
    off += n * C.BYTES_PER_ELEMENT;
  }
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
      const order = Array.from({ length: b - a }, (_, i) => a + i).sort((x, y) => fpTo[x] - fpTo[y]);
      for (let q = a; q < b; q++) { const e = order[q - a]; to[q] = fpTo[e] - prev; prev = fpTo[e]; sec[q] = fpSec[e]; }
    }
  }
  return { ...net, fpTo: to, fpSec: sec, fpDelta: true };
}
function undelta({ nStops, fpStart, fpTo }) {
  for (let s = 0; s < nStops; s++) for (let e = fpStart[s], prev = s; e < fpStart[s + 1]; e++) { prev += fpTo[e]; fpTo[e] = prev; }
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
  const { days, nStops, patStart, patStops, patFlags, patTripStart, tripSvc, svcMask, fpStart, fpNear, fpTo, fpSec, time } = net;
  const services = Array.from(svcMask, (m) => { let r = 0; for (let d = 0; d < days; d++) if (m & (1 << d)) r |= 1 << (days - 1 - d); return r >>> 0; });
  const b = makeBuilder({ nodes: new Array(nStops).fill(null), days, services, keepIds: true });
  for (let p = 0; p < patStart.length - 1; p++) {
    const ps = patStart[p], n = patStart[p + 1] - ps;
    const stops = new Array(n), flags = new Array(n);
    for (let i = 0; i < n; i++) { const f = patFlags[ps + n - 1 - i]; stops[i] = patStops[ps + n - 1 - i]; flags[i] = ((f & 1) << 1) | ((f & 2) >> 1); }
    for (let g = patTripStart[p], e = patTripStart[p + 1]; g < e; g++) {
      const local = g - patTripStart[p];
      const arr = new Array(n), dep = new Array(n);
      for (let i = 0; i < n; i++) { arr[i] = 2 * DAY - time(p, local, n - 1 - i, 1); dep[i] = 2 * DAY - time(p, local, n - 1 - i, 0); }
      b.addTrip(g, tripSvc[g], stops, arr, dep, flags, null, net.patTag[p]);
    }
  }
  const m = b.finish({ transfers: [] });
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
  for (const k of SAVED) if (!(k in a)) a[k] = k === 'lat' || k === 'lon' ? net[k] : m[k];
  return fromArrays(a, m.tripIds);
}
