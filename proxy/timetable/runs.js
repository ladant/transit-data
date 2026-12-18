// Živé polohy bratislavské MHD z mapy IDS BK (https://mapa.idsbk.sk/navigation/vehicles/nearby): neoficiální JSON bez ID spojů.
// Vůz má linku, konečnou, polohu, pořadí poslední zastávky a zpoždění v celých minutách. Přiřadí se na spoj z jízdního řádu:
// podle linky a konečné (index runs.json ze sestavení) a podle toho, kterým spojem to časově i místem vychází.
// Rozhraní ignoruje `radius` a vrací 100 nejbližších vozidel, proto se síť dotazuje mřížkou bodů (jako projekt idsbk-delay-tracker).
// Vozidla hlásí polohu asi po 2 minutách, takže se stahuje po 120 s a jen když se někdo na Slovensko ptá (lenivý feed).
export const runNorm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export const runKey = (line, dest) => `${runNorm(line)}|${runNorm(String(dest ?? '').split(',').pop())}`;

// Index ze sestavení: "linka|konečná" -> [[ID spoje, první odjezd s, poslední příjezd s, služba]] (jen zdroje, které mají živé polohy: prefix sk:ba: a sk:bk:)
export function runIndex(trips, routes, prefixes = ['sk:ba:', 'sk:bk:']) {
  const out = {};
  for (const bucket of trips ?? []) {
    for (const [id, rec] of Object.entries(bucket)) {
      if (!prefixes.some((p) => id.startsWith(p))) continue;
      const key = runKey(routes[rec[0]]?.[0], rec[1]);
      if (rec[4]?.length) (out[key] ??= []).push([id, rec[4][0][3], rec[4].at(-1)[2], rec[3]]);
    }
  }
  return out;
}

// Index vlaků podle čísla: "číslo" -> [[ID spoje, první odjezd s, poslední příjezd s, služba]] (spojování vlaků přes hranici, crossborder.js)
export function trainIndex(trips, routes) {
  const out = {};
  for (const bucket of trips ?? []) {
    for (const [id, rec] of Object.entries(bucket)) {
      if (routes[rec[0]]?.[1] !== 'train' || !rec[4]?.length) continue;
      const number = String(rec[2] ?? routes[rec[0]][0]).match(/(\d+)\s*$/)?.[1]?.replace(/^0+/, '');
      if (number) (out[number] ??= []).push([id, rec[4][0][3], rec[4].at(-1)[2], rec[3]]);
    }
  }
  return out;
}

const BBOX = [48.10, 48.24, 16.99, 17.21]; // celá síť: lat min/max, lon min/max
export const IDSBK_POINTS = (() => {
  const [la0, la1, lo0, lo1] = BBOX, rows = 5, cols = 5, pts = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) pts.push([Math.round((la0 + (la1 - la0) / rows * (r + 0.5)) * 1e5) / 1e5, Math.round((lo0 + (lo1 - lo0) / cols * (c + 0.5)) * 1e5) / 1e5]);
  return pts;
})();

export function parseIdsbk(json, at) {
  const out = [];
  for (const v of json?.vehicles ?? []) {
    const tt = v.timeTableTrip ?? {}, line = tt.timeTableLine ?? {};
    if (!line.line || !Number.isFinite(v.latitude) || !Number.isFinite(v.delayMinutes)) continue;
    out.push({ id: v.vehicleID, line: String(line.line), dest: tt.destinationStopName ?? tt.destination ?? '', order: v.lastStopOrder ?? null, lat: v.latitude, lon: v.longitude, at, delay: v.delayMinutes * 60 });
  }
  return out;
}

// Jeden průchod sítí: body po jednom s odstupem (šetrně ke cizímu serveru), vozidla bez duplicit.
export async function sweepIdsbk(f, doFetch, { now = Date.now, pause = (ms) => new Promise((r) => setTimeout(r, ms)), gap = 1000 } = {}) {
  const seen = new Map();
  for (const [lat, lon] of f.points ?? IDSBK_POINTS) {
    const res = await doFetch(`${f.url}?lat=${lat}&lng=${lon}&radius=5000`, { headers: { 'User-Agent': 'odjezdy/1', 'X-Requested-With': 'XMLHttpRequest', Referer: 'https://mapa.idsbk.sk/' }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    for (const v of parseIdsbk(await res.json(), now())) seen.set(v.id, v);
    await pause(gap);
  }
  return [...seen.values()];
}
