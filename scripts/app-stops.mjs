// Seznam zastávek pro telefon z právě sestaveného jízdního řádu – pro regiony, které nemají vlastní seznam
// jako PID (scripts/build-stops.mjs). Formát je stejný, aplikace rozdíl nepozná:
//   { v:2, region, generatedAt, nodes: [{ id, n, o?, lat, lon, x?, s: [{ g:[id], t, d:[směry], p?, a:[lat, lon] }] }], lines }
//   x = místa uzlu (explore-spots.mjs placesOf), když stojí na víc místech
// Uzel = sloupky stejného názvu do MERGE_M od sebe napříč dopravci (nádraží SNCB a zastávka De Lijn před ním).
// ID uzlu je číslo z názvu a hrubé polohy, aby oblíbené zastávky přežily denní sestavení.

import { titleCase } from '../proxy/timetable/names.js';
import { placesOf } from './explore-spots.mjs';
import { lineScope, PLATFORM_SUFFIX } from '../proxy/format.js';

const MERGE_M = 350;
const MERGE_TOWN_M = 300; // název s obcí navíc: jen blízko sebe
const STATION_M = 250; // zastávka „…Station / Gare / Statie“ hned u nádraží patří k němu
const STATION_WORD = /(^| )(station|gare|statie|centraal station|sncb|nmbs)( |$)|station( |$)/;
const R = 6371000;
const dist = (a, b) => {
  const x = ((b[1] - a[1]) * Math.PI / 180) * Math.cos(((a[0] + b[0]) / 2) * Math.PI / 180);
  const y = (b[0] - a[0]) * Math.PI / 180;
  return Math.hypot(x, y) * R;
};

const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Bruselské obce (fr / nl): TEC a De Lijn je dávají do názvu („Ixelles Luxembourg“, „Elsene Triomf“), STIB a SNCB ne.
// V Bruselu je obec v názvu zbytečná (rozhodnuto 11. 12. podle zpětné vazby), zůstává jen jako hledané slovo (node.o).
const BRUSSELS_COMMUNES = ['anderlecht', 'auderghem', 'oudergem', 'berchem sainte agathe', 'sint agatha berchem', 'bruxelles', 'brussel', 'etterbeek', 'evere', 'forest', 'vorst', 'ganshoren', 'ixelles', 'elsene', 'jette', 'koekelberg', 'molenbeek saint jean', 'sint jans molenbeek', 'saint gilles', 'sint gillis', 'saint josse ten noode', 'sint joost ten node', 'schaerbeek', 'schaarbeek', 'uccle', 'ukkel', 'watermael boitsfort', 'watermaal bosvoorde', 'woluwe saint lambert', 'sint lambrechts woluwe', 'woluwe saint pierre', 'sint pieters woluwe'];
const BRUSSELS_BOX = { lat: [50.76, 50.92], lon: [4.24, 4.48] };
// zbytek po obci, který bez ní nic neříká („Brussel Zuid“, „Ixelles Gare“): obec se nechá
const NEEDS_COMMUNE = new Set(['zuid', 'noord', 'oost', 'west', 'midi', 'nord', 'sud', 'est', 'ouest', 'centraal', 'central', 'centrale', 'station', 'gare', 'airport', 'luchthaven', 'aeroport', 'centre', 'centrum', 'kerk', 'eglise', 'markt', 'place', 'plein', 'park', 'parc']);
export function withoutCommune(name, lat, lon) {
  if (lat < BRUSSELS_BOX.lat[0] || lat > BRUSSELS_BOX.lat[1] || lon < BRUSSELS_BOX.lon[0] || lon > BRUSSELS_BOX.lon[1]) return name;
  const tokens = [...name.matchAll(/[^\s-]+/g)];
  const key = norm(name);
  for (const c of BRUSSELS_COMMUNES) {
    if (!key.startsWith(`${c} `)) continue;
    const rest = tokens[c.split(' ').length]?.index !== undefined ? name.slice(tokens[c.split(' ').length].index) : '';
    if (norm(rest).length < 3 || NEEDS_COMMUNE.has(norm(rest))) return name;
    return rest;
  }
  return name;
}

