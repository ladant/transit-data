// Minimální dekodér GTFS Realtime (protobuf) jen pro pole, která potřebujeme: zpoždění spojů po zastávkách,
// zrušené spoje a polohu vozu u zastávky. Bez knihoven: rychlé (běží každých 15–30 s nad 1–3 MB)
// a funguje v Node i ve Workers.
// Struktura (gtfs-realtime.proto): FeedMessage{1 header, 2 entity*}; FeedEntity{1 id, 3 trip_update, 4 vehicle};
// TripUpdate{1 trip, 2 stop_time_update*, 4 timestamp, 5 delay}; TripDescriptor{1 trip_id, 2 start_time,
// 3 start_date, 4 schedule_relationship}; StopTimeUpdate{1 stop_sequence, 2 arrival, 3 departure, 4 stop_id,
// 5 schedule_relationship}; StopTimeEvent{1 delay, 2 time}; VehiclePosition{1 trip, 2 position, 3 current_stop_sequence,
// 4 current_status, 5 timestamp, 7 stop_id, 8 vehicle}; VehicleDescriptor{4 wheelchair_accessible, 1003 rozšíření PID: text JSON s klimatizací}; Position{1 latitude, 2 longitude}; FeedHeader{3 timestamp}.

const td = new TextDecoder();

class Reader {
  constructor(buf, start = 0, end = buf.length) { this.b = buf; this.p = start; this.end = end; }
  more() { return this.p < this.end; }
  // spodních 32 bitů (stačí: časy v s do r. 2106, int32 zpoždění; záporné int32 je 10bajtový varint)
  varint() {
    let x = 0;
    let s = 0;
    for (;;) {
      const c = this.b[this.p++];
      if (s < 32) x |= (c & 0x7f) << s;
      if (c < 0x80) break;
      if (c === undefined) throw new Error('protobuf: useknutá data'); // jinak nekonečná smyčka a stojí celý server
      s += 7;
    }
    return x >>> 0;
  }
  // celé číslo do 2^53 (konec platnosti hlášení „navždy“ bývá rok 2200 = víc než 32 bitů)
  varintBig() {
    let x = 0;
    let m = 1;
    for (;;) {
      const c = this.b[this.p++];
      x += (c & 0x7f) * m;
      if (c < 0x80) break;
      if (c === undefined) throw new Error('protobuf: useknutá data');
      m *= 128;
    }
    return x;
  }
  tag() { const t = this.varint(); return [Math.floor(t / 8), t & 7]; }
  bytes() { const n = this.varint(); const s = this.p; this.p += n; return [s, this.p]; }
  str() { const [s, e] = this.bytes(); return td.decode(this.b.subarray(s, e)); }
  float() { const v = new DataView(this.b.buffer, this.b.byteOffset + this.p, 4).getFloat32(0, true); this.p += 4; return v; }
  skip(w) {
    if (w === 0) this.varint();
    else if (w === 1) this.p += 8;
    else if (w === 2) this.bytes();
    else if (w === 5) this.p += 4;
    else throw new Error(`protobuf: typ ${w}`);
  }
  sub(fn) { const [s, e] = this.bytes(); return fn(new Reader(this.b, s, e)); }
}

const int32 = (x) => x | 0;
let wantStopIds = false; // decodeFeed(buf, { stopIds: true }) – stop_id u zastávek (změna nástupiště); jinak se přeskočí

function tripDescriptor(r) {
  const t = { tripId: null, startDate: null, canceled: false };
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) t.tripId = r.str();
    else if (f === 3 && w === 2) t.startDate = r.str();
    else if (f === 4 && w === 0) t.canceled = r.varint() === 3; // CANCELED
    else r.skip(w);
  }
  return t;
}

// { delay (s) | null, time (s od 1970) | null } – některé feedy (Belgie) mají jen jedno z nich
function stopTimeEvent(r) {
  const e = { delay: null, time: null };
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 0) e.delay = int32(r.varint());
    else if (f === 2 && w === 0) e.time = r.varint();
    else r.skip(w);
  }
  return e;
}

