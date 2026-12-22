// Dolní mez doby jízdy do cíle: nejkratší čas z každé stanice, kdyby všechny spoje jely hned a tak rychle, jak vůbec
// někdy jedou (bez čekání a přestupů). Hledání pak nesleduje místa, odkud už ani tak nejde dojet dřív než dosud
// nejlepším spojem – bez toho zaplaví celou republiku i při cestě po městě. Mez je nikdy větší než skutečnost,
// takže výsledky se nemění.
import { INF } from './net.js';

const GRAPHS = new WeakMap(); // podle pole přesunů: společné pro síť i její kopie se zpožděními

// hrana = jízda mezi dvěma zastaveními po sobě (nejkratší ze všech spojů) nebo pěší přesun; uzel = stanice
function edgesOf(net, nodeOf, from, to) {
  const out = [];
  const { patStart, patStops, patTripStart, tripProf, prof } = net;
  for (let p = from; p < to; p++) {
    const ps = patStart[p], len = patStart[p + 1] - ps, g0 = patTripStart[p], g1 = patTripStart[p + 1];
    for (let i = 0; i + 1 < len; i++) {
      let min = INF;
      for (let g = g0; g < g1; g++) {
        const o = tripProf[g] + 2 * i, t = prof[o + 2] - prof[o + 1]; // příjezd do další − odjezd odsud
        if (t < min) min = t;
      }
      const u = nodeOf[patStops[ps + i]], v = nodeOf[patStops[ps + i + 1]];
      if (u !== v && min < INF) out.push(u, v, Math.max(0, min));
    }
  }
  return out;
}

function graphOf(net) {
  let g = GRAPHS.get(net.fpTo);
  if (g) return g;
  const nStops = net.nStops;
  const nodeOf = new Int32Array(nStops), ids = new Map();
  for (let s = 0; s < nStops; s++) {
    const key = net.stopNode ? net.stopNode[s] : s;
    let n = ids.get(key);
    if (n === undefined) ids.set(key, (n = ids.size));
    nodeOf[s] = n;
  }
  const nNodes = ids.size;
  // nejkratší hrana mezi dvojicí stanic (opačným směrem: hledá se od cíle)
  const best = new Map();
  const add = (u, v, w) => { const k = v * nNodes + u, old = best.get(k); if (old === undefined || w < old) best.set(k, w); };
  const rides = edgesOf(net, nodeOf, 0, net.nPat);
  for (let i = 0; i < rides.length; i += 3) add(rides[i], rides[i + 1], rides[i + 2]);
  for (let s = 0; s < nStops; s++) for (let e = net.fpStart[s]; e < net.fpStart[s + 1]; e++) {
    const u = nodeOf[s], v = nodeOf[net.fpTo[e]];
    if (u !== v) add(u, v, net.fpSec[e]);
  }
  const start = new Int32Array(nNodes + 1);
  for (const k of best.keys()) start[Math.floor(k / nNodes) + 1]++;
  for (let n = 0; n < nNodes; n++) start[n + 1] += start[n];
  const prev = new Int32Array(best.size), sec = new Int32Array(best.size), fill = start.slice(0, nNodes);
  for (const [k, w] of best) { const v = Math.floor(k / nNodes), e = fill[v]++; prev[e] = k - v * nNodes; sec[e] = w; }
  // zastávky každé stanice za sebou (dolní mez se zapisuje rovnou k zastávkám)
  const own = new Int32Array(nNodes + 1), stopsOf = new Int32Array(nStops);
  for (let s = 0; s < nStops; s++) own[nodeOf[s] + 1]++;
  for (let n = 0; n < nNodes; n++) own[n + 1] += own[n];
  for (let s = 0, at = own.slice(0, nNodes); s < nStops; s++) stopsOf[at[nodeOf[s]]++] = s;
  g = { nodeOf, nNodes, start, prev, sec, own, stopsOf, nPat: net.nPat };
  GRAPHS.set(net.fpTo, g);
  return g;
}