// Slovensko (P42): autobus nebo MHD u nádraží se jmenuje jinak než vlak („Zvolen nákl.st.“ × „Zvolen, náklad.st.“, „Zvolen osob.st.“ × „Zvolen, AS“,
// „Bratislava hl.st.“ × „Hlavná stanica“). Názvy jsou tu už po norm(): bez diakritiky a teček.
const SK_STATION_M = 400; // o něco víc než MERGE_M: Žilina, Trstená a Banská Bystrica mají autobusovou stanici 365–373 m od nádraží
const SK_TURN_M = 100; // „rázcestie k žel.st.“ bývá daleko: jen když je opravdu u nádraží
const SK_RAIL = /(^| )(zel(ezn|eznicna)? (st|stanica|zast|zastavka|z)|zst|stn|(nakl|naklad|nakladna|os|osob|osobna|hlavna|mala) (st|stanica)|stanica)( |$)/;
const SK_BUS = /^(.+) (as|aut st|aut stanica|autobusova stanica)( (vystup|nastup|ul .+))?$/;
const SK_NO = /(^| )(zel|zeleznicne) (priecestie|zavory|prechod)( |$)|autobusova stanica|aut st/;
const SK_CITY = /^(hlavna|mala|zeleznicna) stanica$/; // MHD obec v názvu nemá
const SK_COMMON = new Set(['zel', 'zelezn', 'zeleznicna', 'stanica', 'zast', 'zastavka', 'zst', 'stn', 'razc', 'pri', 'proti', 'nad', 'pod', 'nakl', 'naklad', 'nakladna', 'osob', 'osobna', 'hlavna', 'mala']);
const sameWord = (a, b) => a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a) || (a.length >= 5 && a.slice(0, 5) === b.slice(0, 5))); // zkratky a skloňování
export function skStationMatch(key, trainKey, d) {
  if (d > SK_STATION_M || (/(^| )razc/.test(key) && d > SK_TURN_M)) return false;
  if (/(^| )nakl/.test(key) !== /(^| )nakl/.test(trainKey)) return false; // nákladní nádraží je jiné místo než osobní
  const at = trainKey.split(' ').filter((w) => !SK_COMMON.has(w));
  const bus = key.match(SK_BUS);
  if (bus) { const last = bus[1].split(' ').pop(); return at.some((w) => sameWord(w, last)); } // „Púchov, Continental AS“ je firma
  if (!SK_RAIL.test(key) || SK_NO.test(key)) return false;
  return SK_CITY.test(key) || key.split(' ').some((w) => !SK_COMMON.has(w) && at.some((x) => sameWord(x, w)));
}

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

const nodeId = (c) => 1_000_000_000 + (hash(`${c.key}|${c.at[0].toFixed(2)}|${c.at[1].toFixed(2)}`) % 1_000_000_000);
const top = (counts, n) => [...counts].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
const add = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);

