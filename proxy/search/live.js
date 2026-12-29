// Živá zpoždění pro hledání spojení. Balík (jízdní řád) se nepřestavuje: spoj, který má ten den zpoždění nebo vynechanou
// zastávku, dostane vlastní vzor se skutečnými časy jen pro ten den a z původního se ten den vyřadí (zrušený se jen
// vyřadí). Algoritmy se kvůli tomu nemění a vadit nemůže ani předjíždění (každá kopie je ve vzoru sama).
import { fromArrays, SAVED, DAY, throughOf } from './net.js';
import { shortTrip } from '../timetable/buckets.js';
import { unknownZeros } from '../timetable/zeros.js';

const patternOfTrips = new WeakMap(); // síť -> Int32Array: spoj -> vzor
export function tripPattern(net) {
  let a = patternOfTrips.get(net);
  if (!a) {
    a = new Int32Array(net.nTrips);
    for (let p = 0; p < net.nPat; p++) a.fill(p, net.patTripStart[p], net.patTripStart[p + 1]);
    patternOfTrips.set(net, a);
  }
  return a;
}

// plánované zastavení spoje g: zastávky, pořadí, příznaky a časy (s od půlnoci dne zahájení)
export function schedule(net, g) {
  const p = tripPattern(net)[g], local = g - net.patTripStart[p];
  const from = net.patStart[p], n = net.patStart[p + 1] - from;
  const arr = new Array(n), dep = new Array(n);
  for (let i = 0; i < n; i++) { arr[i] = net.time(p, local, i, 0); dep[i] = net.time(p, local, i, 1); }
  return { p, local, stops: Array.from(net.patStops.subarray(from, from + n)), seq: Array.from(net.patSeq.subarray(from, from + n)), flags: Array.from(net.patFlags.subarray(from, from + n)), arr, dep };
}

// Změna prvního nebo druhého spoje platí i pro jejich spojenou jízdu (net.js join): časy obou za sebou, vůz z konečné neodjede dřív, než tam dojede.
export function withThrough(net, changes) {
  const { whole, parts } = throughOf(net);
  if (!parts.size || !changes.length) return changes;
  const by = new Map(changes.map((c) => [`${c.g}:${c.di}`, c])), extra = [];
  for (const c of changes) for (const g of parts.get(c.g) ?? []) {
    const key = `${g}:${c.di}`;
    if (by.has(key)) continue;
    const { a, b } = whole.get(g), ca = by.get(`${a}:${c.di}`), cb = by.get(`${b}:${c.di}`), out = { g, di: c.di };
    if (ca?.canceled || cb?.canceled) out.canceled = true;
    else {
      const sa = ca ?? schedule(net, a), sb = cb ?? schedule(net, b), n = sa.arr.length;
      out.arr = [...sa.arr, ...sb.arr]; out.dep = [...sa.dep, ...sb.dep]; out.flags = [...(sa.flags ?? sa.arr.map(() => 3)), ...(sb.flags ?? sb.arr.map(() => 3))];
      out.dep[n - 1] = out.arr[n - 1];
      for (let i = n; i < out.arr.length; i++) { out.arr[i] = Math.max(out.arr[i], out.dep[i - 1]); out.dep[i] = Math.max(out.dep[i], out.arr[i]); }
    }
    by.set(key, out);
    extra.push(out);
  }
  return extra.length ? [...changes, ...extra] : changes;
}