// jedny meze na síť: RAPTOR i Trip-Based se ptají na tytéž cíle a dřív si je počítal každý sám
const BOUNDS = new WeakMap();
export function makeBounds(net) {
  let b = BOUNDS.get(net);
  if (!b) BOUNDS.set(net, (b = boundsOf(net)));
  return b;
}
function boundsOf(net) {
  const g = graphOf(net);
  const { nodeOf, nNodes, start, prev, sec, own, stopsOf } = g;
  // zpožděné spoje (vzory navíc oproti základní síti) mohou zpoždění dohánět: jejich hrany se přidají
  const extra = new Map();
  if (net.nPat > g.nPat) {
    const list = edgesOf(net, nodeOf, g.nPat, net.nPat);
    for (let i = 0; i < list.length; i += 3) (extra.get(list[i + 1]) ?? extra.set(list[i + 1], []).get(list[i + 1])).push(list[i], list[i + 2]);
  }
  const cache = new Map();
  // Dijkstra od cílů proti směru jízdy; egress = chůze z cílové zastávky (s).
  // far = dál než tolik s od cíle přesnou mez nikdo nepotřebuje (hledání má dojet do určité doby): výpočet tam skončí a vzdálenější
  // místa dostanou „aspoň tolik“, což je pořád platná dolní mez. Bude-li později potřeba dál, pokračuje se, kde se skončilo.
  return function bound(dsts, egress, far = INF) {
    const key = egress ? `${dsts.join()}|${[...egress]}` : dsts.join();
    let entry = cache.get(key);
    if (!entry) {
      if (cache.size > 24) cache.delete(cache.keys().next().value);
      cache.set(key, (entry = search(dsts, egress)));
    }
    entry.extend(far);
    return entry.out;
  };
  function search(dsts, egress) {
    const dist = new Int32Array(nNodes).fill(INF), done = new Uint8Array(nNodes);
    const out = new Int32Array(net.nStops);
    let reached = -1; // všechno do téhle vzdálenosti už je přesně
    const heapD = [], heapN = [];
    const push = (d, n) => {
      let i = heapD.length;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heapD[p] <= d) break;
        heapD[i] = heapD[p]; heapN[i] = heapN[p]; i = p;
      }
      heapD[i] = d; heapN[i] = n;
    };
    const relax = (n, d) => { if (d < dist[n]) { dist[n] = d; push(d, n); } };
    for (const x of dsts) relax(nodeOf[x], egress?.get(x) ?? 0);
    const extend = (far) => {
    if (far <= reached) return;
    while (heapD.length && heapD[0] <= far) {
      const d = heapD[0], n = heapN[0], lastD = heapD.pop(), lastN = heapN.pop(), size = heapD.length;
      if (size) {
        let i = 0;
        for (;;) {
          let c = 2 * i + 1;
          if (c >= size) break;
          if (c + 1 < size && heapD[c + 1] < heapD[c]) c++;
          if (heapD[c] >= lastD) break;
          heapD[i] = heapD[c]; heapN[i] = heapN[c]; i = c;
        }
        heapD[i] = lastD; heapN[i] = lastN;
      }
      if (d > dist[n] || done[n]) continue;
      done[n] = 1;
      for (let i = own[n]; i < own[n + 1]; i++) out[stopsOf[i]] = d;
      for (let e = start[n]; e < start[n + 1]; e++) relax(prev[e], d + sec[e]);
      const more = extra.get(n);
      if (more) for (let i = 0; i < more.length; i += 2) relax(more[i], d + more[i + 1]);
    }
    reached = heapD.length ? heapD[0] - 1 : INF; // nejbližší nehotové místo: dřív už nic není
    const rest = heapD.length ? heapD[0] : INF;
    for (let s = 0; s < net.nStops; s++) if (!done[nodeOf[s]]) out[s] = rest;
    };
    return { out, extend };
  }
}
