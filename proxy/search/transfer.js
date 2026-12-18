// Nejkratší přestup: co řekne dopravce, jinak odhad podle druhu dopravy, velikosti stanice a vzdálenosti.
// Odhady se ladí zkoušením; tabulka je v docs/HLEDANI.md.

export function distM(a, b) {
  const kx = 111_320 * Math.cos(a.lat * Math.PI / 180);
  return Math.hypot((a.lat - b.lat) * 111_320, (a.lon - b.lon) * kx);
}

// Běžná chůze 1,2 m/s (4,3 km/h) po chodnících a minuta na zorientování a nástup. Dřív 1 m/s, dokud se měřilo vzdušnou
// čarou a pomalost kryla zacházku; s délkami po chodnících by se počítala dvakrát.
export const WALK_SPEED = 1.2;
export const WALK_BASE = 60;
// base: u přestupu mezi sloupky téže stanice se pevná minuta nepřidává (jsou u sebe, nikdo se nemusí zorientovat; Palmovka 3 → 8, 18. 12.)
export const walkSecs = (m, base = WALK_BASE) => Math.round(base + (Number.isFinite(m) ? m / WALK_SPEED : 0));

// přestup na téže zastávce: vlakové stanice podle počtu nástupišť (dlouhé podchody), ostatní 2 min (zpoždění v provozu)
export const defaultChange = (train, platforms) => (!train ? 120 : platforms >= 20 ? 360 : platforms >= 10 ? 300 : 240);

// Zastávky bez stanice (PID) spojuje jen jméno, a to se v různých obcích opakuje: jedna stanice jen do `maxM` od sebe.
export function nameGroups(stops, maxM = 400) {
  const byName = new Map();
  stops.forEach((s, i) => (byName.get(s.name) ?? byName.set(s.name, []).get(s.name)).push(i));
  const out = new Array(stops.length);
  for (const [name, list] of byName) {
    let k = 0;
    for (const first of list) {
      if (out[first] !== undefined) continue;
      const key = `n:${name}#${k++}`;
      const queue = [first];
      out[first] = key;
      for (let q = 0; q < queue.length; q++) for (const j of list) {
        if (out[j] === undefined && distM(stops[queue[q]], stops[j]) <= maxM) { out[j] = key; queue.push(j); }
      }
    }
  }
  return out;
}

// Řádky transfers.txt jednoho zdroje. Řádek bez spoje platí pro stanici; řádky po spojích (JMK, SNCB) slouží jako
// hodnota dvojice zastávek, jen když pro stanici obecná není (vezme se nejkratší nenulová). Nulové a záruky
// návaznosti (PID typ 1) čas neurčují, jen říkají, že se tam přestupovat dá.
export function readTransfers(rows, { stops, stopIdx, official, links }) {
  const link = (a, b, sec) => {
    const key = `${a} ${b}`, old = links.get(key);
    if (old === undefined || (sec && (!old || sec < old))) links.set(key, sec);
  };
  const byNode = new Map();
  for (const i of stopIdx.values()) (byNode.get(stops[i].node) ?? byNode.set(stops[i].node, []).get(stops[i].node)).push(i);
  const pairs = [];
  for (const t of rows) {
    if (t.transfer_type === '3' || t.transfer_type === '4' || t.transfer_type === '5') continue;
    const a = stopIdx.get(t.from_stop_id), b = stopIdx.get(t.to_stop_id);
    if (a === undefined || b === undefined) continue;
    const sec = t.transfer_type === '2' ? +t.min_transfer_time || 0 : 0;
    const na = stops[a].node, nb = stops[b].node;
    if (t.from_trip_id || t.to_trip_id || t.from_route_id || t.to_route_id) pairs.push({ a, b, sec });
    else if (na === nb) { if (sec) official.node.set(na, sec); }
    else for (const x of byNode.get(na)) for (const y of byNode.get(nb)) link(x, y, sec);
  }
  for (const { a, b, sec } of pairs) {
    if (official.node.has(stops[a].node) && stops[a].node === stops[b].node) continue;
    if (a !== b) link(a, b, sec);
    else if (sec) official.stop.set(a, Math.min(sec, official.stop.get(a) ?? sec));
  }
}