// built = výsledek buildRegion; aliases = Map(název -> Set(překlady))
// tidy: false = názvy nechat, jak jsou (Česko: „ČSAD“, „MHD“ by se jinak změnily na „Čsad“)
export function appStops({ meta, stops, nodes, aliases = new Map(), nlNames = new Map(), tidy = true }) {
  const tc = tidy ? titleCase : (x) => x;
  const info = new Map(); // id sloupku -> { types, heads, lines }
  const lines = new Map();
  for (const node of nodes.values()) {
    for (const [ti, si, , , headsign] of node.rows) {
      const id = node.stops[si];
      const [, ri, head] = node.trips[ti];
      const [line, type] = meta.routes[ri];
      let e = info.get(id);
      if (!e) info.set(id, (e = { types: new Map(), heads: new Map(), lines: new Map() }));
      add(e.lines, String(line));
      add(e.types, type);
      const to = tc(headsign ?? head ?? '');
      if (to) add(e.heads, to);
      // čí linka to je (celý rozsah skryté linky, jen když se liší od regionu dat)
      const scope = lineScope(id, node.trips[ti][0]);
      const op = scope !== meta.region ? scope : null;
      const lineKey = `${op ?? ''}|${line}`;
      let l = lines.get(lineKey);
      if (!l) lines.set(lineKey, (l = { n: line, t: type, op, d: new Map(), towns: new Map() }));
      // obec linky (ČR: začátek názvu zastávky před čárkou) – podle ní se pozná, čí „1“ to je, a dá se hledat „1 brno“
      const name = stops[id]?.[0] ?? '';
      if (op?.startsWith('cz:') && name.includes(',')) add(l.towns, name.slice(0, name.indexOf(',')));
      if (to) add(l.d, to);
    }
  }

  const byName = new Map(); // normalizovaný název -> shluky
  // nádraží (vlak) první: dají uzlu název
  const ids = [...info.keys()].filter((id) => stops[id]?.[3] != null)
    .sort((a, b) => Number(info.get(b).types.has('train')) - Number(info.get(a).types.has('train')) || a.localeCompare(b));
  for (const id of ids) {
    const [rawName, platform, , lat, lon] = stops[id];
    const m = rawName.match(PLATFORM_SUFFIX);
    let name = tc(m ? rawName.slice(0, m.index) : rawName).replace(/\s+(mivb\/stib|stib\/mivb)$/i, ''); // De Lijn: „Anderlecht Eloy Mivb/Stib“ = zastávka STIB
    let stripped = null;
    if (!info.get(id).types.has('train')) {
      const short = withoutCommune(name, lat, lon);
      if (short !== name) { stripped = name; name = short; }
    }
    const key = norm(name) || id;
    let list = byName.get(key);
    if (!list) byName.set(key, (list = []));
    const at = [lat, lon];
    let c = list.find((x) => dist(x.at, at) <= MERGE_M);
    if (!c) list.push((c = { key, at, name, other: new Set(), s: [], lines: new Map() }));
    for (const alt of aliases.get(rawName) ?? []) if (norm(alt) !== key) c.other.add(tc(alt));
    const nl = nlNames.has(rawName) ? tc(nlNames.get(rawName)) : null;
    if (nl && norm(nl) !== key && !c.nl) c.nl = nl; // první zastávka s překladem dá nizozemský název uzlu
    if (stripped) c.other.add(stripped); // „Ixelles Luxembourg“ se dál najde hledáním
    const e = info.get(id);
    const s = { g: [id], t: top(e.types, 1)[0], d: top(e.heads, 3), a: at };
    for (const [ln, n] of e.lines) c.lines.set(ln, (c.lines.get(ln) ?? 0) + n);
    const p = platform ?? m?.[1];
    if (p) s.p = p;
    c.s.push(s);
  }

  // De Lijn (a TEC) mají v názvu obec: „Brussel De Brouckère“ patří k „De Brouckere“, když stojí těsně vedle
  for (const [key, list] of byName) {
    const words = key.split(' ');
    for (let cut = 1; cut < words.length && cut <= 2; cut++) {
      const rest = words.slice(cut).join(' ');
      if (rest.length < 6) break;
      const targets = byName.get(rest);
      if (!targets) continue;
      for (const c of [...list]) {
        const to = targets.find((x) => dist(x.at, c.at) <= MERGE_TOWN_M);
        if (!to) continue;
        for (const s of c.s) s.n ??= c.name;
        to.s.push(...c.s);
        for (const [ln, n] of c.lines) to.lines.set(ln, (to.lines.get(ln) ?? 0) + n);
        to.other.add(c.name);
        for (const alt of c.other) to.other.add(alt);
        list.splice(list.indexOf(c), 1);
      }
      break;
    }
  }

  // MHD před nádražím se jmenuje jinak než stanice („Namur Gare“, „Gare du Midi“, „Antwerpen Centraal Station“)
  const sk = meta.region === 'sk';
  const all = [...byName.values()];
  const trains = all.flat().filter((c) => c.s.some((s) => s.t === 'train'));
  for (const list of all) {
    for (const c of [...list]) {
      if (c.s.some((s) => s.t === 'train') || (!sk && !STATION_WORD.test(c.key))) continue;
      let best = null;
      for (const t of trains) {
        const d = sk ? Math.min(...t.s.filter((s) => s.t === 'train').flatMap((s) => c.s.map((o) => dist(s.a, o.a)))) : Math.min(...t.s.map((s) => dist(s.a, c.at))); // k nejbližšímu nástupišti
        if ((sk ? skStationMatch(c.key, t.key, d) : d <= STATION_M) && (!best || d < best.d)) best = { t, d };
      }
      if (!best) continue;
      for (const s of c.s) s.n ??= c.name;
      best.t.s.push(...c.s);
      for (const [ln, n] of c.lines) best.t.lines.set(ln, (best.t.lines.get(ln) ?? 0) + n);
      best.t.other.add(c.name);
      for (const alt of c.other) best.t.other.add(alt);
      if (sk) (best.t.was ??= []).push(nodeId(c));
      list.splice(list.indexOf(c), 1);
    }
  }

  const used = new Set();
  const out = [];
  const clusters = [...byName.values()].flat().sort((a, b) => a.key.localeCompare(b.key) || a.at[0] - b.at[0] || a.at[1] - b.at[1]);
  for (const c of clusters) {
    let id = nodeId(c);
    while (used.has(id)) id++;
    used.add(id);
    const mean = (i) => Math.round((c.s.reduce((sum, s) => sum + s.a[i], 0) / c.s.length) * 1e5) / 1e5;
    c.s.sort((a, b) => String(a.p ?? '').localeCompare(String(b.p ?? ''), 'en', { numeric: true }) || a.g[0].localeCompare(b.g[0]));
    const node = { id, n: c.name, lat: mean(0), lon: mean(1), s: c.s };
    if (c.other.size) node.o = [...c.other];
    if (c.nl) node.nl = c.nl; // název v nizozemštině (n je francouzsky): aplikace v nizozemštině ukáže ten
    if (c.was) node.was = c.was; // čísla uzlů, které se sem přidaly: oblíbené a odkazy na ně dál platí
    if (c.lines.size) node.l = top(c.lines, 8);
    const x = placesOf(node); // místa uzlu, která stojí jinde (nádraží a autobusy před ním)
    if (x) node.x = x;
    out.push(node);
  }
  return {
    v: 2,
    region: meta.region,
    generatedAt: meta.built,
    nodes: out,
    // [linka, druh, konečné, čí?, obec?]: dopravce (Belgie), licence CIS / systém / „pid“ (Česko)
    lines: [...lines.values()].map((l) => [l.n, l.t, top(l.d, 2), ...(l.op ? [l.op] : []), ...(l.towns.size ? [top(l.towns, 1)[0]] : [])]).sort((a, b) => a[0].localeCompare(b[0], 'cs', { numeric: true }) || String(a[3]).localeCompare(String(b[3]))),
  };
}