function stopTimeUpdate(r) {
  const u = { seq: null, arr: null, dep: null, arrTime: null, depTime: null, skipped: false, stopId: null };
  let assigned = null;
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 0) u.seq = r.varint();
    else if (f === 2 && w === 2) { const e = r.sub(stopTimeEvent); u.arr = e.delay; u.arrTime = e.time; }
    else if (f === 3 && w === 2) { const e = r.sub(stopTimeEvent); u.dep = e.delay; u.depTime = e.time; }
    else if (f === 4 && w === 2 && wantStopIds) u.stopId = r.str();
    else if (f === 5 && w === 0) u.skipped = r.varint() === 1; // SKIPPED
    else if (f === 6 && w === 2) assigned = r.sub(stopTimeProperties) ?? assigned;
    else r.skip(w);
  }
  // assigned_stop_id = skutečné nástupiště / kolej, když se liší od řádu. Čte se u každého feedu bez nastavení
  // (posílá se jen u změn, paměť nezatíží) a má přednost před stop_id; zastávky se s řádem párují podle seq.
  if (assigned) u.stopId = assigned;
  return u;
}

// StopTimeProperties (GTFS-RT): 1 = assigned_stop_id
function stopTimeProperties(r) {
  let id = null;
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) id = r.str();
    else r.skip(w);
  }
  return id;
}

function tripUpdate(r) {
  const tu = { trip: null, stops: [], delay: null, timestamp: null };
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) tu.trip = r.sub(tripDescriptor);
    else if (f === 2 && w === 2) tu.stops.push(r.sub(stopTimeUpdate));
    else if (f === 4 && w === 0) tu.timestamp = r.varint();
    else if (f === 5 && w === 0) tu.delay = int32(r.varint());
    else r.skip(w);
  }
  return tu;
}

function position(r) {
  const p = { lat: null, lon: null };
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 5) p.lat = r.float();
    else if (f === 2 && w === 5) p.lon = r.float();
    else r.skip(w);
  }
  return p;
}

// Vůz, který opravdu jede: nízkopodlažní (GTFS-RT 2 ano, 3 ne -> 1 / 2 jako v řádu) a klimatizace (jen PID, v rozšíření jako JSON)
function vehicleDescriptor(r) {
  const v = {};
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 4 && w === 0) { const x = r.varint(); if (x === 2 || x === 3) v.wc = x - 1; }
    else if (f === 1003 && w === 2) {
      r.sub((e) => { while (e.more()) { const [g, x] = e.tag(); if (g === 2 && x === 2) { const m = /"airConditioned":(true|false)/.exec(e.str()); if (m) v.ac = m[1] === 'true'; } else e.skip(x); } });
    } else r.skip(w);
  }
  return v;
}

function vehiclePosition(r) {
  const v = { trip: null, seq: null, status: 2, timestamp: null, stopId: null, lat: null, lon: null };
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) v.trip = r.sub(tripDescriptor);
    else if (f === 2 && w === 2) Object.assign(v, r.sub(position));
    else if (f === 3 && w === 0) v.seq = r.varint();
    else if (f === 4 && w === 0) v.status = r.varint(); // 0 INCOMING_AT, 1 STOPPED_AT, 2 IN_TRANSIT_TO
    else if (f === 5 && w === 0) v.timestamp = r.varint();
    else if (f === 7 && w === 2) v.stopId = r.str();
    else if (f === 8 && w === 2) Object.assign(v, r.sub(vehicleDescriptor));
    else r.skip(w);
  }
  return v;
}

function header(r) {
  let timestamp = null;
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 3 && w === 0) timestamp = r.varint();
    else r.skip(w);
  }
  return timestamp;
}

// buf: Uint8Array -> { timestamp (s), tripUpdates: [...], vehicles: [...] }
export function decodeFeed(buf, { stopIds = false } = {}) {
  const out = { timestamp: null, tripUpdates: [], vehicles: [] };
  const r = new Reader(buf);
  while (r.more()) decodeTop(r, out, stopIds);
  return out;
}

// Totéž po kouscích: každých ~`sliceMs` ms pustí ke slovu ostatní práci (dotazy aplikace). Na malém serveru
// (Oracle, 1/8 jádra) trvá dekódování feedu PID 100–300 ms a celou dobu by server neodpovídal (5. 12.).
export async function decodeFeedAsync(buf, { stopIds = false, sliceMs = 8 } = {}) {
  const out = { timestamp: null, tripUpdates: [], vehicles: [] };
  const r = new Reader(buf);
  let t0 = performance.now();
  while (r.more()) {
    decodeTop(r, out, stopIds);
    if (performance.now() - t0 > sliceMs) { await pause(); t0 = performance.now(); }
  }
  return out;
}

