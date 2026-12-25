// Délky chůze po chodnících mezi zastávkami, spočítané předem z OpenStreetMap (scripts/build-walk.mjs). Server ani telefon
// mapu nepotřebují: soubor má jen dvojice bodů a metry. Body se poznají podle souřadnic (na ~1 m), takže tabulka platí
// i po obnově jízdních řádů; zastávka, která v ní není, se měří vzdušnou čarou jako dřív.
import { readFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';

export const e5 = (deg) => Math.round(deg * 1e5);
const SCANS = 2000;
const key = (p) => `${e5(p.lat)},${e5(p.lon)}`;

// points = [{lat, lon}], pairs = [[i, j, metry]] -> gzip: počet bodů, počet dvojic, souřadnice, začátky řádků, cíle, metry
export function encodeWalk(points, pairs) {
  const n = points.length, rows = [...pairs].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const buf = new ArrayBuffer(8 + n * 8 + (n + 1) * 4 + rows.length * 4 + rows.length * 2);
  new Uint32Array(buf, 0, 2).set([n, rows.length]);
  const coords = new Int32Array(buf, 8, n * 2);
  points.forEach((p, i) => { coords[2 * i] = e5(p.lat); coords[2 * i + 1] = e5(p.lon); });
  const start = new Uint32Array(buf, 8 + n * 8, n + 1);
  const to = new Uint32Array(buf, 8 + n * 8 + (n + 1) * 4, rows.length);
  const m = new Uint16Array(buf, 8 + n * 8 + (n + 1) * 4 + rows.length * 4, rows.length);
  rows.forEach(([a, b, d], k) => { start[a + 1]++; to[k] = b; m[k] = Math.min(65535, Math.round(d)); });
  for (let i = 0; i < n; i++) start[i + 1] += start[i];
  return gzipSync(new Uint8Array(buf));
}

// -> (a, b) => metry po chodnících, nebo undefined, když dvojice v tabulce není
export function decodeWalk(bytes) {
  const raw = gunzipSync(bytes), buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const [n, len] = new Uint32Array(buf, 0, 2);
  const coords = new Int32Array(buf, 8, n * 2);
  const start = new Uint32Array(buf, 8 + n * 8, n + 1);
  const to = new Uint32Array(buf, 8 + n * 8 + (n + 1) * 4, len);
  const m = new Uint16Array(buf, 8 + n * 8 + (n + 1) * 4 + len * 4, len);
  // Server se ptá na pár bodů za dotaz: ty se najdou průchodem pole (desetiny ms) a zapamatují. Rejstřík všech bodů (na serveru přes půl
  // vteřiny po každém startu) se postaví až při hromadném použití, tj. při sestavení sítě.
  let index = new Map(), scans = 0;
  const indexOf = (p) => {
    const k = key(p);
    if (scans > SCANS || index.has(k)) return index.get(k);
    if (++scans > SCANS) {
      index = new Map();
      for (let i = 0; i < n; i++) index.set(`${coords[2 * i]},${coords[2 * i + 1]}`, i);
      return index.get(k);
    }
    const y = e5(p.lat), x = e5(p.lon);
    let i = n - 1; // odzadu: u dvou stejných bodů platí poslední, stejně jako v rejstříku
    while (i >= 0 && (coords[2 * i] !== y || coords[2 * i + 1] !== x)) i--;
    index.set(k, i < 0 ? undefined : i);
    return index.get(k);
  };
  return (a, b) => {
    const i = indexOf(a), j = indexOf(b);
    if (i === undefined || j === undefined) return undefined;
    if (i === j) return 0;
    for (let lo = start[i], hi = start[i + 1] - 1; lo <= hi;) {
      const mid = (lo + hi) >> 1;
      if (to[mid] === j) return m[mid];
      if (to[mid] < j) lo = mid + 1; else hi = mid - 1;
    }
    return undefined;
  };
}

export const loadWalk = (path) => decodeWalk(readFileSync(path));
