// RAPTOR (Delling a kol.): kola = počet jízd. Výstup: nejdřívější příjezd a pro každý počet jízd nejlepší příjezd (Pareto).
// Bez alokací v horké smyčce: pole po kolech se vytvoří jednou na síť a znovu se používají (reset jen dotčených).
// Na zastávce se drží zvlášť: příjezd (kdy tam jsem) a připravenost (od kdy smím nastoupit). Liší se o minimální čas
// přestupu: mezi dvěma jízdami musí být aspoň `minChange` s, pěšky aspoň max(chůze, minChange). Před první jízdou nic.
import { INF, rideLeg, transferNeed, bigArray } from './net.js';
import { makeBounds } from './bound.js';

const RIDE = 1, WALK = 2, START = 3, START_WALK = 4;
// čas na pěší přestup po hranách, sdílený všemi hledáními nad stejnými přesuny (i po nových zpožděních); v Česku 17 MB.
// Rezerva od uživatele (extra) se přičítá až při hledání, dřív měla každá vlastní tabulku a první dotaz s ní trval o 0,3 s déle.
const NEEDS = new WeakMap();

// Pracovní pole (v Česku ~50 MB): plánovač má jedna a dává je oběma směrům i síti s novými zpožděními. Hledání běží vždy jen
// jedno a cesty si z polí hned přečte, takže se nemůžou poplést; dřív se po každém přepočtu zpoždění alokovala znovu.
export function makeScratch(nStops, maxRounds = 8, lasting = false) {
  const make = lasting ? bigArray : (C, n) => new C(n);
  const K = maxRounds + 1;
  const ints = () => Array.from({ length: K }, () => make(Int32Array, nStops));
  const inf = () => Array.from({ length: K }, () => make(Int32Array, nStops).fill(INF));
  const bytes = () => Array.from({ length: K }, () => make(Uint8Array, nStops));
  return {
    nStops, K, make,
    ride: inf(), ready: inf(), at: inf(), // po kolech: příjezd jízdou, připravenost k nástupu, příjezd (i pěšky)
    bestRide: new Int32Array(nStops).fill(INF), bestReady: new Int32Array(nStops).fill(INF), bestAt: new Int32Array(nStops).fill(INF),
    rP: ints(), rL: ints(), rS: ints(), rB: ints(), rE: ints(), // předchůdce jízdy: vzor, spoj, posun dne + 1, pozice nástupu a výstupu
    yK: bytes(), yX: ints(), aK: bytes(), aX: ints(), // předchůdce připravenosti a příjezdu: jak (RIDE, WALK, START, START_WALK) a odkud
    patQ: new Int32Array(0), patList: new Int32Array(0), // podle počtu vzorů (mění se se zpožděními), zvětší se podle potřeby
    marked: new Uint8Array(nStops), rode: new Uint8Array(nStops), seen: new Uint8Array(nStops), fresh: new Uint8Array(nStops),
    queue: new Int32Array(nStops), rideQ: new Int32Array(nStops), touched: [],
    lim: null, limDirty: [], // meze profilu; vznikají při prvním profilu
  };
}