// changes: [{ g (spoj), di (den okna), canceled?, arr?, dep?, flags? }] -> nová síť; původní zůstává beze změny
export function patchNet(net, changes) {
  const base = net.nTrips, pat = tripPattern(net);
  const svcMask = Array.from(net.svcMask), maskIndex = new Map();
  svcMask.forEach((m, i) => { if (!maskIndex.has(m)) maskIndex.set(m, i); });
  const svcOf = (m) => { let i = maskIndex.get(m); if (i === undefined) { i = svcMask.length; svcMask.push(m); maskIndex.set(m, i); } return i; };
  const tripSvc = Array.from(net.tripSvc);
  const origin = [], added = [];
  for (const c of changes) {
    if (c.di < 0 || c.di >= net.days) continue;
    const bit = (1 << c.di) >>> 0;
    const mask = svcMask[tripSvc[c.g]];
    if (!(mask & bit)) continue; // ten den nejede (nebo už jednou upraven)
    tripSvc[c.g] = svcOf((mask & ~bit) >>> 0);
    if (c.canceled) continue;
    origin.push(c.g);
    added.push({ ...c, p: pat[c.g], svc: svcOf(bit) });
  }
  const nPat = net.nPat + added.length;
  const nPS = added.reduce((s, c) => s + c.dep.length, net.patStops.length);
  const grow = (a, len) => { const out = new a.constructor(len); out.set(a); return out; };
  const patStart = grow(net.patStart, nPat + 1), patStops = grow(net.patStops, nPS), patFlags = grow(net.patFlags, nPS), patSeq = grow(net.patSeq, nPS);
  const patTripStart = grow(net.patTripStart, nPat + 1), patMax = grow(net.patMax, nPat), patTag = grow(net.patTag, nPat);
  const tripDep0 = grow(net.tripDep0, base + added.length), tripProf = grow(net.tripProf, base + added.length);
  const prof = grow(net.prof, added.reduce((s, c) => s + 2 * c.dep.length, net.prof.length));
  let ps = net.patStops.length, po = net.prof.length;
  added.forEach((c, k) => {
    const p = net.nPat + k, g = base + k, n = c.dep.length, src = net.patStart[c.p];
    let max = 0;
    tripDep0[g] = c.dep[0]; tripProf[g] = po; tripSvc[g] = c.svc;
    for (let i = 0; i < n; i++) {
      patStops[ps + i] = net.patStops[src + i]; patSeq[ps + i] = net.patSeq[src + i]; patFlags[ps + i] = (c.flags?.[i] ?? 3) & net.patFlags[src + i]; // hlášení zastavení jen ruší; co síť zavřela (stepFree), neotevře
      prof[po + 2 * i] = c.arr[i] - c.dep[0]; prof[po + 2 * i + 1] = c.dep[i] - c.dep[0];
      max = Math.max(max, c.arr[i], c.dep[i]);
    }
    ps += n; po += 2 * n;
    patMax[p] = max; patTag[p] = net.patTag[c.p];
    patStart[p + 1] = ps; patTripStart[p + 1] = g + 1;
  });
  const a = { days: net.days, nStops: net.nStops, lines: net.lines, patTag, patStart, patStops, patFlags, patSeq, patTripStart, patMax, tripDep0, tripProf, prof,
    tripSvc: svcMask.length < 65536 ? Uint16Array.from(tripSvc) : Uint32Array.from(tripSvc), svcMask: Uint32Array.from(svcMask) };
  for (const k of SAVED) if (!(k in a)) a[k] = net[k];
  const out = fromArrays(a, net.tripIds);
  out.share = net.share ??= {}; // pomocné tabulky hledání (pěší přesuny po dnech) se nepočítají znovu po každém zpoždění
  out.origin = (g) => (g < base ? g : origin[g - base]); // kopie -> původní spoj (kvůli ID a plánovaným časům)
  return out;
}

// totéž hlášení pro zrcadlenou síť (hledání podle příjezdu): pořadí zastávek pozpátku, časy 2 dny − t
export function mirrorChanges(net, mirrored, changes) {
  const inv = new Int32Array(net.nTrips);
  mirrored.tripIds.forEach((g, m) => { inv[g] = m; });
  return changes.map((c) => {
    const m = { g: inv[c.g], di: net.days - 1 - c.di, canceled: c.canceled };
    if (c.canceled) return m;
    const flip = (a) => a.map((t) => 2 * DAY - t).reverse();
    return { ...m, arr: flip(c.dep), dep: flip(c.arr), flags: c.flags && c.flags.map((f) => ((f & 1) << 1) | ((f & 2) >> 1)).reverse() };
  });
}

// půlnoc místního dne v sekundách od 1970 (GTFS: časy se počítají od „poledne minus 12 h“)
const dayStartCache = new Map(); // Intl.DateTimeFormat se vytvářel při každém hlášení (70 % času přepočtu zpoždění na serveru)
export function dayStart(ymd, days, tz = 'Europe/Brussels') {
  const key = `${ymd}|${days}|${tz}`;
  let v = dayStartCache.get(key);
  if (v === undefined) { if (dayStartCache.size > 200) dayStartCache.clear(); v = dayStartNow(ymd, days, tz); dayStartCache.set(key, v); }
  return v;
}
function dayStartNow(ymd, days, tz) {
  const noon = Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8) + days, 12);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(noon).map((x) => [x.type, x.value]));
  const offset = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - noon;
  return (noon - offset) / 1000 - DAY / 2;
}
const dayIndex = (base, date) => Math.round((Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8)) - Date.UTC(+base.slice(0, 4), +base.slice(4, 6) - 1, +base.slice(6, 8))) / 86_400_000);

