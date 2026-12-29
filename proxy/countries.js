// Země a sítě na jednom místě: čte je server, aplikace i sestavení dat. Nová země = záznam v REGIONS (a v NETWORKS, má-li se v ní
// hledat spojení) + zdroje v config/regions.json. Postup: docs/NOVA-ZEME.md.
// Jen data a drobné funkce bez závislostí: soubor jde i do telefonu a do veřejného datového repa.

const box = (la0, la1, lo0, lo1) => (p) => Boolean(p) && p.lat > la0 && p.lat < la1 && p.lon > lo0 && p.lon < lo1;

// hrubě: východně od česko-slovenské hranice (Morava ~17,05° V, k severu se hranice stáčí k Jablunkovu 18,8° V u 49,55° S)
export const inSlovakia = (p) => Boolean(p) && p.lat > 47.7 && p.lat < 49.65 && p.lon > Math.max(16.8, 17.05 + Math.max(0, p.lat - 48.75) * 2.1) && p.lon < 22.6;
export const inBelgium = box(49.4, 51.6, 2.4, 6.5);
export const inCzechia = (p) => !inSlovakia(p) && box(48.5, 51.1, 12.0, 18.9)(p);
export const inPidArea = box(49.45, 50.55, 13.35, 15.35);
// Česko mimo PID: v ČR, ale mimo Prahu a Středočeský kraj (hrubě obdélníkem; u hranic má přednost PID)
export const inRestOfCzechia = (p) => inCzechia(p) && !inPidArea(p);

// Region = jedna sada tabulí na serveru (?region=…).
//   ids       předpony ID zastávek a spojů (před první dvojtečkou), podle kterých se region pozná; region bez nich je výchozí (PID)
//   tz        časové pásmo
//   near      je místo v regionu? (Co pojede?, nejbližší zastávka po příjezdu do země); pořadí v REGIONS = pořadí zkoušení
//   colors    data nesou vlastní barvy linek
//   lazy      živé feedy zdrojů se stahují, jen když se někdo ptá (realtime.js, scope „rest“)
//   railWait  vlaky v zemi obvykle počkají na přípoj do 10 min (connection-wait.js)
//   board     volby tabulí pro adapters/gtfs.js; liveKey = proměnná s klíčem, bez kterého se živá data nestahují
//   data      sestavená data (data/tt/<jméno>), pokud se jmenují jinak než region
export const REGIONS = {
  be: { ids: ['gs', 'gt', 'stib'], tz: 'Europe/Brussels', near: inBelgium, colors: true, board: { tidy: true, stib: true, irail: true, liveKey: 'BMC_API_KEY' } },
  sk: { ids: ['sk'], tz: 'Europe/Bratislava', near: inSlovakia, colors: true, lazy: true, railWait: true },
  cz: { ids: ['jmk', 'jdf', 'czptt'], tz: 'Europe/Prague', near: inRestOfCzechia, colors: true, lazy: true, railWait: true },
  pid: { ids: [], tz: 'Europe/Prague', railWait: true }, // Praha: vlastní vzhled linek
};
export const DEFAULT_REGION = 'pid';
// Sloučený jízdní řád obsluhuje víc regionů najednou (config/regions.json: merge)
export const MERGED_DATA = { czpid: ['pid', 'cz'] };

const BY_PREFIX = new Map(Object.entries(REGIONS).flatMap(([r, v]) => v.ids.map((p) => [p, r])));
export function regionOfId(id) {
  const s = String(id), i = s.indexOf(':');
  return (i > 0 && BY_PREFIX.get(s.slice(0, i))) || DEFAULT_REGION;
}
// Stát zastávky (kód ISO) podle jejího ID a polohy, null = nevíme. Zdroje nesou i cizí stanice: czptt je má označené kódem státu,
// ŽSR číslem UIC. Slouží jen k rozlišení stejných názvů v hledání.
const UIC = { 22: 'UA', 51: 'PL', 54: 'CZ', 55: 'HU', 56: 'SK', 80: 'DE', 81: 'AT', 85: 'CH' };
export const countryAt = (p) => (inSlovakia(p) ? 'SK' : inCzechia(p) ? 'CZ' : inBelgium(p) ? 'BE' : null);
export function countryOf(id, p) {
  const s = String(id), region = regionOfId(s);
  if (region === 'be') return s.includes(':nmbssncb:') && !inBelgium(p) ? null : 'BE'; // SNCB nese i Vídeň nebo Berlín
  if (s.startsWith('delfi:')) return 'DE';
  if (region !== 'sk') return /^czptt:stop:([A-Z]{2}):/.exec(s)?.[1] ?? 'CZ';
  const uic = /^sk:zsr:(\d\d)\d{5}$/.exec(s);
  if (uic) return UIC[uic[1]] ?? null;
  return countryAt(p);
}
export const tzOfRegion = (region) => REGIONS[region]?.tz ?? REGIONS[DEFAULT_REGION].tz;
// Zdroj nové země má předponu „<země>:<zdroj>:“ (sk:zsr:): rozsah skrytých linek a sítě hledání je z ní vidět rovnou
export function scopeOfPrefix(id) {
  const m = /^([a-z]{2}):([a-z0-9-]+):/.exec(String(id ?? ''));
  return m && REGIONS[m[1]] ? `${m[1]}:${m[2]}` : null;
}

// Síť hledání spojení = oblast, ve které se dá najít cesta (mezi sítěmi se nehledá). Tytéž sítě jsou balíky pro hledání v telefonu.
//   regions   regiony, jejichž zastávky do sítě patří
//   data      sestavená data, ze kterých se berou zastávky aplikace (app-stops.json) a stahují zdroje
//   sources   regiony v config/regions.json, jejichž feeds se do sítě sestaví (pořadí = přednost při duplicitách); required = bez nich sestavení selže
//   platforms živá nástupiště vlaků umí server doplnit (PID)
export const NETWORKS = [
  { id: 'be', name: 'Belgie', regions: ['be'], data: ['be'], sources: ['be'], required: /^be-/, tz: 'Europe/Brussels' },
  { id: 'cz', name: 'Česko a Slovensko', regions: ['pid', 'cz', 'sk'], data: ['czpid', 'sk'], sources: ['pid', 'cz', 'sk'], required: /^(pid|cz-)/, tz: 'Europe/Prague', platforms: true },
];
export const DEFAULT_NETWORK = 'cz';
export const networkOf = (region) => NETWORKS.find((n) => n.regions.includes(region))?.id ?? DEFAULT_NETWORK;
export const networkOfId = (id) => networkOf(regionOfId(id));
export const networkAt = (p) => NETWORKS.find((n) => n.regions.some((r) => REGIONS[r].near?.(p)))?.id ?? DEFAULT_NETWORK;

// Vlak přes hranici je v datech dvakrát (jednou v každé zemi). Pár říká, kde se dvojče hledá a jaký rozsah linek vlaky mají.
// guest = země, jejíž systém nezná zpoždění nasbírané před hranicí (crossborder.js: stripUnconfirmed, czHoldsTrain).
export const BORDERS = [
  { home: 'cz', guest: 'sk', scopes: ['cz:czptt', 'sk:zsr'] },
];
export function borderOf(region) {
  const b = BORDERS.find((x) => x.home === region || x.guest === region);
  return b ? { other: b.home === region ? b.guest : b.home, isGuest: b.guest === region } : null;
}

// od jakého slovenského zpoždění neplatí samé nuly z české strany (crossborder.js stripCzZeros, search/twins.js)
export const SK_LATE_S = 120;