// jen čas hlavičky feedu (s), bez dekódování zbytku: stejný čas = stejná data, není co zpracovávat
export function feedTimestamp(buf) {
  const r = new Reader(buf);
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) return r.sub(header);
    r.skip(w);
    return null; // hlavička bývá první; jinak se nehledá
  }
  return null;
}

export const pause = () => new Promise((res) => setTimeout(res, 0));

// ---- Hlášení (Service Alerts) ----
// Alert{1 active_period*{1 start, 2 end}, 5 informed_entity*, 6 cause, 7 effect, 10 header_text, 11 description_text};
// EntitySelector{1 agency_id, 2 route_id, 3 route_type, 4 trip{1 trip_id}, 5 stop_id}; TranslatedString{1 translation*{1 text, 2 language}}.
// Texty se ukládají se zkrácením (jen pro zobrazení); hlášení TEC jich má přes 2000 a vybírá se z nich podle linky.
const TEXT_MAX = 600;
function translated(r) {
  const out = {};
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) {
      r.sub((q) => {
        let text = '';
        let lang = '';
        while (q.more()) {
          const [g, x] = q.tag();
          if (g === 1 && x === 2) text = q.str();
          else if (g === 2 && x === 2) lang = q.str();
          else q.skip(x);
        }
        if (text) out[(lang || 'und').slice(0, 5).toLowerCase()] = text.slice(0, TEXT_MAX);
      });
    } else r.skip(w);
  }
  return out;
}

function alertEntity(r, a) {
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) { a.agency = true; r.skip(w); }
    else if (f === 2 && w === 2) a.routes.push(r.str());
    else if (f === 4 && w === 2) { const t = r.sub(tripDescriptor); if (t.tripId) a.trips.push(t.tripId); }
    else if (f === 5 && w === 2) a.stops.push(r.str());
    else r.skip(w);
  }
}

function alertOf(r) {
  const a = { effect: 0, cause: 0, periods: [], head: {}, text: {}, agency: false, routes: [], trips: [], stops: [] };
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) {
      a.periods.push(r.sub((q) => { let s = 0; let e = 0; while (q.more()) { const [g, x] = q.tag(); if (g === 1 && x === 0) s = q.varintBig(); else if (g === 2 && x === 0) e = q.varintBig(); else q.skip(x); } return [s, e]; }));
    } else if (f === 5 && w === 2) r.sub((q) => alertEntity(q, a));
    else if (f === 6 && w === 0) a.cause = r.varint();
    else if (f === 7 && w === 0) a.effect = r.varint();
    else if (f === 10 && w === 2) a.head = r.sub(translated);
    else if (f === 11 && w === 2) a.text = r.sub(translated);
    else r.skip(w);
  }
  return a;
}

// buf -> { timestamp, alerts: [{ effect, cause, periods: [[od, do] s], head: {jazyk: text}, text, agency, routes, trips, stops }] }
export async function decodeAlertsAsync(buf, { sliceMs = 8 } = {}) {
  const out = { timestamp: null, alerts: [] };
  const r = new Reader(buf);
  let t0 = performance.now();
  while (r.more()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) out.timestamp = r.sub(header);
    else if (f === 2 && w === 2) {
      r.sub((e) => {
        while (e.more()) {
          const [g, x] = e.tag();
          if (g === 5 && x === 2) out.alerts.push(e.sub(alertOf));
          else e.skip(x);
        }
      });
    } else r.skip(w);
    if (performance.now() - t0 > sliceMs) { await pause(); t0 = performance.now(); }
  }
  return out;
}

function decodeTop(r, out, stopIds) {
  wantStopIds = stopIds; // nastavit u každé entity: mezi kousky může běžet dekódování jiného feedu
  const [f, w] = r.tag();
  if (f === 1 && w === 2) out.timestamp = r.sub(header);
  else if (f === 2 && w === 2) {
    r.sub((e) => {
      while (e.more()) {
        const [g, x] = e.tag();
        if (g === 3 && x === 2) out.tripUpdates.push(e.sub(tripUpdate));
        else if (g === 4 && x === 2) out.vehicles.push(e.sub(vehiclePosition));
        else e.skip(x);
      }
    });
  } else r.skip(w);
}
