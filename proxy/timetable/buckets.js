// Rozdělení spojů do souborů (kbelíků) a bezpečné názvy souborů – společné pro sestavení i proxy.
export const TRIP_BUCKETS = 256;

export const bucketOf = (id) => {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (h >>> 0) % TRIP_BUCKETS;
};

// De Lijn končí ID spoje „_“ a 64 znaky hashe: náhodná data se nedají stlačit a v offline balíku Belgie zabírala 4 z 10,8 MB. Stačí začátek hashe
// (v datech 25. 12. 2026 se ani jedna dvojice 278 tisíc spojů neplete). Data mají krátké ID, plné z feedu se na serveru zkrátí stejně.
const HASH = 64, HASH_KEPT = 10;
export function shortTrip(id) {
  if (typeof id !== 'string' || id.length <= HASH || id[id.length - HASH - 1] !== '_') return id;
  const cut = id.length - HASH;
  return /^[0-9a-f]+$/.test(id.slice(cut)) ? id.slice(0, cut + HASH_KEPT) : id;
}
export const sameTripId = (a, b) => a === b || (a != null && b != null && shortTrip(a) === shortTrip(b)); // spoj uložený v telefonu před zkrácením má ID plné

// ID uzlu jako název souboru (Belgie: dvojtečky, lomítka)
export const safeId = (id) => String(id).replace(/[^A-Za-z0-9_.-]/g, (c) => `~${c.charCodeAt(0).toString(16)}`);