// Sloučený region (PID + zbytek ČR): seznam PID zůstává, jak je (stejná čísla uzlů, obce a názvy – jinak by lidem zmizely oblíbené
// zastávky). Sloupky, které v něm nejsou, se připojí k uzlu PID, se kterým je sestavení spojilo, nebo k uzlu PID stejného
// názvu do BASE_M; ostatní zůstanou jako nové uzly.
const BASE_M = 300;
export function mergeBase(list, base) {
  const nodes = base.nodes.map((n) => ({ ...n, s: [...n.s] }));
  const owner = new Map(); // id sloupku -> uzel PID
  const byName = new Map();
  for (const n of nodes) {
    for (const s of n.s) for (const g of s.g) owner.set(g, n);
    const key = norm(n.n);
    (byName.get(key) ?? byName.set(key, []).get(key)).push(n);
  }
  const used = new Set(nodes.map((n) => n.id));
  const touched = new Set();
  const added = [];
  for (const node of list.nodes) {
    const rest = node.s.filter((s) => !s.g.some((g) => owner.has(g)));
    if (!rest.length) continue;
    const shared = new Map();
    for (const s of node.s) for (const g of s.g) { const o = owner.get(g); if (o) add(shared, o); }
    let to = top(shared, 1)[0]
      ?? (byName.get(norm(node.n)) ?? []).find((n) => dist([n.lat, n.lon], [node.lat, node.lon]) <= BASE_M);
    if (!to) {
      let id = node.id;
      while (used.has(id)) id++;
      used.add(id);
      added.push({ ...node, id, s: rest });
      continue;
    }
    to.s.push(...rest.map((s) => (node.n === to.n || s.n ? s : { ...s, n: node.n })));
    if (node.l) to.l = [...new Set([...(to.l ?? []), ...node.l])].slice(0, 8);
    const alt = [...(to.o ?? []), ...(node.o ?? []), ...(norm(node.n) === norm(to.n) ? [] : [node.n])];
    if (alt.length) to.o = [...new Set(alt)];
    touched.add(to);
  }
  for (const n of touched) { const x = placesOf(n); if (x) n.x = x; else delete n.x; }
  const has = new Set(base.lines.map((l) => `${l[0]}|${l[1]}`));
  const lines = [...base.lines, ...list.lines.filter((l) => l[3] !== 'pid' || !has.has(`${l[0]}|${l[1]}`))]
    .sort((a, b) => a[0].localeCompare(b[0], 'cs', { numeric: true }));
  return { ...list, nodes: [...nodes, ...added], lines };
}

