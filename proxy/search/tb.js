// Trip-Based vyhledávání (Witt 2015): pro každý spoj se předem spočítá, kam se z něj vyplatí přestoupit; hledání okna pak
// jen skáče po spojích (v pokusu 8–14× rychlejší než RAPTOR, docs/NAVRH-RYCHLOST.md). Přestupy se počítají pro jeden den
// (s nočními spoji včerejška a ranními zítřka) z jízdního řádu a přestupu 3 min; zpoždění a jiná rezerva se řeší až
// při hledání: u dotčených spojů se cílový spoj vybere znovu podle skutečných časů. Jiná rezerva na přestup než 3 min
// se tu neřeší (redukce přestupů by pak nebyla přesná): hledá RAPTOR.
// Přibližnost: přestup, který redukce vyřadila jako zbytečný podle řádu, se při zpoždění nevrátí.
import { INF, DAY, transferNeed, rideLeg } from './net.js';

export const TB_MIN_CHANGE = 180;
const NEXT_DAY = 14 * 3600; // ze zítřka jen spoje, které vyjíždějí do 14:00 (dál už noční cesta nesahá)
const MAX_K = 8;

// „pohled dne“: spoje včerejška (po půlnoci), dneška a zítřka za sebou po vzorech
function makeView(net, d) {
  const { patStart, patFlags, patTripStart } = net, nPat = net.nPat;
  const vStart = new Int32Array(nPat + 1), local = [], shift = [];
  const days = [-1, 0, 1].filter((j) => d + j >= 0 && d + j < net.days).map((j) => [j, net.day(d + j)]);
  for (let p = 0; p < nPat; p++) {
    vStart[p] = local.length;
    const len = patStart[p + 1] - patStart[p];
    for (const [j, [start, list]] of days) {
      for (let x = start[p]; x < start[p + 1]; x++) {
        const l = list[x];
        if (j === -1 && net.time(p, l, len - 1, 0) < DAY) continue;
        if (j === 1 && net.time(p, l, 0, 1) >= NEXT_DAY) continue;
        local.push(l); shift.push(j);
      }
    }
  }
  const nT = local.length;
  vStart[nPat] = nT;
  const patOf = new Int32Array(nT), off = new Int32Array(nT + 1);
  for (let p = 0; p < nPat; p++) for (let t = vStart[p]; t < vStart[p + 1]; t++) { patOf[t] = p; off[t + 1] = patStart[p + 1] - patStart[p]; }
  for (let t = 0; t < nT; t++) off[t + 1] += off[t];
  const nEv = off[nT], arr = new Int32Array(nEv), dep = new Int32Array(nEv), flags = new Uint8Array(nEv);
  for (let t = 0; t < nT; t++) {
    const p = patOf[t], l = local[t], s = DAY * shift[t];
    for (let i = 0, n = off[t + 1] - off[t]; i < n; i++) {
      arr[off[t] + i] = net.time(p, l, i, 0) + s; dep[off[t] + i] = net.time(p, l, i, 1) + s; flags[off[t] + i] = patFlags[patStart[p] + i];
    }
  }
  // vzory, kde se spoje předbíhají (nebo se to stane až zpožděním): nejde v nich hledat půlením
  const dirty = new Uint8Array(nPat);
  for (let p = 0; p < nPat; p++) {
    for (let t = vStart[p] + 1; t < vStart[p + 1] && !dirty[p]; t++) for (let i = off[t + 1] - off[t] - 1; i >= 0; i--) if (dep[off[t] + i] < dep[off[t - 1] + i]) { dirty[p] = 1; break; }
  }
  return { d, nT, nEv, vStart, patOf, off, arr, dep, flags, dirty, local: Int32Array.from(local), shift: Int8Array.from(shift) };
}

