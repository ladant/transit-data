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
    const ps = patStart[p], len = patStart[p + 1] - ps, best = new Int32Array(len).fill(INF);
    for (let g = patTripStart[p], g1 = patTripStart[p + 1], last = -1; g < g1; g++) {
      const o = tripProf[g];
      if (o === last) continue; // spoje jedoucí za sebou mívají stejné doby jízdy
      last = o;
      for (let i = 0; i + 1 < len; i++) { const t = prof[o + 2 * i + 2] - prof[o + 2 * i + 1]; if (t < best[i]) best[i] = t; } // příjezd do další − odjezd odsud
    }
    for (let i = 0; i + 1 < len; i++) {
      const u = nodeOf[patStops[ps + i]], v = nodeOf[patStops[ps + i + 1]];
      if (u !== v && best[i] < INF) out.push(u, v, Math.max(0, best[i]));
    }
  }
  return out;
}

// Seznam sousedů proti směru jízdy (hledá se od cíle): pro stanici v všechna u, odkud se do ní jede, s nejkratším časem. Hrany se rozdělí
// podle cíle a v každé hromádce se nechá nejkratší; dřív to dělala Map o milionech položek (přes vteřinu na síť po každém startu serveru).
function shortest(nNodes, each) {
  const at = new Int32Array(nNodes + 1);
  each((u, v) => { at[v + 1]++; });
  for (let n = 0; n < nNodes; n++) at[n + 1] += at[n];
  const total = at[nNodes], from = new Int32Array(total), time = new Int32Array(total), fill = at.slice(0, nNodes);
  each((u, v, w) => { const q = fill[v]++; from[q] = u; time[q] = w; });
  const start = new Int32Array(nNodes + 1), slot = new Int32Array(nNodes).fill(-1); // slot = kde už stanice u v téhle hromádce je
  let n = 0;
  for (let v = 0; v < nNodes; v++) {
    const first = n;
    for (let q = at[v]; q < at[v + 1]; q++) { // zapisuje se do stejných polí: n nikdy nepředběhne q
      const u = from[q], w = time[q], k = slot[u];
      if (k >= first) { if (w < time[k]) time[k] = w; } else { slot[u] = n; from[n] = u; time[n++] = w; }
    }
    start[v + 1] = n;
  }
  return { start, prev: from.slice(0, n), sec: time.slice(0, n) };
}

// Zrcadlená síť (hledání pozpátku) má tytéž jízdy a přesuny opačným směrem, takže i graf je jen obrácený: nestaví se znovu ze spojů
export function mirrorBounds(net, mirrored) {
  if (GRAPHS.has(mirrored.fpTo)) return;
  const g = graphOf(net);
  GRAPHS.set(mirrored.fpTo, { ...g, ...shortest(g.nNodes, (edge) => { for (let v = 0; v < g.nNodes; v++) for (let e = g.start[v]; e < g.start[v + 1]; e++) edge(v, g.prev[e], g.sec[e]); }) });
}

// Graf do souboru vedle sítě (scripts/build-search.mjs) a zpátky: server ho po startu jen načte. Nesedí-li k síti, spočítá se jako bez souboru.
const FIELDS = ['nodeOf', 'start', 'prev', 'sec', 'own', 'stopsOf'];
export function saveBounds(net) {
  const g = graphOf(net), parts = [Int32Array.of(net.nStops, net.nPat, net.nTrips, g.nNodes, g.prev.length), ...FIELDS.map((k) => g[k])];
  const out = new Int32Array(parts.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of parts) { out.set(a, at); at += a.length; }
  return new Uint8Array(out.buffer);
}
export function loadBounds(net, bytes) {
  if (bytes.byteLength % 4 || bytes.byteLength < 20) return false;
  const all = new Int32Array(bytes.byteOffset % 4 ? bytes.slice().buffer : bytes.buffer, bytes.byteOffset % 4 ? 0 : bytes.byteOffset, bytes.byteLength / 4);
  const [nStops, nPat, nTrips, nNodes, n] = all, sizes = [nStops, nNodes + 1, n, n, nNodes + 1, nStops];
  if (nStops !== net.nStops || nPat !== net.nPat || nTrips !== net.nTrips || all.length !== 5 + sizes.reduce((a, b) => a + b, 0)) return false;
  const g = { nNodes, nPat };
  let at = 5;
  FIELDS.forEach((k, i) => { g[k] = all.subarray(at, (at += sizes[i])); });
  GRAPHS.set(net.fpTo, g);
  return true;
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
  const rides = edgesOf(net, nodeOf, 0, net.nPat);
  const { fpStart, fpTo, fpSec } = net;
  const { start, prev, sec } = shortest(nNodes, (edge) => {
    for (let i = 0; i < rides.length; i += 3) edge(rides[i], rides[i + 1], rides[i + 2]);
    for (let s = 0; s < nStops; s++) for (let e = fpStart[s], u = nodeOf[s]; e < fpStart[s + 1]; e++) { const v = nodeOf[fpTo[e]]; if (u !== v) edge(u, v, fpSec[e]); }
  });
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