// Česko (P57): zastávka, která se jmenuje jako nádraží nebo terminál a stojí u nástupiště vlaku, patří do uzlu stanice („Jihlava, Městské nádraží“
// × „Jihlava město“, „Havlíčkův Brod, Dopravní terminál“). Obecné pravidlo, žádný seznam měst; návrh a čísla v docs/NAZVY.md.
// Až po mergeBase: uzel ze seznamu PID nezaniká (číslo drží oblíbené a odkazy). Když je u nádraží, které PID nemá (Litoměřice město × Litoměřice,aut.nádr., P65), připojí se
// nádraží k němu a dá mu jméno; dva uzly PID se nespojují nikdy (ty si skládá PID sama, Praha se nemění).
const CZ_STATION_M = 360; // rozhodl uživatel 29. 12.: Brno, Hlavní nádraží (viz i stejné jméno níže)
const CZ_NEAR_M = 100; // rozcestí, „u nádraží“, „pod žel.st.“: jen když je opravdu u nádraží
const CZ_STATION = /(^| )(nadr|nadrazi|(zel|zeleznicni) (st|stan|stanice|zast|zastavka|nadr|nadrazi)|hl n|hln|zst|zast cd|cd|autobusove (st|stanoviste|nadrazi)|aut (nadr|st|stan|nadrazi)|terminal|dopravni uzel)( |$)|autobusoveho nadrazi/;
const CZ_NO = /(^| )(uhelne|prejezd|zavory|nadrazni|nakl|nakladove|nakladni|podjezd|podchod|zadni|stare nadrazi)( |$)/;
const CZ_BESIDE = /(^| )(rozc|odb|sidl)( |$)|(^| )(u|k|ke|pod|nad|za|naproti) (\S+ )?(nadr|nadrazi|zel|zeleznicni|aut|autobusoveho|terminalu)( |$)/;
const CZ_COMMON = /^(nadrazi|hlavni|stanice|zastavka|zeleznicni|autobusove|terminal|mesto|praha)$/;
const CZ_RAIL = /(^| )(zel|zeleznicni) (st|stanice|zast|zastavka)( |$)/;
const CZ_BUS = /(^| )(autobusove|aut) (nadr|nadrazi|st|stan|stanice|stanoviste)( |$)/;
export function czStationMatch(name, d) {
  const key = norm(name);
  const spot = norm(name.split(',').at(-1)); // „Bílovice nad Svitavou, žel. stanice“ není zastávka nad nádražím
  return CZ_STATION.test(key) && !CZ_NO.test(key) && d <= (CZ_BESIDE.test(spot) ? CZ_NEAR_M : CZ_STATION_M);
}
export function joinStations(list, base = new Set()) {
  const isTrain = (n) => n.s.some((s) => s.t === 'train');
  const rails = (n) => n.s.filter((s) => s.t === 'train').map((s) => s.a);
  const grid = new Map(); // čtverec ~1 km -> [[uzel, místo nástupiště]]
  const cell = (a, i = 0, j = 0) => `${Math.round(a[0] * 100) + i}|${Math.round(a[1] * 100) + j}`;
  for (const n of list.nodes) for (const a of isTrain(n) ? rails(n) : []) (grid.get(cell(a)) ?? grid.set(cell(a), []).get(cell(a))).push([n, a]);
  const nearest = (n, ok, from = n.s) => {
    let best = null;
    for (const s of from) for (let i = -1; i < 2; i++) for (let j = -1; j < 2; j++) for (const [was, a] of grid.get(cell(s.a, i, j)) ?? []) {
      let t = was; // nástupiště už patří uzlu, ke kterému se nádraží připojilo (Liberec: tramvaje před nádražím, 1. 1. 2027)
      while (gone.has(t)) t = gone.get(t);
      const d = t !== n && ok(t) ? dist(s.a, a) : Infinity;
      if (d <= CZ_STATION_M && !(best?.d <= d)) best = { t, d };
    }
    return best;
  };
  const nearestRail = (n, ok) => nearest(n, ok, n.s.filter((s) => s.t === 'train'));
  const gone = new Map(), touched = new Set();
  const join = (n, to) => {
    to.s.push(...n.s.map((s) => (s.n || n.n === to.n ? s : { ...s, n: n.n })));
    if (n.l) to.l = [...new Set([...(to.l ?? []), ...n.l])].slice(0, 8);
    to.o = [...new Set([...(to.o ?? []), ...(n.o ?? []), ...(norm(n.n) === norm(to.n) ? [] : [n.n])])];
    to.was = [...(to.was ?? []), n.id, ...(n.was ?? [])]; // oblíbené a odkazy na staré číslo dál platí
    gone.set(n, to);
    touched.add(to);
  };
  // táž stanice dvakrát (IDS JMK „Vyškov, železniční stanice“ × CZPTT „Vyškov na Moravě“): dřív než autobusy, ať mají jen jednu
  const word = (n) => norm(n.n).split(' ')[0].slice(0, 5);
  const long = (n) => norm(n.n).split(' ').filter((w) => w.length > 4 && !CZ_COMMON.test(w));
  const alike = (t, n) => word(t) === word(n) || long(n).some((w) => norm(t.n).split(' ').some((v) => v.startsWith(w)));
  for (const n of list.nodes) {
    // i „Břeclav, autobusové nádraží“: IDS JMK má pod ním také vlaky, stanice CZPTT „Břeclav“ stojí vedle (P65)
    const rail = CZ_RAIL.test(norm(n.n));
    // i když tam má jen vlaky (Náměšť nad Oslavou, P66): autobusové nádraží samo stanicí není
    if (base.has(n.id) || gone.has(n) || !isTrain(n) || !(rail || (CZ_STATION.test(norm(n.n)) && (n.s.some((s) => s.t !== 'train') || CZ_BUS.test(norm(n.n)))))) continue;
    const to = nearest(n, (t) => !(rail ? CZ_RAIL : CZ_STATION).test(norm(t.n)) && !CZ_NO.test(norm(t.n)) && alike(t, n));
    if (to && (rail || czStationMatch(n.n, to.d))) join(n, to.t);
  }
  // Táž stanice podle dvou zdrojů, každý ji píše jinak (P66: „Nymburk,hl.nádr.“ × „Nymburk hlavní nádraží“, „Jindřichův Hradec“ × „…-JHMD“): kolej u koleje
  // a podobné jméno. Přednost má uzel PID, jinak ten s víc nástupišti. Dva uzly PID se nespojují.
  const posts = (n) => n.s.filter((s) => s.t === 'train').length;
  const stations = list.nodes.filter((n) => isTrain(n) && !base.has(n.id)).sort((a, b) => posts(a) - posts(b));
  for (const n of stations) {
    if (gone.has(n) || CZ_NO.test(norm(n.n))) continue;
    const to = nearestRail(n, (t) => isTrain(t) && !CZ_NO.test(norm(t.n)) && alike(t, n) && (base.has(t.id) || posts(t) >= posts(n)));
    if (to && to.d <= CZ_NEAR_M) join(n, to.t);
  }
  // nádraží, které PID nemá, k zastávce PID před ním
  for (const n of list.nodes) {
    if (!base.has(n.id) || isTrain(n) || !CZ_STATION.test(norm(n.n))) continue;
    const to = nearest(n, (t) => !base.has(t.id));
    if (!to || !czStationMatch(n.n, to.d) || CZ_NO.test(norm(to.t.n)) || !alike(to.t, n)) continue;
    for (const s of n.s) s.n ??= n.n;
    const old = n.n;
    n.n = to.t.n;
    join(to.t, n);
    n.o = [...new Set([...(n.o ?? []), old])];
  }
  for (const n of list.nodes) {
    if (base.has(n.id) || gone.has(n) || isTrain(n) || !CZ_STATION.test(norm(n.n))) continue;
    const to = nearest(n, () => true);
    if (to && czStationMatch(n.n, to.d)) join(n, to.t);
  }
  // úplně stejné jméno (Brno, Hlavní nádraží, zastávka 12: od vlaku 394 m, od ostatních zastávek téhož nádraží 166 m): měří se ke kterékoli zastávce stanice
  const named = new Map();
  for (const n of list.nodes) if (isTrain(n) && !gone.has(n) && CZ_STATION.test(norm(n.n))) (named.get(norm(n.n)) ?? named.set(norm(n.n), []).get(norm(n.n))).push(n);
  for (const n of list.nodes) {
    if (base.has(n.id) || gone.has(n) || isTrain(n)) continue;
    const to = (named.get(norm(n.n)) ?? []).find((t) => t.s.some((a) => n.s.some((b) => dist(a.a, b.a) <= CZ_STATION_M)));
    if (to) join(n, to);
  }
  for (const n of touched) { const x = placesOf(n); if (x) n.x = x; else delete n.x; }
  return { ...list, nodes: list.nodes.filter((n) => !gone.has(n)) };
}

