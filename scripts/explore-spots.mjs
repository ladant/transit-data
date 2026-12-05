// Místa částí uzlu pro mapu „Co pojede“. Uzel tabule spojuje zastávky, které k sobě patří, ale stojí jinde
// (Můstek: metro pod Můstkem, tramvaj na Václavském náměstí). Mapa dřív kreslila uzel jedním bodem, takže
// tramvajová zastávka neležela na trati linky 3. Každé místo teď dostane vlastní značku; klepnutí otevře tentýž uzel.
//
// Části se seskupí podle vlastního názvu (PID: „Václavské náměstí“ v uzlu Můstek), uvnitř názvu podle vzdálenosti
// (nástupiště do LINK_M od sebe = jedno místo); místa s různým názvem blíž než SAME_M splynou. Belgie názvy částí
// nemá, tam rozhoduje jen vzdálenost.
// Do dlaždice jde jako 6. položka zastávky: [[lat, lon, bity druhů, název]…], jen když jsou míst aspoň dvě a z obou
// něco jede (bity podle skutečných odjezdů z částí toho místa).
export const LINK_M = 150;
export const SAME_M = 60;

const meters = (a, b) => Math.hypot((a[0] - b[0]) * 111_200, (a[1] - b[1]) * 111_200 * Math.cos((a[0] * Math.PI) / 180));

// části uzlu -> místa [{ at: [lat, lon], name, ids: [gtfsId…], types: [druh…] }]
// merge = false: místa s různým názvem se neslučují ani blízko sebe (mapa v hledání: nádraží a autobusy před ním zvlášť)
export function spotsOf(node, { merge = true } = {}) {
  const groups = new Map(); // název -> části
  for (const part of node.s ?? []) {
    if (!Array.isArray(part.a) || !Number.isFinite(part.a[0])) continue;
    const name = part.n ?? node.n;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(part);
  }
  let spots = [];
  for (const [name, parts] of groups) {
    // jednoduché řetězení: část patří k místu, když je do LINK_M od kterékoli jeho části
    const clusters = [];
    for (const p of parts) {
      const hit = clusters.filter((c) => c.parts.some((q) => meters(q.a, p.a) <= LINK_M));
      const into = hit[0] ?? { name, parts: [] };
      if (!hit.length) clusters.push(into);
      into.parts.push(p);
      for (const other of hit.slice(1)) { into.parts.push(...other.parts); clusters.splice(clusters.indexOf(other), 1); }
    }
    spots.push(...clusters);
  }
  const center = (c) => [c.parts.reduce((s, p) => s + p.a[0], 0) / c.parts.length, c.parts.reduce((s, p) => s + p.a[1], 0) / c.parts.length];
  // různé názvy na stejném místě: jedno místo (název toho s víc nástupišti)
  for (let i = 0; merge && i < spots.length; i++) {
    for (let j = spots.length - 1; j > i; j--) {
      if (meters(center(spots[i]), center(spots[j])) <= SAME_M) {
        if (spots[j].parts.length > spots[i].parts.length) spots[i].name = spots[j].name;
        spots[i].parts.push(...spots[j].parts);
        spots.splice(j, 1);
      }
    }
  }
  spots = spots.map((c) => ({ at: center(c), name: c.name, ids: c.parts.flatMap((p) => p.g), types: [...new Set(c.parts.map((p) => p.t ?? 'bus'))] }));
  return spots;
}

// Místa uzlu pro aplikaci (node.x: vzdálenost, název v záhlaví podle polohy, body v mapě hledání):
// [[lat, lon, název, druhy („train,bus“)]…], jen když jsou aspoň dvě. Uzel spojuje i zastávky, které stojí jinde
// (Brugge: nádraží a autobusy De Lijn 130 m od něj, Etterbeek: vlak, STIB, De Lijn) – v mapě musí být každá vidět,
// ať nikdo nemyslí, že od vlaku autobus nejezdí. Druhy: bod autobusů u nádraží se nekreslí jako vlak.
export function placesOf(node) {
  const sp = spotsOf(node, { merge: false });
  if (sp.length < 2) return undefined;
  const r5 = (x) => Math.round(x * 1e5) / 1e5;
  return sp.map((s) => [r5(s.at[0]), r5(s.at[1]), s.name, s.types.join(',')]);
}

// Sběr při sestavení: mark(id zastávky, uzel, bit druhu) u každého odjezdu, field(uzel) = 6. položka dlaždice nebo undefined
export function createSpots() {
  const byNode = new Map(); // uzel -> { spots, index: Map(gtfsId -> i), bits: [] }
  const entry = (node) => {
    let e = byNode.get(node.id);
    if (!e) {
      const spots = spotsOf(node);
      const index = new Map();
      spots.forEach((s, i) => { for (const id of s.ids) index.set(id, i); });
      byNode.set(node.id, (e = { spots, index, bits: spots.map(() => 0) }));
    }
    return e;
  };
  return {
    mark(stopId, node, bit) {
      const e = entry(node);
      if (e.spots.length < 2) return;
      const i = e.index.get(stopId);
      if (i !== undefined) e.bits[i] |= bit;
    },
    field(node) {
      const e = byNode.get(node.id);
      if (!e || e.spots.length < 2) return undefined;
      const r5 = (x) => Math.round(x * 1e5) / 1e5;
      const out = e.spots.map((s, i) => [r5(s.at[0]), r5(s.at[1]), e.bits[i], s.name]).filter((x) => x[2]);
      return out.length > 1 ? out : undefined;
    },
  };
}