// první spoj vzoru p, do kterého se na pozici j dá nastoupit od času tau (-1 = žádný)
// Kde se spoje předbíhají, půlí se v seznamu seřazeném podle odjezdu z téhle pozice (vznikne při prvním dotazu, nová zpoždění ho zahodí).
function makeFirst({ vStart, off, dep, flags, dirty }) {
  const order = new Map();
  // guess = spoj, který to nejspíš bude (podle řádu): když sedí, nepůlí se
  const first = (p, j, tau, guess = -1) => {
    if (guess >= 0 && !dirty[p] && dep[off[guess] + j] >= tau && (flags[off[guess] + j] & 1) && (guess === vStart[p] || dep[off[guess - 1] + j] < tau)) return guess;
    let lo = vStart[p], hi = vStart[p + 1];
    if (dirty[p]) {
      const key = p * 1024 + j; // vzor má nejvýš stovky zastavení
      let list = order.get(key);
      if (!list) {
        const all = [];
        for (let t = lo; t < hi; t++) if (flags[off[t] + j] & 1) all.push(t);
        list = Int32Array.from(all.sort((a, b) => dep[off[a] + j] - dep[off[b] + j] || a - b));
        order.set(key, list);
      }
      lo = 0; hi = list.length;
      while (lo < hi) { const m = (lo + hi) >>> 1; if (dep[off[list[m]] + j] < tau) lo = m + 1; else hi = m; }
      return lo < list.length ? list[lo] : -1;
    }
    const end = hi;
    while (lo < hi) { const m = (lo + hi) >>> 1; if (dep[off[m] + j] < tau) lo = m + 1; else hi = m; }
    while (lo < end && !(flags[off[lo] + j] & 1)) lo++;
    return lo < end ? lo : -1;
  };
  first.reset = () => order.clear();
  return first;
}

// Předpočet přestupů (desítky sekund až minuty, spouští se zvlášť: tb-build.js). Od konce spoje; přestup zůstane, jen
// když někde zlepší příjezd nebo připravenost proti přestupům z pozdějších zastávek téhož spoje.
export function buildTransfers(net, d) {
  const view = makeView(net, d), first = makeFirst(view);
  const { nT, nEv, vStart, patOf, off, arr, dep, flags } = view;
  const { nStops, patStart, patStops, stopPatStart, stopPatP, stopPatI, fpStart, fpTo, fpSec, fpNear, stopChange } = net;
  const fpEnd = (s) => (fpNear ? fpNear[s] : fpStart[s + 1]);
  const need = new Int32Array(fpTo.length);
  for (let s = 0; s < nStops; s++) for (let e = fpStart[s]; e < fpEnd(s); e++) need[e] = Math.max(0, transferNeed(net, s, fpTo[e], fpSec[e], TB_MIN_CHANGE));
  const change = (s) => stopChange?.[s] || TB_MIN_CHANGE;

  let cap = 1 << 22, toTrip = new Int32Array(cap), toPos = new Uint16Array(cap), toNeed = new Uint16Array(cap), n = 0;
  const trStart = new Int32Array(nEv), trEnd = new Int32Array(nEv);
  const ARR = new Int32Array(nStops), RDY = new Int32Array(nStops), sa = new Int32Array(nStops).fill(-1), sr = new Int32Array(nStops).fill(-1);
  let cur = 0;
  const la = (q, x) => { if (sa[q] !== cur || x < ARR[q]) { sa[q] = cur; ARR[q] = x; return true; } return false; };
  const lr = (q, x) => { if (sr[q] !== cur || x < RDY[q]) { sr[q] = cur; RDY[q] = x; return true; } return false; };
  const relax = (q, x) => {
    let good = la(q, x);
    if (lr(q, x + change(q))) good = true;
    for (let e = fpStart[q], lim = fpEnd(q); e < lim; e++) { const y = fpTo[e]; if (la(y, x + fpSec[e])) good = true; if (lr(y, x + need[e])) good = true; }
    return good;
  };
  const nPat = net.nPat, bestTrip = new Int32Array(nPat), bestPos = new Int32Array(nPat), stamp = new Int32Array(nPat).fill(-1);
  for (let t = 0; t < nT; t++) {
    const p = patOf[t], ps = patStart[p], len = off[t + 1] - off[t];
    cur = t;
    for (let i = len - 1; i >= 1; i--) {
      const ev = off[t] + i;
      trStart[ev] = n;
      if (flags[ev] & 2) {
        const s = patStops[ps + i], a = arr[ev];
        relax(s, a);
        const visit = (q, tau) => {
          const wait = tau - a; // kolik času na přestup (u zpožděných spojů se z něj cílový spoj vybere znovu)
          for (let e = stopPatStart[q]; e < stopPatStart[q + 1]; e++) {
            const p2 = stopPatP[e], j = stopPatI[e];
            if (vStart[p2] === vStart[p2 + 1]) continue;
            if (stamp[p2] === t && bestPos[p2] <= j && dep[off[bestTrip[p2]] + j] < tau) continue;
            const u = first(p2, j, tau);
            if (u < 0 || (p2 === p && u >= t && j >= i)) continue;
            if (stamp[p2] === t && u >= bestTrip[p2] && j >= bestPos[p2]) continue;
            if (stamp[p2] !== t || (u <= bestTrip[p2] && j <= bestPos[p2])) { stamp[p2] = t; bestTrip[p2] = u; bestPos[p2] = j; }
            let good = false;
            const ps2 = patStart[p2];
            for (let k = j + 1, m = off[u + 1] - off[u]; k < m; k++) if ((flags[off[u] + k] & 2) && relax(patStops[ps2 + k], arr[off[u] + k])) good = true;
            if (!good) continue;
            if (n === cap) { cap *= 2; const a1 = new Int32Array(cap), a2 = new Uint16Array(cap), a3 = new Uint16Array(cap); a1.set(toTrip); a2.set(toPos); a3.set(toNeed); toTrip = a1; toPos = a2; toNeed = a3; }
            toTrip[n] = u; toPos[n] = j; toNeed[n] = Math.min(65535, wait); n++;
          }
        };
        visit(s, a + change(s));
        for (let e = fpStart[s]; e < fpEnd(s); e++) visit(fpTo[e], a + need[e]);
      }
      trEnd[ev] = n;
    }
  }
  return { d, nT, nEv, trStart, trEnd, toTrip: toTrip.slice(0, n), toPos: toPos.slice(0, n), toNeed: toNeed.slice(0, n) };
}