// Letiště Praha stálo ve třech položkách a dvě z nich aplikace dávala do Kněževsi (zkouška 14. 12.): terminály se najdou
// i pod jménem letiště a autobusová zastávka z CIS JŘ se stejným místem se přidá k Terminálu 1.
const SAME_PLACE = [{ nodes: ['Terminál 1', 'Terminál 2'], also: 'Letiště Václava Havla', extra: 'Praha, Letiště Václava Havla', at: [50.106, 14.268] }];

// Doplní obec ze seznamu PID (jízdní řád ji nenese, aplikace by ji hádala podle nejbližší vsi) a spojí známá místa.
export function fixPlaces(list, pid) {
  const town = new Map();
  for (const n of pid?.nodes ?? []) if (n.m) for (const s of n.s) for (const g of s.g) town.set(g, n.m);
  for (const n of list.nodes) {
    const m = n.m ?? n.s.flatMap((s) => s.g).map((g) => town.get(g)).find(Boolean);
    if (m) n.m = m;
  }
  for (const p of SAME_PLACE) {
    const near = (n) => dist([n.lat, n.lon], p.at) <= 500;
    const main = p.nodes.map((name) => list.nodes.find((n) => n.n === name && near(n))).filter(Boolean);
    if (!main.length) continue;
    for (const n of main) n.o = [...new Set([...(n.o ?? []), p.also])];
    const i = list.nodes.findIndex((n) => n.n === p.extra && near(n));
    if (i >= 0) main[0].s.push(...list.nodes.splice(i, 1)[0].s);
  }
  return list;
}
