// Čas v jízdních řádech GTFS: provozní den a sekundy od jeho začátku.
// Začátek provozního dne = místní poledne − 12 h (GTFS „noon minus 12h“): v den změny času to není půlnoc,
// ale časy jako 25:10:00 (spoj po půlnoci) se tak počítají správně.

// "25:10:00" -> 90600; neplatné -> null
export function gtfsSeconds(t) {
  const m = /^\s*(\d+):(\d\d):(\d\d)\s*$/.exec(t ?? '');
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

const fmtCache = new Map();
function partsIn(tz, ms) {
  if (!fmtCache.has(tz)) {
    fmtCache.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  const p = Object.fromEntries(fmtCache.get(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, s: +p.second };
}

// posun pásma v ms (místní − UTC) v okamžiku ms
export function tzOffset(tz, ms) {
  const p = partsIn(tz, ms);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(ms / 1000) * 1000;
}

// "20261129" -> epoch ms začátku provozního dne v daném pásmu
export function serviceDayStart(ymd, tz) {
  const y = +ymd.slice(0, 4);
  const m = +ymd.slice(4, 6);
  const d = +ymd.slice(6, 8);
  const noonUtc = Date.UTC(y, m - 1, d, 12);
  return noonUtc - tzOffset(tz, noonUtc) - 12 * 3_600_000;
}

// místní datum okamžiku ms jako "YYYYMMDD"
export function localYmd(ms, tz) {
  const p = partsIn(tz, ms);
  return `${p.y}${String(p.m).padStart(2, '0')}${String(p.d).padStart(2, '0')}`;
}

// "20261129" + n dní
export function addDays(ymd, n) {
  const t = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8) + n));
  return `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}${String(t.getUTCDate()).padStart(2, '0')}`;
}

// počet dní mezi dvěma "YYYYMMDD" (b − a)
export function dayDiff(a, b) {
  const u = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
  return Math.round((u(b) - u(a)) / 86_400_000);
}