const HEAD = 5; // verze, den, spoje, zastavení, přestupy
const VERSION = 2;
export function serializeTransfers(t) {
  const head = Int32Array.of(VERSION, t.d, t.nT, t.nEv, t.toTrip.length);
  const pad = (b) => (b.length % 4 ? Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]) : b);
  return [head, t.trStart, t.trEnd, t.toTrip, t.toPos, t.toNeed].map((a) => pad(Buffer.from(a.buffer, a.byteOffset, a.byteLength)));
}
export function deserializeTransfers(buf) {
  const b = buf.byteOffset % 4 ? Uint8Array.prototype.slice.call(buf) : buf;
  const [version, d, nT, nEv, n] = new Int32Array(b.buffer, b.byteOffset, HEAD);
  if (version !== VERSION) return null;
  let at = b.byteOffset + HEAD * 4;
  const take = (Type, len) => { const a = new Type(b.buffer, at, len); at += Math.ceil(a.byteLength / 4) * 4; return a; };
  return { d, nT, nEv, trStart: take(Int32Array, nEv), trEnd: take(Int32Array, nEv), toTrip: take(Int32Array, n), toPos: take(Uint16Array, n), toNeed: take(Uint16Array, n) };
}

// Hledání nad jedním dnem. null = přestupy nepatří k téhle síti.
export function makeTripBased(net, transfers) {
  const d = transfers.d, view = makeView(net, d);
  if (view.nT !== transfers.nT || view.nEv !== transfers.nEv) return null;
  const { nT, vStart, patOf, off, arr, dep, flags, dirty, local, shift } = view;
  const { trStart, trEnd, toTrip, toPos, toNeed } = transfers;
  const { nStops, patStart, patStops, patTag, patTripStart, stopPatStart, stopPatP, stopPatI, fpStart, fpTo, fpSec, fpNear, stopChange } = net;
  const fpEnd = (s) => (fpNear ? fpNear[s] : fpStart[s + 1]);
  const first = makeFirst(view);

  // ---------- zpoždění ----------
  const plain = { arr: arr.slice(), dep: dep.slice(), flags: flags.slice(), dirty: dirty.slice() };
  const late = new Uint8Array(nT), lateP = new Uint8Array(net.nPat); // spoj / vzor má zpoždění nebo zrušení
  let touched = [], viewOf = null;
  function setLive(changes) {
    first.reset();
    for (const t of touched) {
      const a = off[t], b = off[t + 1];
      arr.set(plain.arr.subarray(a, b), a); dep.set(plain.dep.subarray(a, b), a); flags.set(plain.flags.subarray(a, b), a);
      late[t] = 0; lateP[patOf[t]] = 0; dirty[patOf[t]] = plain.dirty[patOf[t]];
    }
    touched = [];
    if (!changes?.length) return;
    if (!viewOf) { // (spoj, posun dne) -> spoj pohledu
      viewOf = new Map();
      for (let t = 0; t < nT; t++) viewOf.set((patTripStart[patOf[t]] + local[t]) * 3 + shift[t] + 1, t);
    }
    for (const c of changes) {
      const j = c.di - d;
      if (j < -1 || j > 1) continue;
      const t = viewOf.get(c.g * 3 + j + 1);
      if (t === undefined) continue;
      const a = off[t], n = off[t + 1] - a;
      for (let i = 0; i < n; i++) {
        if (c.canceled) flags[a + i] = 0;
        else { arr[a + i] = c.arr[i] + DAY * j; dep[a + i] = c.dep[i] + DAY * j; if (c.flags) flags[a + i] = c.flags[i]; }
      }
      touched.push(t);
      late[t] = 1; lateP[patOf[t]] = 1;
    }
    // předbíhání: zpožděný spoj se musí vejít mezi sousední (jinak se ve vzoru nehledá půlením ani nešíří dosažení)
    const swapped = (t, u) => {
      for (let i = 0, n = off[t + 1] - off[t]; i < n; i++) if (dep[off[t] + i] > dep[off[u] + i] && flags[off[t] + i] & flags[off[u] + i] & 1) return true;
      return false;
    };
    for (const t of touched) {
      const p = patOf[t];
      if (dirty[p]) continue;
      if ((t > vStart[p] && swapped(t - 1, t)) || (t + 1 < vStart[p + 1] && swapped(t, t + 1))) dirty[p] = 1;
    }
  }

  // ---------- hledání ----------
  const RK = Array.from({ length: MAX_K + 1 }, () => new Uint16Array(nT)); // RK[k][spoj] = od které pozice už ho s ≤ k jízdami znám
  const full = new Uint16Array(nT);
  for (let t = 0; t < nT; t++) full[t] = off[t + 1] - off[t];
  let cap = 1 << 16;
  let qT = new Int32Array(cap), qA = new Int32Array(cap), qB = new Int32Array(cap), qPar = new Int32Array(cap), qAl = new Int32Array(cap), qn = 0;
  const tgt = new Int32Array(nStops).fill(INF), tgtTo = new Int32Array(nStops);

  function push(t, i, k, limit, parent, alight) {
    if (i >= RK[k][t]) return;
    const end = Math.min(RK[k][t], off[t + 1] - off[t] - 1);
    if (qn === cap) {
      cap *= 2;
      const grow = (a) => { const b = new Int32Array(cap); b.set(a); return b; };
      qT = grow(qT); qA = grow(qA); qB = grow(qB); qPar = grow(qPar); qAl = grow(qAl);
    }
    qT[qn] = t; qA[qn] = i; qB[qn] = end; qPar[qn] = parent; qAl[qn] = alight; qn++;
    const p = patOf[t], last = dirty[p] ? t + 1 : vStart[p + 1]; // bez předbíhání platí dosažení i pro všechny pozdější spoje
    for (let m = k; m <= limit; m++) { const R = RK[m]; for (let u = t; u < last && R[u] > i; u++) R[u] = i; }
  }
  // nalezená cesta: od posledního úseku zpátky po rodičích
  function legsOf(x, i, dst) {
    const legs = [];
    const stopAt = (seg, pos) => patStops[patStart[patOf[qT[seg]]] + pos];
    if (stopAt(x, i) !== dst) legs.push({ type: 'walk', from: stopAt(x, i), to: dst });
    for (let seg = x, alight = i; ;) {
      const t = qT[seg], p = patOf[t], board = qA[seg];
      const leg = rideLeg(net, p, local[t], shift[t], board, alight);
      leg.dep = dep[off[t] + board]; leg.arr = arr[off[t] + alight]; // skutečné časy (i se zpožděním)
      legs.push(leg);
      const from = stopAt(seg, board), par = qPar[seg];
      if (par < 0) { const src = -par - 1; if (src !== from) legs.push({ type: 'walk', from: src, to: from }); break; }
      alight = qAl[seg];
      const prev = stopAt(par, alight);
      if (prev !== from) legs.push({ type: 'walk', from: prev, to: from });
      seg = par;
    }
    return legs.reverse();
  }

  // Všechny výhodné cesty s odjezdem v okně <t0, t1> (s od půlnoci dne d), tvar výsledku jako profile() v raptor.js.
  // lb = dolní mez do cíle (bound.js) nad stejnou sítí se zpožděními.
  function profile(srcs, dsts, t0, t1, { maxRides = MAX_K, skip = null, access = null, until = INF - 1, lb }) {
    const limit = Math.min(maxRides, MAX_K);
    const marked = [];
    for (const x of dsts) { tgt[x] = 0; tgtTo[x] = x; marked.push(x); }
    for (const x of dsts) for (let e = fpStart[x]; e < fpEnd(x); e++) { const s = fpTo[e]; if (fpSec[e] < tgt[s]) { tgt[s] = fpSec[e]; tgtTo[s] = x; marked.push(s); } }
    for (let k = 0; k <= MAX_K; k++) RK[k].set(full);
    // odkud se dá vyrazit: zastávky stanice a zastávky pěšky od nich
    const starts = new Map(srcs.map((s) => [s, { w: access?.get(s) ?? 0, from: s }]));
    for (const s of srcs) for (let e = fpStart[s]; e < fpEnd(s); e++) {
      const y = fpTo[e], w = (access?.get(s) ?? 0) + fpSec[e];
      if (!starts.has(y) || starts.get(y).w > w) starts.set(y, { w, from: s });
    }
    const targets = new Set(dsts);
    let walk = INF;
    for (const [y, st] of starts) if (targets.has(y) && st.w < walk) walk = st.w;

    const groups = new Map(); // po minutách; `after` = odjezdy po okně (nejbližší hodina) – meze, které okno musí překonat
    const AFTER = 'after';
    for (const [y, st] of starts) for (let e = stopPatStart[y]; e < stopPatStart[y + 1]; e++) {
      const p = stopPatP[e], j = stopPatI[e];
      if (skip && skip[patTag[p]]) continue;
      // bez předbíhání jsou odjezdy seřazené: začne se půlením a skončí s oknem (velké nádraží má tisíce spojů denně)
      const end = vStart[p + 1], sorted = !dirty[p];
      let t = vStart[p];
      if (sorted) for (let hi = end; t < hi;) { const m = (t + hi) >>> 1; if (dep[off[m] + j] - st.w < t0) t = m + 1; else hi = m; }
      for (; t < end; t++) {
        const tau = dep[off[t] + j] - st.w;
        if (sorted && tau > t1 + 3600) break;
        if (tau < t0 || tau > t1 + 3600 || !(flags[off[t] + j] & 1)) continue;
        const key = tau > t1 ? AFTER : Math.floor(tau / 60);
        (groups.get(key) ?? groups.set(key, []).get(key)).push(t, j, tau, st.from);
      }
    }
    // v minutě nejdřív pozdější odjezd (kratší chůze): do téhož spoje se pak nenastupuje hůř dřív než lépe
    for (const [key, g] of groups) {
      const rows = [];
      for (let n = 0; n < g.length; n += 4) rows.push(g.slice(n, n + 4));
      rows.sort((x, y) => y[2] - x[2]);
      groups.set(key, rows.flat());
    }
    const best = new Int32Array(MAX_K + 1).fill(Math.min(INF, until + 1)), out = [];
    let afterBest = INF;
    const keys = [...groups.keys()].filter((k) => k !== AFTER).sort((a, b) => b - a);
    if (keys.length && groups.has(AFTER)) keys.unshift(AFTER);
    const hit = new Array(MAX_K + 1);

    for (const key of keys) {
      const g = groups.get(key), isAfter = key === AFTER;
      let tau = 0;
      for (let n = 0; n < g.length; n += 4) if (g[n + 2] > tau) tau = g[n + 2];
      qn = 0;
      for (let n = 0; n < g.length; n += 4) push(g[n], g[n + 1], 1, limit, -g[n + 3] - 1, 0);
      const cut = isAfter ? INF : tau + walk;
      let head = 0;
      hit.fill(null);
      for (let k = 1; k <= limit && head < qn; k++) {
        for (const tail = qn; head < tail; head++) {
          const x = head, t = qT[x], ps = patStart[patOf[t]], o = off[t];
          for (let i = qA[x] + 1, end = qB[x]; i <= end; i++) {
            const a = arr[o + i];
            const ub = best[k] < cut ? best[k] : cut;
            if (a >= ub) { if (dirty[patOf[t]]) continue; break; }
            if (!(flags[o + i] & 2)) continue;
            const s = patStops[ps + i];
            const w = tgt[s];
            if (w < INF && a + w < ub) {
              hit[k] = { x, i, dst: tgtTo[s] };
              for (let m = k; m <= MAX_K && a + w < best[m]; m++) best[m] = a + w;
            }
            if (k === limit || a + lb[s] >= (best[k] < cut ? best[k] : cut)) continue;
            for (let r = trStart[o + i], e = trEnd[o + i]; r < e; r++) {
              let u = toTrip[r];
              const j = toPos[r], p2 = patOf[u];
              if (skip && skip[patTag[p2]]) continue;
              if (late[t] || lateP[p2]) {
                u = first(p2, j, a + toNeed[r], u);
                if (u < 0 || (p2 === patOf[t] && u >= t && j >= i)) continue;
              } else if (!(flags[off[u] + j] & 1)) continue;
              push(u, j, k + 1, limit, x, i);
            }
          }
        }
      }
      if (isAfter) { afterBest = best[limit]; continue; }
      for (let k = 1; k <= limit; k++) {
        const h = hit[k];
        if (!h) continue;
        // best[k] mohlo převzít hodnotu z méně jízd; cesta s k jízdami platí, jen když ji opravdu zlepšila
        const at = arr[off[qT[h.x]] + h.i] + (tgt[patStops[patStart[patOf[qT[h.x]]] + h.i]]);
        if (at !== best[k]) continue;
        out.push({ arrive: at, rides: k, slow: at >= afterBest, legs: legsOf(h.x, h.i, h.dst) });
      }
    }
    for (const s of marked) tgt[s] = INF;
    return out;
  }

  // Jen nejdřívější příjezd (s od půlnoci dne d, INF = nic): z každé zastávky první spoj každého vzoru. Milisekundy; plánovač
  // tím RAPTORu předem řekne, co musí překonat, a ten pak neprochází půl republiky. first = přestup před prvním nástupem.
  function earliest(srcs, dsts, t0, { maxRides = MAX_K, skip = null, access = null, first: before = 0, until = INF - 1, lb }) {
    const limit = Math.min(maxRides, MAX_K), marked = [];
    for (const x of dsts) { tgt[x] = 0; marked.push(x); }
    for (const x of dsts) for (let e = fpStart[x]; e < fpEnd(x); e++) { const s = fpTo[e]; if (fpSec[e] < tgt[s]) { tgt[s] = fpSec[e]; marked.push(s); } }
    for (let k = 1; k <= limit; k++) RK[k].set(full);
    const starts = new Map(srcs.map((s) => [s, (access?.get(s) ?? 0) + before]));
    let best = until + 1;
    for (const s of srcs) {
      const w0 = access?.get(s) ?? 0;
      if (tgt[s] < INF && t0 + w0 + tgt[s] < best) best = t0 + w0 + tgt[s];
      for (let e = fpStart[s]; e < fpEnd(s); e++) { const y = fpTo[e], w = w0 + Math.max(fpSec[e], before); if (!(starts.get(y) <= w)) starts.set(y, w); }
    }
    qn = 0;
    for (const [y, w] of starts) for (let e = stopPatStart[y]; e < stopPatStart[y + 1]; e++) {
      const p = stopPatP[e], j = stopPatI[e];
      if (skip && skip[patTag[p]]) continue;
      const t = first(p, j, t0 + w);
      if (t >= 0) push(t, j, 1, limit, -1, 0);
    }
    for (let k = 1, head = 0; k <= limit && head < qn; k++) for (const tail = qn; head < tail; head++) {
      const t = qT[head], ps = patStart[patOf[t]], o = off[t];
      for (let i = qA[head] + 1, end = qB[head]; i <= end; i++) {
        const a = arr[o + i];
        if (a >= best) { if (dirty[patOf[t]]) continue; break; }
        if (!(flags[o + i] & 2)) continue;
        const s = patStops[ps + i];
        if (a + tgt[s] < best) best = a + tgt[s];
        if (k === limit || a + lb[s] >= best) continue;
        for (let r = trStart[o + i], e = trEnd[o + i]; r < e; r++) {
          let u = toTrip[r];
          const j = toPos[r], p2 = patOf[u];
          if (skip && skip[patTag[p2]]) continue;
          if (late[t] || lateP[p2]) {
            u = first(p2, j, a + toNeed[r], u);
            if (u < 0 || (p2 === patOf[t] && u >= t && j >= i)) continue;
          } else if (!(flags[off[u] + j] & 1)) continue;
          push(u, j, k + 1, limit, head, i);
        }
      }
    }
    for (const s of marked) tgt[s] = INF;
    return best > until ? INF : best;
  }

  return { d, setLive, profile, earliest };
}