export function makeRaptor(net, maxRounds = 8, scratch = makeScratch(net.nStops, maxRounds)) {
  const { nStops, nPat, patStart, patStops, patFlags, tripDep0, tripProf, prof, time, stopPatStart, stopPatP, stopPatI, fpStart, fpNear, fpTo, fpSec, patTag, stopChange, board, sooner, patTripStart, tripSvc, svcMask } = net;
  const K = maxRounds + 1;
  const { ride, ready, at, bestRide, bestReady, bestAt, rP, rL, rS, rB, rE, yK, yX, aK, aX, marked, rode, seen, fresh, queue, rideQ, touched } = scratch;
  if (scratch.patQ.length < nPat) { scratch.patQ = new Int32Array(nPat + (nPat >> 3)).fill(-1); scratch.patList = new Int32Array(nPat + (nPat >> 3)); }
  const { patQ, patList } = scratch; // patQ = pro vzor nejnižší pozice označené zastávky
  let qn = 0;

  const touch = (s) => { if (!seen[s]) { seen[s] = 1; touched.push(s); } };
  function setReady(k, s, t, kind, from) {
    if (t >= bestReady[s]) return;
    touch(s);
    ready[k][s] = t; bestReady[s] = t; yK[k][s] = kind; yX[k][s] = from;
    if (!marked[s]) { marked[s] = 1; queue[qn++] = s; }
  }
  // konec pěších přestupů každé zastávky: běžné, nebo i ty delší
  const ends = fpStart.subarray(1);
  const endOf = (long) => (long || !fpNear ? ends : fpNear);
  // čas potřebný na pěší přestup po každé hraně: spočítá se jednou pro dané nastavení, ne v horké smyčce
  const needs = NEEDS.get(fpTo) ?? NEEDS.set(fpTo, new Map()).get(fpTo);
  function walkNeeds(minChange) {
    let a = needs.get(minChange);
    if (!a) {
      a = new Int32Array(fpTo.length);
      for (let s = 0; s < nStops; s++) for (let e = fpStart[s]; e < fpStart[s + 1]; e++) a[e] = transferNeed(net, s, fpTo[e], fpSec[e], minChange);
      if (needs.size >= 2) needs.delete(needs.keys().next().value);
      needs.set(minChange, a);
    }
    return a;
  }
  const patDays = net.running();
  // vzor nejede ani včera, ani dnes, ani zítra = nemá smysl ho procházet
  const daysMask = (d) => (d < 1 ? 3 << Math.max(0, d) : 7 << (d - 1)) >>> 0;
  // Pěší přesuny po dnech: jen na zastávky, odkud ten den něco jede (jinam nemá smysl chodit, jen do cíle – ty se
  // přidají zvlášť). V Česku tím odpadne přes polovinu z 3,7 milionu hran.
  const walkDays = (net.share ??= {}).walks ??= new Map();
  function walksOf(dmask) {
    let w = walkDays.get(dmask);
    if (!w) {
      const useful = new Uint8Array(nStops);
      for (let s = 0; s < nStops; s++) for (let e = stopPatStart[s]; e < stopPatStart[s + 1]; e++) if (patDays[stopPatP[e]] & dmask) { useful[s] = 1; break; }
      const start = new Int32Array(nStops + 1), edge = new Int32Array(fpTo.length), near = new Int32Array(nStops);
      let n = 0;
      for (let s = 0; s < nStops; s++) {
        start[s] = n;
        const lim = fpNear ? fpNear[s] : fpStart[s + 1];
        for (let e = fpStart[s]; e < lim; e++) if (useful[fpTo[e]]) edge[n++] = e;
        near[s] = n;
        for (let e = lim; e < fpStart[s + 1]; e++) if (useful[fpTo[e]]) edge[n++] = e;
      }
      start[nStops] = n;
      w = { useful, start, near, edge: edge.slice(0, n) };
      if (walkDays.size >= 5) walkDays.delete(walkDays.keys().next().value); // v Česku ~7 MB na den
      walkDays.set(dmask, w);
    }
    return w;
  }
  const bounds = makeBounds(net);
  // hrany do cílových zastávek, odkud nic nejede: Map(odkud -> [hrana, …]); v obou směrech jsou přesuny stejné
  function intoTargets(dsts, useful, long) {
    let into = null;
    for (const x of dsts) {
      if (useful[x]) continue;
      for (let e = fpStart[x]; e < fpStart[x + 1]; e++) {
        const s = fpTo[e];
        for (let f = fpStart[s], lim = endOf(long)[s]; f < lim; f++) if (fpTo[f] === x) { into ??= new Map(); (into.get(s) ?? into.set(s, []).get(s)).push(f); break; }
      }
    }
    return into;
  }

  const blockOf = (dsts) => { const m = new Uint8Array(nStops); for (const x of dsts) m[x] = 1; return m; };
  function setAt(k, s, t, kind, from) {
    if (t >= bestAt[s]) return;
    touch(s);
    at[k][s] = t; bestAt[s] = t; aK[k][s] = kind; aX[k][s] = from;
  }

  // access = Map(zastávka -> s): jak dlouho trvá dojít na začátek (hledání od polohy); egress totéž od cíle (zpětné hledání)
  // cap = příjezd, který už někdo umí (z jiného hledání): co by dojelo později, se vůbec neprochází
  function run(srcs, dsts, d, t0, minChange, extra, rideLimit, skip, fromRide, long = false, access = null, egress = null, exact = false, cap = INF - 1) {
    const fpEnd = endOf(long), fpNeed = walkNeeds(minChange), dmask = daysMask(d);
    const walks = walksOf(dmask), wEnd = long || !fpNear ? walks.start.subarray(1) : walks.near, into = exact ? null : intoTargets(dsts, walks.useful, long);
    const block = exact ? blockOf(dsts) : null; // „jen zadané zastávky“: do cílových zastávek se nechodí pěšky
    const lb = bounds(dsts, egress, cap < INF - 1 ? cap + 1 - t0 : INF);
    // nejkratší přestup na zastávce: podle dopravce (stanice), jinak minChange; extra = rezerva navíc všude
    const need = (s) => Math.max(0, (stopChange?.[s] || minChange) + extra); // ubraná rezerva: nejmíň nula
    for (const s of touched) { seen[s] = 0; bestRide[s] = bestReady[s] = bestAt[s] = INF; for (let k = 0; k < K; k++) ride[k][s] = ready[k][s] = at[k][s] = INF; }
    touched.length = 0;
    qn = 0;
    const first = fromRide ? need(srcs[0]) : 0; // navazuju na jízdu: i první nástup potřebuje čas na přestup
    for (const s of srcs) { const t = t0 + (access?.get(s) ?? 0); setAt(0, s, t, START, s); setReady(0, s, t + first, START, s); }
    if (!exact) for (const s of srcs) for (let e = fpStart[s]; e < fpEnd[s]; e++) {
      const y = fpTo[e], from = t0 + (access?.get(s) ?? 0);
      setAt(0, y, from + fpSec[e], START_WALK, s); setReady(0, y, from + (fromRide ? Math.max(0, fpNeed[e] + extra) : fpSec[e]), START_WALK, s); // po jízdě stejný čas jako u každého jiného přestupu s chůzí
    }
    const dstBest = () => { let m = cap + 1; for (const x of dsts) { const t = bestAt[x] + (egress?.get(x) ?? 0); if (t < m) m = t; } return m; };
    let ub = dstBest(); // nejlepší příjezd do cíle
    let rounds = 0;
    for (let k = 1; k <= rideLimit && qn > 0; k++) {
      rounds = k;
      // 1) vzory ze zastávek, kde se v minulém kole zlepšila připravenost
      let np = 0;
      for (let a = 0; a < qn; a++) {
        const s = queue[a];
        marked[s] = 0;
        if (ready[k - 1][s] + lb[s] >= ub) continue; // odsud už dřív než dosud nejlíp ne
        for (let e = stopPatStart[s]; e < stopPatStart[s + 1]; e++) {
          const p = stopPatP[e], i = stopPatI[e];
          if (!(patDays[p] & dmask) || (skip && skip[patTag[p]])) continue; // ten den nejede, nebo skrytá linka či druh dopravy
          if (patQ[p] < 0) { patList[np++] = p; patQ[p] = i; } else if (i < patQ[p]) patQ[p] = i;
        }
      }
      qn = 0;
      const prev = ready[k - 1], cur = ride[k];
      let nr = 0;
      // 2) projdi vzory
      for (let a = 0; a < np; a++) {
        const p = patList[a];
        const i0 = patQ[p];
        patQ[p] = -1;
        const ps = patStart[p], len = patStart[p + 1] - ps;
        let local = -1, shift = 0, boardI = 0, base = 0, pp = 0, idx = -1; // base = začátek nasazeného spoje, pp = jeho časy v poli prof
        for (let i = i0; i < len; i++) {
          const s = patStops[ps + i], fl = patFlags[ps + i];
          if (local >= 0 && (fl & 2)) {
            const arr = base + prof[pp + 2 * i];
            if (arr < bestRide[s] && arr + lb[s] < ub) {
              touch(s);
              cur[s] = arr; bestRide[s] = arr;
              rP[k][s] = p; rL[k][s] = local; rS[k][s] = shift + 1; rB[k][s] = boardI; rE[k][s] = i;
              if (!rode[s]) { rode[s] = 1; rideQ[nr++] = s; }
            }
          }
          // nástup, jestli jsme v zastávce připravení před odjezdem nasazeného spoje (nebo ještě žádný nemáme)
          // (a dá-li se odsud do cíle vůbec dojet dřív než dosud nejlíp; mez cíle se od minulého kola mohla zlepšit)
          if ((fl & 1) && i < len - 1 && prev[s] + lb[s] < ub && (local < 0 || (prev[s] < base + prof[pp + 2 * i + 1] && sooner(p, i, prev[s], d, idx, shift, base + prof[pp + 2 * i + 1])))) {
            const r = board(p, i, prev[s], d);
            if (r.local >= 0 && (local < 0 || r.dep < base + prof[pp + 2 * i + 1])) {
              local = r.local; shift = r.shift; boardI = i; idx = r.idx;
              const g = patTripStart[p] + local;
              base = tripDep0[g] + 86_400 * shift; pp = tripProf[g];
            }
          }
        }
      }
      // 3) z míst, kam se v tomto kole dojelo: přestup na místě a pěšky
      for (let a = 0; a < nr; a++) {
        const s = rideQ[a], t = cur[s];
        rode[s] = 0;
        setAt(k, s, t, RIDE, s);
        const c = need(s);
        if (t + c + lb[s] < ub) setReady(k, s, t + c, RIDE, s);
        for (let n = walks.start[s], end = wEnd[s]; n < end; n++) {
          const e = walks.edge[n], y = fpTo[e], rest = ub - lb[y];
          if (block?.[y]) continue;
          if (t + fpSec[e] < rest) setAt(k, y, t + fpSec[e], WALK, s);
          const w = fpNeed[e] + extra, r = t + (w > 0 ? w : 0); // ubraná rezerva: nejmíň nula
          if (r < rest) setReady(k, y, r, WALK, s);
        }
        const last = into?.get(s);
        if (last) for (const e of last) if (t + fpSec[e] + lb[fpTo[e]] < ub) setAt(k, fpTo[e], t + fpSec[e], WALK, s);
      }
      ub = dstBest();
    }
    for (let a = 0; a < qn; a++) marked[queue[a]] = 0;
    return rounds;
  }

  function legsTo(dst, rounds) {
    const legs = [];
    let k = rounds, kind = aK[k][dst], from = aX[k][dst], s = dst;
    for (;;) {
      if (kind === START) break;
      if (kind === START_WALK) { legs.push({ type: 'walk', from, to: s }); break; }
      if (kind === WALK) legs.push({ type: 'walk', from, to: s });
      s = from; // zastávka, kam se v kole k dojelo jízdou
      const p = rP[k][s], bi = rB[k][s];
      legs.push(rideLeg(net, p, rL[k][s], rS[k][s] - 1, bi, rE[k][s]));
      s = patStops[patStart[p] + bi];
      k--;
      kind = yK[k][s]; from = yX[k][s];
    }
    return legs.reverse();
  }

  // Profilové hledání (rRAPTOR): všechny výhodné cesty s odjezdem v okně <t0, t1> (s od půlnoci dne d) jedním
  // průchodem. Odjezdy se berou od nejpozdějšího a popisky zůstávají, takže dřívější odjezd spočítá jen to, co jím jde
  // zlepšit. Meze se proto drží po kolech („nejlíp s nejvýš k jízdami“), jinak by cesta s méně přestupy zmizela.
  // fresh = připravenost zlepšená v minulém kole: jen tam má smysl nastupovat
  const best = new Int32Array(K);
  // zapíše t jako mez pro k a víc jízd; false = s nejvýš k jízdami to už stejně dobře umím
  const lower = (lim, s, k, t) => {
    let x = s * K + k;
    if (t >= lim[x]) return false;
    const end = s * K + K;
    do lim[x++] = t; while (x < end && lim[x] > t);
    return true;
  };

  function profile(srcs, dsts, d, t0, t1, opt = {}) {
    const { minChange = 0, extra = 0, maxRides = maxRounds, skip = null, long = false, access = null, until = INF - 1, exact = false } = opt;
    const fpEnd = endOf(long), fpNeed = walkNeeds(minChange), dmask = daysMask(d);
    const walks = walksOf(dmask), wEnd = long || !fpNear ? walks.start.subarray(1) : walks.near, into = exact ? null : intoTargets(dsts, walks.useful, long);
    const block = exact ? blockOf(dsts) : null;
    const lb = bounds(dsts, null, until < INF - 1 ? until + 1 - t0 : INF);
    const limit = Math.min(maxRides, maxRounds);
    const need = (s) => Math.max(0, (stopChange?.[s] || minChange) + extra); // ubraná rezerva: nejmíň nula
    // odkud se dá vyrazit: zastávky stanice a zastávky pěšky od nich
    const starts = new Map(srcs.map((s) => [s, { w: access?.get(s) ?? 0, kind: START, from: s }]));
    if (!exact) for (const s of srcs) for (let e = fpStart[s]; e < fpEnd[s]; e++) {
      const y = fpTo[e], w = (access?.get(s) ?? 0) + fpSec[e];
      if (!starts.has(y) || starts.get(y).w > w) starts.set(y, { w, kind: START_WALK, from: s });
    }
    const targets = new Set(dsts);
    let walk = INF; // celá cesta pěšky: jízda musí být lepší
    for (const [y, st] of starts) if (targets.has(y) && st.w < walk) walk = st.w;
    // časy, kdy má smysl vyrazit (odjezd spoje minus chůze k němu), a kde se pak nastupuje. Seskupené po minutách:
    // u velké stanice jsou v okně tisíce různých vteřin a každá by stála vlastní kola (Praha hl. n.: 3085 → ~150)
    const deps = new Map();
    for (const [y, st] of starts) for (let e = stopPatStart[y]; e < stopPatStart[y + 1]; e++) {
      const p = stopPatP[e], i = stopPatI[e];
      if (!(patDays[p] & dmask) || (skip && skip[patTag[p]]) || i >= patStart[p + 1] - patStart[p] - 1) continue;
      for (let j = -1; j <= 1; j++) {
        const di = d + j;
        if (di < 0 || di >= net.days) continue;
        const [dayStart, list] = net.day(di);
        const g0 = patTripStart[p], end = dayStart[p + 1], shift = 86_400 * j - st.w;
        let lo = dayStart[p], hi = end;
        while (lo < hi) { const m = (lo + hi) >>> 1; if (time(p, list[m], i, 1) + shift < t0) lo = m + 1; else hi = m; }
        for (; lo < end; lo++) {
          const tau = time(p, list[lo], i, 1) + shift;
          if (tau > t1) break;
          if (tau + st.w + lb[y] > until) continue; // do požadovaného příjezdu se odsud nedá dojet
          const key = Math.floor(tau / 60);
          (deps.get(key) ?? deps.set(key, []).get(key)).push(y, tau);
        }
      }
    }
    if (!deps.size) return [];

    // začátek: nejlepší cesty s odjezdem po okně – ty z okna, které nejsou lepší než ony, se vůbec nespočítají
    run(srcs, dsts, d, t1 + 1, minChange, extra, limit, skip, false, long, access, null, exact, until);
    scratch.lim ??= [0, 1, 2].map(() => scratch.make(Int32Array, nStops * K).fill(INF));
    const [limRide, limReady, limAt] = scratch.lim;
    if (scratch.limDirty) for (const s of scratch.limDirty) { limRide.fill(INF, s * K, s * K + K); limReady.fill(INF, s * K, s * K + K); limAt.fill(INF, s * K, s * K + K); } // jen co změnil minulý profil
    else { limRide.fill(INF); limReady.fill(INF); limAt.fill(INF); }
    scratch.limDirty = null; // kdyby hledání spadlo uprostřed, příště se vyčistí všechno
    for (const s of touched) {
      for (let k = 0, a = INF, b = INF, c = INF; k < K; k++) {
        if (ride[k][s] < a) a = ride[k][s];
        if (ready[k][s] < b) b = ready[k][s];
        if (at[k][s] < c) c = at[k][s];
        limRide[s * K + k] = a; limReady[s * K + k] = b; limAt[s * K + k] = c;
      }
    }
    const dstBest = (k) => { let m = INF; for (const x of dsts) if (limAt[x * K + k] < m) m = limAt[x * K + k]; return m; };
    for (let k = 0; k < K; k++) best[k] = dstBest(k);

    const out = [], after = best[K - 1]; // nejdřívější příjezd s odjezdem po okně
    for (const key of [...deps.keys()].sort((a, b) => b - a)) {
      qn = 0;
      const group = deps.get(key);
      let tau = -INF;
      for (let n = 0; n < group.length; n += 2) {
        const y = group[n], st = starts.get(y), t = group[n + 1] + st.w;
        if (group[n + 1] > tau) tau = group[n + 1];
        touch(y);
        if (lower(limAt, y, 0, t)) { at[0][y] = t; aK[0][y] = st.kind; aX[0][y] = st.from; }
        if (lower(limReady, y, 0, t)) {
          ready[0][y] = t; yK[0][y] = st.kind; yX[0][y] = st.from;
          if (!marked[y]) { marked[y] = 1; queue[qn++] = y; }
        }
      }
      let rounds = 0;
      for (let k = 1; k <= limit && qn > 0; k++) {
        rounds = k;
        const ub = Math.min(dstBest(k), tau + walk, until + 1);
        let np = 0;
        for (let a = 0; a < qn; a++) {
          const s = queue[a];
          marked[s] = 0;
          if (ready[k - 1][s] + lb[s] >= ub) continue;
          fresh[s] = 1;
          for (let e = stopPatStart[s]; e < stopPatStart[s + 1]; e++) {
            const p = stopPatP[e], i = stopPatI[e];
            if (!(patDays[p] & dmask) || (skip && skip[patTag[p]])) continue;
            if (patQ[p] < 0) { patList[np++] = p; patQ[p] = i; } else if (i < patQ[p]) patQ[p] = i;
          }
        }
        const was = qn;
        qn = 0;
        const prev = ready[k - 1], cur = ride[k];
        let nr = 0;
        for (let a = 0; a < np; a++) {
          const p = patList[a];
          const i0 = patQ[p];
          patQ[p] = -1;
          const ps = patStart[p], len = patStart[p + 1] - ps;
          let local = -1, shift = 0, boardI = 0, base = 0, pp = 0, idx = -1;
          for (let i = i0; i < len; i++) {
            const s = patStops[ps + i], fl = patFlags[ps + i];
            if (local >= 0 && (fl & 2)) {
              const arr = base + prof[pp + 2 * i];
              if (arr + lb[s] < ub && lower(limRide, s, k, arr)) {
                touch(s);
                cur[s] = arr;
                rP[k][s] = p; rL[k][s] = local; rS[k][s] = shift + 1; rB[k][s] = boardI; rE[k][s] = i;
                if (!rode[s]) { rode[s] = 1; rideQ[nr++] = s; }
              }
            }
            if ((fl & 1) && fresh[s] && i < len - 1 && prev[s] + lb[s] < ub && (local < 0 || (prev[s] < base + prof[pp + 2 * i + 1] && sooner(p, i, prev[s], d, idx, shift, base + prof[pp + 2 * i + 1])))) {
              const r = board(p, i, prev[s], d);
              if (r.local >= 0 && (local < 0 || r.dep < base + prof[pp + 2 * i + 1])) {
                local = r.local; shift = r.shift; boardI = i; idx = r.idx;
                const g = patTripStart[p] + local;
                base = tripDep0[g] + 86_400 * shift; pp = tripProf[g];
              }
            }
          }
        }
        for (let a = 0; a < was; a++) fresh[queue[a]] = 0;
        const reach = (s, t, kind, from) => {
          if (t + lb[s] >= ub || !lower(limAt, s, k, t)) return;
          touch(s);
          at[k][s] = t; aK[k][s] = kind; aX[k][s] = from;
        };
        const wait = (s, t, kind, from) => {
          if (t + lb[s] >= ub || !lower(limReady, s, k, t)) return;
          touch(s);
          ready[k][s] = t; yK[k][s] = kind; yX[k][s] = from;
          if (!marked[s]) { marked[s] = 1; queue[qn++] = s; }
        };
        for (let a = 0; a < nr; a++) {
          const s = rideQ[a], t = cur[s];
          rode[s] = 0;
          reach(s, t, RIDE, s);
          wait(s, t + need(s), RIDE, s);
          for (let n = walks.start[s], end = wEnd[s]; n < end; n++) {
            const e = walks.edge[n], y = fpTo[e];
            if (block?.[y]) continue;
            reach(y, t + fpSec[e], WALK, s);
            const w = fpNeed[e] + extra;
            wait(y, t + (w > 0 ? w : 0), WALK, s);
          }
          const last = into?.get(s);
          if (last) for (const e of last) reach(fpTo[e], t + fpSec[e], WALK, s);
        }
      }
      for (let a = 0; a < qn; a++) marked[queue[a]] = 0;
      // co se tímhle odjezdem v cíli zlepšilo, je nová cesta
      for (let k = 1; k <= rounds; k++) {
        let a = INF, stop = -1;
        for (const x of dsts) if (at[k][x] < a) { a = at[k][x]; stop = x; }
        if (a >= best[k]) continue;
        // slow = stejně brzy se dá dojet i s pozdějším odjezdem po okně (tahle cesta má jen méně přestupů)
        out.push({ arrive: a, rides: k, slow: a >= after, legs: legsTo(stop, k) });
        for (let j = k; j < K; j++) if (a < best[j]) best[j] = a;
      }
    }
    scratch.limDirty = touched.slice();
    return out;
  }

  // dotaz: srcs/dsts = pole indexů zastávek, d = den okna, t0 = čas odjezdu (s od půlnoci dne d)
  // opt: minChange = nejkratší přestup (s), maxRides = nejvýš jízd (přestupů o jednu méně), skip = Uint8Array po linkách
  // (1 = nepoužít), fromRide = v t0 jsem právě vystoupil (minChange platí i před prvním nástupem), cap = příjezd, který
  // už někdo umí (s od půlnoci dne d): hledá se jen stejně brzký nebo dřívější; arrival nad cap = nic takového není
  function query(srcs, dsts, d, t0, withLegs = true, opt = {}) {
    const { minChange = 0, extra = 0, maxRides = maxRounds, skip = null, fromRide = false, long = false, access = null, egress = null, exact = false, cap = INF - 1 } = opt;
    const rounds = run(srcs, dsts, d, t0, minChange, extra, Math.min(maxRides, maxRounds), skip, fromRide, long, access, egress, exact, cap);
    let arrival = INF, rk = -1, stop = -1;
    const byRounds = [];
    for (let k = 0; k <= rounds; k++) {
      let b = INF, bs = -1;
      for (const x of dsts) { const t = at[k][x] + (egress?.get(x) ?? 0); if (t < b) { b = t; bs = x; } }
      byRounds.push(b);
      if (b < arrival) { arrival = b; rk = k; stop = bs; }
    }
    const out = { arrival, rides: rk, byRounds };
    if (withLegs && arrival < INF) out.legs = legsTo(stop, rk);
    return out;
  }
  query.profile = profile;
  return query;
}
