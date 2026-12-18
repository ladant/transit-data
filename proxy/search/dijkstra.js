// Časově závislý Dijkstra nad stejnou sítí (zastávky = uzly, hrany = „nejbližší spoj ve vzoru + jízda dál“, pěší přesuny).
// Bez omezení počtu přestupů (to umí jen RAPTOR). Ve Spojence byl rychlejší než RAPTOR na české síti.
// Štítek uzlu = od kdy smím v zastávce nastoupit (viz raptor.js: minimální čas přestupu), příjezd do cíle se vede zvlášť.
import { INF, rideLeg, transferNeed } from './net.js';

const RIDE = 1, WALK = 2, START = 3, START_WALK = 4;

// vmax = nejvyšší možná rychlost v m/s pro odhad vzdálenosti k cíli (A*); 0 = bez odhadu. 70 m/s (250 km/h) stačí na vlaky v Evropě.
export function makeDijkstra(net, vmax = 70) {
  const { nStops, patStart, patStops, patFlags, time, stopPatStart, stopPatP, stopPatI, fpStart, fpNear, fpTo, fpSec, patTag, stopChange, board } = net;
  const dist = new Int32Array(nStops).fill(INF); // připravenost k nástupu
  const rideAt = new Int32Array(nStops).fill(INF); // nejlepší příjezd jízdou
  const done = new Uint8Array(nStops);
  const yK = new Uint8Array(nStops), yX = new Int32Array(nStops); // předchůdce připravenosti
  const rP = new Int32Array(nStops), rL = new Int32Array(nStops), rS = new Int32Array(nStops), rB = new Int32Array(nStops), rE = new Int32Array(nStops);
  const touched = [];
  const flag = new Uint8Array(nStops);
  // pro vzor: z které pozice a na kterém spoji (klíč) už se jelo; nástup dál po téže nebo pozdější lince je zbytečný
  const seen = new Int32Array(net.nPat), seenI = new Int32Array(net.nPat), seenK = new Float64Array(net.nPat);
  let stamp = 0;
  let astarOn = false;
  const goal = net.lat && vmax > 0;
  let gx = 0, gy = 0;
  const KX = 111_320 * Math.cos(55 * Math.PI / 180), KY = 111_320;
  const h = (s) => goal ? Math.hypot((net.lat[s] - gy) * KY, (net.lon[s] - gx) * KX) / vmax : 0;
  // binární halda (čas, zastávka) s líným mazáním
  let hk = new Int32Array(1 << 16), hv = new Int32Array(1 << 16), hn = 0;
  function push(k, v) {
    if (hn === hk.length) { const nk = new Int32Array(hn * 2), nv = new Int32Array(hn * 2); nk.set(hk); nv.set(hv); hk = nk; hv = nv; }
    let i = hn++;
    while (i > 0) { const p = (i - 1) >> 1; if (hk[p] <= k) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p; }
    hk[i] = k; hv[i] = v;
  }
  function pop() {
    const k = hk[--hn], v = hv[hn];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= hn) break;
      if (c + 1 < hn && hk[c + 1] < hk[c]) c++;
      if (hk[c] >= k) break;
      hk[i] = hk[c]; hv[i] = hv[c]; i = c;
    }
    hk[i] = k; hv[i] = v;
  }
  const touch = (s) => { if (!flag[s]) { flag[s] = 1; touched.push(s); } };
  const relax = (s, t, kind, from) => {
    if (t >= dist[s]) return;
    touch(s);
    dist[s] = t; yK[s] = kind; yX[s] = from;
    push(t + (astarOn ? h(s) | 0 : 0), s);
  };

  return function query(srcs, dsts, d, t0, withLegs = true, opt = {}) {
    const { minChange = 0, extra = 0, skip = null, long = false } = opt;
    const fpEnd = long || !fpNear ? fpStart.subarray(1) : fpNear;
    const need = (s) => Math.max(0, (stopChange?.[s] || minChange) + extra);
    for (const s of touched) { dist[s] = INF; rideAt[s] = INF; done[s] = 0; flag[s] = 0; }
    touched.length = 0;
    hn = 0;
    stamp++;
    if (goal) { gy = net.lat[dsts[0]]; gx = net.lon[dsts[0]]; }
    astarOn = goal && dsts.length === 1;
    const dstSet = new Set(dsts);
    let arrival = INF, endKind = 0, endStop = -1, endFrom = -1;
    const reach = (s, t, kind, from) => { if (t < arrival && dstSet.has(s)) { arrival = t; endKind = kind; endStop = s; endFrom = from; } };
    for (const s of srcs) { reach(s, t0, START, s); relax(s, t0, START, s); }
    for (const s of srcs) for (let e = fpStart[s]; e < fpEnd[s]; e++) { reach(fpTo[e], t0 + fpSec[e], START_WALK, s); relax(fpTo[e], t0 + fpSec[e], START_WALK, s); }
    while (hn > 0) {
      if (hk[0] >= arrival) break; // nic dalšího už nemůže dorazit dřív
      const s = hv[0];
      pop();
      const t = dist[s];
      if (done[s]) continue;
      done[s] = 1;
      // jízdou: ve všech vzorech nejbližší spoj a odtud všechny další zastávky
      for (let e = stopPatStart[s]; e < stopPatStart[s + 1]; e++) {
        const p = stopPatP[e], i = stopPatI[e];
        if (skip && skip[patTag[p]]) continue;
        const r = board(p, i, t, d);
        if (r.local < 0) continue;
        const local = r.local, shift = r.shift;
        const key = shift * 1e7 + local;
        if (seen[p] === stamp && seenI[p] <= i && seenK[p] <= key) continue;
        seen[p] = stamp; seenI[p] = i; seenK[p] = key;
        const ps = patStart[p], len = patStart[p + 1] - ps;
        for (let j = i + 1; j < len; j++) {
          if (!(patFlags[ps + j] & 2)) continue;
          const y = patStops[ps + j];
          const a = time(p, local, j, 0) + 86_400 * shift;
          if (a >= rideAt[y] || a >= arrival) continue;
          touch(y);
          rideAt[y] = a; rP[y] = p; rL[y] = local; rS[y] = shift; rB[y] = i; rE[y] = j;
          reach(y, a, RIDE, y);
          relax(y, a + need(y), RIDE, y);
          for (let q = fpStart[y]; q < fpEnd[y]; q++) {
            const z = fpTo[q], w = fpSec[q];
            reach(z, a + w, WALK, y);
            relax(z, a + Math.max(0, transferNeed(net, y, z, w, minChange) + extra), WALK, y);
          }
        }
      }
    }
    const out = { arrival, rides: -1, byRounds: null };
    if (withLegs && arrival < INF) {
      const legs = [];
      let s = endStop, kind = endKind, from = endFrom;
      for (;;) {
        if (kind === START) break;
        if (kind === START_WALK) { legs.push({ type: 'walk', from, to: s }); break; }
        if (kind === WALK) legs.push({ type: 'walk', from, to: s });
        s = from;
        legs.push(rideLeg(net, rP[s], rL[s], rS[s], rB[s], rE[s]));
        s = patStops[patStart[rP[s]] + rB[s]];
        kind = yK[s]; from = yX[s];
      }
      out.legs = legs.reverse();
      out.rides = legs.filter((l) => l.type === 'ride').length;
    }
    return out;
  };
}
