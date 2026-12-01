// Tvar trasy linky: zjednodušení (Douglas–Peucker) a Google encoded polyline (přesnost 1e-5), stejně jako
// trasy linek v „Co pojede?“. Používá sestavení jízdního řádu i adaptér Golemio. Body jsou [lat, lon].

const M_PER_DEG = 111_320;

// Zjednodušení s tolerancí v metrech (iterativně, bez rekurze – trasy vlaků mají tisíce bodů).
export function simplify(points, tol = 4) {
  const n = points.length;
  if (n < 3) return points.slice();
  const k = Math.cos((points[0][0] * Math.PI) / 180);
  const xy = points.map(([lat, lon]) => [lon * M_PER_DEG * k, lat * M_PER_DEG]);
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  const tol2 = tol * tol;
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = xy[a];
    const dx = xy[b][0] - ax;
    const dy = xy[b][1] - ay;
    const len2 = dx * dx + dy * dy;
    let best = -1;
    let bestD = tol2;
    for (let i = a + 1; i < b; i++) {
      const px = xy[i][0] - ax;
      const py = xy[i][1] - ay;
      let d;
      if (len2 === 0) d = px * px + py * py;
      else {
        const t = Math.max(0, Math.min(1, (px * dx + py * dy) / len2));
        const ex = px - t * dx;
        const ey = py - t * dy;
        d = ex * ex + ey * ey;
      }
      if (d > bestD) { bestD = d; best = i; }
    }
    if (best >= 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  return points.filter((_, i) => keep[i]);
}

export function encode(points) {
  let out = '';
  let pLat = 0;
  let pLon = 0;
  const enc = (v) => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    while (x >= 0x20) { out += String.fromCharCode((0x20 | (x & 0x1f)) + 63); x >>= 5; }
    out += String.fromCharCode(x + 63);
  };
  for (const [lat, lon] of points) {
    const a = Math.round(lat * 1e5);
    const b = Math.round(lon * 1e5);
    enc(a - pLat);
    enc(b - pLon);
    pLat = a;
    pLon = b;
  }
  return out;
}

export function decode(str) {
  const pts = [];
  let i = 0;
  let lat = 0;
  let lon = 0;
  const next = () => {
    let r = 0;
    let s = 0;
    let b;
    do { b = str.charCodeAt(i++) - 63; r |= (b & 0x1f) << s; s += 5; } while (b >= 0x20);
    return r & 1 ? ~(r >> 1) : r >> 1;
  };
  while (i < str.length) { lat += next(); lon += next(); pts.push([lat / 1e5, lon / 1e5]); }
  return pts;
}

export const shapePath = (points, tol) => encode(simplify(points, tol));