// GTFS-RT TripUpdates (z decodeFeed) -> changes. Stejná pravidla jako tabule (realtime.js): zpoždění platí od zastávky
// s hlášením dál, dokud ho nepřepíše další; před prvním hlášením platí to první. Časy se nesmí vracet zpět.
//   index: Map ID spoje -> g; base: den 0 okna (YYYYMMDD); today: den okna pro hlášení bez data
export function changesFromFeed(net, tripUpdates, { index, base, today = 0, tz, known = null, prefix = '', zeroUnknown = false, now = Date.now() }) {
  const changes = [], reports = new Map(), stats = { updates: tripUpdates.length, matched: 0, unknown: 0, noSeq: 0, canceled: 0, delayed: 0, onTime: 0 };
  for (const tu of tripUpdates) {
    const id = prefix + tu.trip?.tripId, g = index.get(shortTrip(id)) ?? index.get(id); // prefix zdroje (Slovensko: „sk:zsr:“), jako mají spoje v síti
    if (g === undefined) { stats.unknown++; continue; }
    stats.matched++;
    known?.add(g); // spoj má hlášení (i „včas“)
    const di = tu.trip.startDate ? dayIndex(base, tu.trip.startDate) : today;
    if (tu.trip.canceled) { stats.canceled++; changes.push({ g, di, canceled: true }); continue; }
    const ups = tu.stops.filter((u) => u.seq !== null).sort((a, b) => a.seq - b.seq);
    if (!ups.length && tu.stops.length) { stats.noSeq++; continue; }
    const s = schedule(net, g);
    let midnight = null;
    const delayOf = (u, key, timeKey, sched) => {
      if (u[key] != null) return u[key];
      if (u[timeKey] == null) return null;
      midnight ??= dayStart(base, di, tz);
      return Math.round(u[timeKey] - midnight - sched);
    };
    if (zeroUnknown && ups.some((u) => (u.dep ?? u.arr) > 0)) { // nula místo „nevím“ (ŽSR, timetable/zeros.js): stejně jako na tabuli
      const at = new Map(s.seq.map((q, i) => [q, i])), list = ups.filter((u) => at.has(u.seq));
      const fill = unknownZeros(list.map((u) => ({ arr: s.arr[at.get(u.seq)], dep: s.dep[at.get(u.seq)], da: u.arr, dd: u.dep })), now / 1000 - dayStart(base, di, tz));
      list.forEach((u, i) => { if (fill[i] !== null) ups[ups.indexOf(u)] = { ...u, arr: fill[i], dep: fill[i] }; });
    }
    const arr = s.arr.slice(), dep = s.dep.slice(), flags = s.flags.slice();
    let k = -1, carried = null, changed = false, prev = 0;
    const repA = new Array(dep.length).fill(null), repD = new Array(dep.length).fill(null); // hlášená zpoždění po zastávkách (pro dvojče vlaku přes hranici, twins.js)
    for (let i = 0; i < dep.length; i++) {
      while (k + 1 < ups.length && ups[k + 1].seq <= s.seq[i]) {
        const u = ups[++k];
        carried = delayOf(u, 'dep', 'depTime', s.dep[i]) ?? delayOf(u, 'arr', 'arrTime', s.arr[i]) ?? carried;
      }
      const u = k >= 0 && ups[k].seq === s.seq[i] ? ups[k] : null;
      const rest = carried ?? (k < 0 && ups.length ? delayOf(ups[0], 'dep', 'depTime', s.dep[i]) ?? delayOf(ups[0], 'arr', 'arrTime', s.arr[i]) : null) ?? tu.delay ?? 0;
      repA[i] = u ? delayOf(u, 'arr', 'arrTime', s.arr[i]) : null; repD[i] = u ? delayOf(u, 'dep', 'depTime', s.dep[i]) : null;
      const da = (u && delayOf(u, 'arr', 'arrTime', s.arr[i])) ?? rest;
      const dd = (u && delayOf(u, 'dep', 'depTime', s.dep[i])) ?? rest;
      arr[i] = Math.max(prev, s.arr[i] + da);
      dep[i] = Math.max(arr[i], s.dep[i] + dd);
      prev = dep[i];
      if (u?.skipped) flags[i] = 0;
      if (arr[i] !== s.arr[i] || dep[i] !== s.dep[i] || flags[i] !== s.flags[i]) changed = true;
    }
    if (repA.some((v) => v !== null) || repD.some((v) => v !== null)) reports.set(`${g}:${di}`, { arr: repA, dep: repD });
    if (changed) { stats.delayed++; changes.push({ g, di, arr, dep, flags }); } else stats.onTime++;
  }
  return { changes, stats, reports };
}
