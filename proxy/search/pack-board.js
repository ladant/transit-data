// Odjezdová tabule a trasa spoje ze staženého balíku pro hledání: v telefonu bez spojení (web/src/offline-worker.js).
// Proč z balíku: telefon ho už má, nic dalšího se nestahuje. Bez živých dat, bez tvaru trasy; cíl = poslední zastávka.
import { shortTrip } from '../timetable/buckets.js';
import { dayStart } from './live.js';
import { platformInfo, stationOf } from './query.js';
import { tripAccess, throughOf } from './net.js';

const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();

// b = { base, net, stops: [{ id, name, lat, lon }], platformNo, index: Map(ID spoje -> číslo) }
function dayOf(b, ms, tz) {
  const first = dayStart(b.base, 0, tz) * 1000;
  return Math.floor((ms - first) / 86_400_000);
}
const lineOf = (net, p) => net.lines?.[net.patTag[p]] ?? {};
const lineFields = (l) => ({ line: l.name ?? '?', type: l.kind ?? 'train', ...(l.color ? { color: l.color, ...(l.textColor ? { textColor: l.textColor } : {}) } : {}) });

const wcOf = (net, g) => { const wc = tripAccess(net, g); return wc ? { wc } : {}; };

// odjezdy ze sloupků `ids` od `from` (ms) během `hours` hodin
export function packDepartures(b, ids, from, hours = 1, tz = 'Europe/Brussels') {
  const { net } = b, out = [], { whole } = throughOf(net);
  const wanted = new Set(ids);
  const today = dayOf(b, from, tz);
  const to = from + hours * HOUR;
  const at = b.stops.reduce((a, s, i) => (wanted.has(s.id) ? [...a, i] : a), []);
  for (const s of at) {
    for (let k = net.stopPatStart[s]; k < net.stopPatStart[s + 1]; k++) { // jen kde se nastupuje
      const p = net.stopPatP[k], i = net.stopPatI[k];
      const last = net.patStops[net.patStart[p + 1] - 1];
      for (let day = today - 1; day <= today + 1; day++) { // spoje po půlnoci patří ke včerejšímu dni
        if (day < 0 || day >= net.days) continue;
        const midnight = dayStart(b.base, day, tz) * 1000;
        for (let g = net.patTripStart[p], e = net.patTripStart[p + 1]; g < e; g++) {
          if (whole.has(g) || !(net.svcMask[net.tripSvc[g]] & (1 << day))) continue; // spojená jízda je na tabuli jako první spoj
          const ms = midnight + net.time(p, g - net.patTripStart[p], i, 1) * 1000;
          if (ms < from || ms > to) continue;
          const { platform } = platformInfo(b.stops[s].id, b.platformNo.get(b.stops[s].id) ?? null, b.rail?.get(stationOf(b.stops[s].id)));
          out.push({ stop: b.stops[s].id, ...lineFields(lineOf(net, p)), trip: net.tripIds[g], headsign: b.stops[last].name, name: null,
            scheduled: iso(ms), predicted: null, delay: null, realtime: false, canceled: false, night: false, platform });
        }
      }
    }
  }
  return out.sort((a, c) => (a.scheduled < c.scheduled ? -1 : a.scheduled > c.scheduled ? 1 : 0));
}

// trasa spoje jako z /v1/trip (časy zastávek v sekundách od půlnoci dne jízdy); null = spoj v balíku není
export function packTrip(b, id) {
  const { net } = b;
  const g = b.index.get(shortTrip(id)) ?? b.index.get(id); // spoj uložený v telefonu před zkrácením má plné ID
  if (g === undefined) return null;
  let p = 0, hi = net.patStart.length - 2; // vzor, do kterého spoj patří
  while (p < hi) { const m = (p + hi + 1) >>> 1; if (net.patTripStart[m] <= g) p = m; else hi = m - 1; }
  const ps = net.patStart[p], n = net.patStart[p + 1] - ps, local = g - net.patTripStart[p];
  const stops = Array.from({ length: n }, (_, i) => {
    const s = b.stops[net.patStops[ps + i]];
    return { id: s.id, name: s.name, ...platformInfo(s.id, b.platformNo.get(s.id) ?? null, b.rail?.get(stationOf(s.id))), seq: net.patSeq[ps + i], arr: net.time(p, local, i, 0), dep: net.time(p, local, i, 1), lat: s.lat ?? null, lon: s.lon ?? null };
  });
  const { line, type } = lineFields(lineOf(net, p));
  return { trip: id, line, type, ...wcOf(net, g), headsign: stops.at(-1).name, name: null, shape: false, canceled: false, stops, vehicle: null, fromPack: true };
}
