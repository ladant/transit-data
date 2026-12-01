// Seznam zastávek pro telefon z právě sestaveného jízdního řádu – pro regiony, které nemají vlastní seznam
// jako PID (scripts/build-stops.mjs). Formát je stejný, aplikace rozdíl nepozná:
//   { v:2, region, generatedAt, nodes: [{ id, n, o?, lat, lon, s: [{ g:[id], t, d:[směry], p?, a:[lat, lon] }] }], lines }
// Uzel = sloupky stejného názvu do MERGE_M od sebe napříč dopravci (nádraží SNCB a zastávka De Lijn před ním).
// ID uzlu je číslo z názvu a hrubé polohy, aby oblíbené zastávky přežily denní sestavení.

import { titleCase } from '../proxy/timetable/names.js';

const MERGE_M = 350;
const R = 6371000;
const dist = (a, b) => {
  const x = ((b[1] - a[1]) * Math.PI / 180) * Math.cos(((a[0] + b[0]) / 2) * Math.PI / 180);
  const y = (b[0] - a[0]) * Math.PI / 180;
  return Math.hypot(x, y) * R;
};

const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// De Lijn má u některých stanic nástupiště jen v názvu: „… perron 4“
const PLATFORM = /\s+(perron|quai)\s+(\w{1,3})$/i;

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

const top = (counts, n) => [...counts].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
const add = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);

// built = výsledek buildRegion; aliases = Map(název -> Set(překlady))
export function appStops({ meta, stops, nodes, aliases = new Map() }) {
  const info = new Map(); // id sloupku -> { types, heads }
  const lines = new Map();
  for (const node of nodes.values()) {
    for (const [ti, si, , , headsign] of node.rows) {
      const id = node.stops[si];
      const [, ri, head] = node.trips[ti];
      const [line, type] = meta.routes[ri];
      let e = info.get(id);
      if (!e) info.set(id, (e = { types: new Map(), heads: new Map() }));
      add(e.types, type);
      const to = titleCase(headsign ?? head ?? '');
      if (to) add(e.heads, to);
      let l = lines.get(line);
      if (!l) lines.set(line, (l = { t: type, d: new Map() }));
      if (to) add(l.d, to);
    }
  }

  const byName = new Map(); // normalizovaný název -> shluky
  // nádraží (vlak) první: dají uzlu název
  const ids = [...info.keys()].filter((id) => stops[id]?.[3] != null)
    .sort((a, b) => Number(info.get(b).types.has('train')) - Number(info.get(a).types.has('train')) || a.localeCompare(b));
  for (const id of ids) {
    const [rawName, platform, , lat, lon] = stops[id];
    const m = rawName.match(PLATFORM);
    const name = titleCase(m ? rawName.slice(0, m.index) : rawName);
    const key = norm(name) || id;
    let list = byName.get(key);
    if (!list) byName.set(key, (list = []));
    const at = [lat, lon];
    let c = list.find((x) => dist(x.at, at) <= MERGE_M);
    if (!c) list.push((c = { key, at, name, other: new Set(), s: [] }));
    for (const alt of aliases.get(rawName) ?? []) if (norm(alt) !== key) c.other.add(titleCase(alt));
    const e = info.get(id);
    const s = { g: [id], t: top(e.types, 1)[0], d: top(e.heads, 3), a: at };
    const p = platform ?? m?.[2];
    if (p) s.p = p;
    c.s.push(s);
  }

  const used = new Set();
  const out = [];
  const clusters = [...byName.values()].flat().sort((a, b) => a.key.localeCompare(b.key) || a.at[0] - b.at[0] || a.at[1] - b.at[1]);
  for (const c of clusters) {
    let id = 1_000_000_000 + (hash(`${c.key}|${c.at[0].toFixed(2)}|${c.at[1].toFixed(2)}`) % 1_000_000_000);
    while (used.has(id)) id++;
    used.add(id);
    const mean = (i) => Math.round((c.s.reduce((sum, s) => sum + s.a[i], 0) / c.s.length) * 1e5) / 1e5;
    c.s.sort((a, b) => String(a.p ?? '').localeCompare(String(b.p ?? ''), 'en', { numeric: true }) || a.g[0].localeCompare(b.g[0]));
    const node = { id, n: c.name, lat: mean(0), lon: mean(1), s: c.s };
    if (c.other.size) node.o = [...c.other];
    out.push(node);
  }
  return {
    v: 2,
    region: meta.region,
    generatedAt: meta.built,
    nodes: out,
    lines: [...lines].map(([n, l]) => [n, l.t, top(l.d, 2)]).sort((a, b) => a[0].localeCompare(b[0], 'cs', { numeric: true })),
  };
}
