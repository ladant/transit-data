// Sjednocený výstup proxy, stejný pro všechny dopravce (Praha teď, Belgie později).
//
// GET /v1/departures?region=pid&stops=U1040Z1P,U1040Z2P
// {
//   region: "pid",
//   stops: ["U1040Z1P", ...],          // dotazované zastávky (sloupky)
//   fetchedAt: "2026-11-28T12:00:00Z", // kdy proxy data získala od dopravce
//   departures: [{
//     stop: "U1040Z1P",                // ID sloupku, ze kterého spoj jede
//     platform: "A" | null,
//     platformTrack: true,               // jen když platform je číslo koleje (Belgie), ne nástupiště
//     platformLive: true,                // nástupiště / kolej hlášené živě (feed, tabule odjezdů), ne z řádu
//     trackNo: "5",                      // kolej, když zdroj dá nástupiště i kolej (aplikace ukáže „3/5“)
//     line: "4",
//     type: "tram" | "metro" | "bus" | "train" | "trolleybus" | "ferry" | "funicular" | "other",
//     trip: "24_9985_261128" | null,   // ID konkrétního spoje v daný den (Golemio trip.id)
//     headsign: "Čechovo náměstí",
//     name: "Os 9516" | null,           // u vlaků druh a číslo vlaku
//     scheduled: ISO,                  // odjezd podle jízdního řádu
//     predicted: ISO | null,           // odhad s ohledem na zpoždění
//     delay: sekundy | null,           // null = není živá informace
//     realtime: boolean,               // true = živě, false = jen podle řádu
//     said: true,                      // jen u vlaku, který nevyjel: zpoždění předem ohlásil dopravce (P59), není naměřené
//     run: true,                       // jen u nulového zpoždění víc než hodinu předem: spoj už jede
//     canceled: boolean,
//     night: boolean
//   }]
// }
//
// Odjezdy obsahují i spoje odjeté za posledních 15 min (aplikace z nich dělá „Právě odjelo“).
//
// GET /v1/trip?region=pid&trip=24_10020_261128   (osa spoje a poloha vozu)
// {
//   region, fetchedAt, trip, line, headsign, name,
//   stops: [{ id: "U54Z1P", name: "Bulovka", platform: "A", platformLive: false, seq: 12, arr: 43020, dep: 43020 }],
//                                       // arr/dep = sekundy od začátku provozního dne podle řádu
//                                       // platform: u busu/tramvaje z jízdního řádu (A, B…), u vlaku z tabule
//                                       //   odjezdů (platformLive: true, „7J“, „2“), když ho dopravce zná
//                                       // bez technických bodů (bez nástupu i výstupu)
//   vehicle: null | { state: "on_track" | "at_stop" | "after_track" | …, tracking: bool,
//                     delay: sekundy | null, lastSeq, nextSeq, at: ISO }
// }
import { regionOfId, scopeOfPrefix } from './countries.js';

const GTFS_ROUTE_TYPES = {
  0: 'tram', 1: 'metro', 2: 'train', 3: 'bus', 4: 'ferry', 7: 'funicular', 11: 'trolleybus',
};

export function routeType(n) {
  return GTFS_ROUTE_TYPES[n] ?? 'other';
}

export class UpstreamError extends Error {
  constructor(status, message, retryAfter = null) {
    super(message ?? `upstream ${status}`);
    this.status = status;
    this.retryAfter = retryAfter; // sekundy, u 429
  }
}

// Rozsah skryté linky (klíč je rozsah + číslo): stejné „1“ je v každém městě jiná linka.
//   be:stib …      Belgie podle dopravce (předpona ID zastávky)
//   cz:jdf-655015  autobusy a MHD mimo PID a JMK podle licence CIS (je v ID spoje, v ČR jedinečná)
//   cz:jmk, cz:czptt, pid  podle systému
// Dřív uložené klíče jen s regionem („cz:1“, „be:3“, „pid:3“) platí dál – aplikace se ptá na obojí.
export { regionOfId };
const BE_OPERATORS = [['stib:', 'stib'], ['gs:delijn:', 'delijn'], ['gt:delijn:', 'delijn'], ['gs:tec:', 'tec'], ['gt:tec:', 'tec'], ['gs:nmbssncb:', 'sncb'], ['gt:nmbssncb:', 'sncb']];
export const operatorOf = (id) => BE_OPERATORS.find(([p]) => String(id).startsWith(p))?.[1] ?? null;
export function lineScope(stopId, tripId = null) {
  const trip = String(tripId ?? '');
  const licence = trip.match(/^jdf:trip:(\d+):/)?.[1];
  if (licence) return `cz:jdf-${licence}`;
  if (trip.startsWith('jmk:')) return 'cz:jmk';
  if (trip.startsWith('czptt:')) return 'cz:czptt';
  const own = scopeOfPrefix(trip || stopId); // Slovensko a další země: rozsah podle zdroje (sk:zsr, sk:ba …)
  if (own) return own;
  const region = regionOfId(stopId);
  const operator = region === 'be' ? operatorOf(stopId) : null;
  return operator ? `be:${operator}` : region;
}

// Číslo nástupiště v názvu (TEC „… - Quai 3“, De Lijn „… perron 4“, „(Perron D)“): patří ke sloupku, ne do názvu ani směru.
export const PLATFORM_SUFFIX = /(?:\s+-)?\s+\(?(?:perron\s*\/\s*quai|(?:tram)?perron|quai)\s+([A-Z]?\d{1,2}[A-Z]?|[A-Z])\)?(?=(?:\s+\(M\))?$)/i;
export const withoutPlatform = (name) => String(name ?? '').replace(PLATFORM_SUFFIX, '');
