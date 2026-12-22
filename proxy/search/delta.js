// Rozdíl dvou verzí téhož souboru (část balíku pro telefon): místo celé nové části se pošle jen to, co se změnilo.
// Proč: mezi dny se v částech `trasy`, `jizdy` a `cisla` změní pár spojů, ale pole jsou číslovaná od začátku, takže po jedné
// přidané nebo odebrané položce se posune všechno za ní a otisk i obsah se liší na milionech bajtů. Hledání shodných bloků
// (jako rsync) posun přeskočí: 3,9 MB denně → ~0,12 MB (měřeno 19. 12., trasy 25 kB, jízdy 66 kB, kalendář 24 kB).
// Formát: varint(počet operací), pak operace: 0 odkud délka (zkopírovat ze staré verze) | 1 délka bajty (nově vložené).
// Čistý JS bez závislostí: běží na serveru (vlákno delta-worker.js) i v telefonu (offline.js).
const BLOCK = 24, STEP = 8, M = 1_000_003, MOD = 2_147_483_647;

export function makeDelta(oldB, newB) {
  let pow = 1;
  for (let i = 0; i < BLOCK - 1; i++) pow = (pow * M) % MOD;
  const index = new Map(); // otisk bloku ve staré verzi -> první poloha (po STEP bajtech)
  let h = 0;
  if (oldB.length >= BLOCK) {
    for (let i = 0; i < BLOCK; i++) h = (h * M + oldB[i]) % MOD;
    for (let i = 0; i + BLOCK <= oldB.length; i++) {
      if (i % STEP === 0 && !index.has(h)) index.set(h, i);
      if (i + BLOCK < oldB.length) h = ((h - ((oldB[i] * pow) % MOD) + MOD) * M + oldB[i + BLOCK]) % MOD;
    }
  }
  const ops = []; // ['c', odkud, délka] | ['i', od, do] (v nové verzi)
  let i = 0, litStart = 0;
  h = 0;
  const seed = (at) => { h = 0; if (at + BLOCK <= newB.length) for (let k = 0; k < BLOCK; k++) h = (h * M + newB[at + k]) % MOD; };
  seed(0);
  while (i + BLOCK <= newB.length) {
    const j = index.get(h);
    let hit = false;
    if (j !== undefined) {
      let l = 0;
      while (i + l < newB.length && j + l < oldB.length && newB[i + l] === oldB[j + l]) l++;
      if (l >= BLOCK) {
        let back = 0; // shoda sahá i před nalezený blok
        while (back < i - litStart && j - back - 1 >= 0 && newB[i - back - 1] === oldB[j - back - 1]) back++;
        const from = j - back, len = l + back, start = i - back;
        if (start > litStart) ops.push(['i', litStart, start]);
        ops.push(['c', from, len]);
        i = start + len; litStart = i; hit = true;
        seed(i);
      }
    }
    if (!hit) {
      if (i + BLOCK < newB.length) h = ((h - ((newB[i] * pow) % MOD) + MOD) * M + newB[i + BLOCK]) % MOD;
      i++;
    }
  }
  if (litStart < newB.length) ops.push(['i', litStart, newB.length]);
  const out = [];
  const varint = (n) => { while (n > 127) { out.push((n % 128) | 128); n = Math.floor(n / 128); } out.push(n); };
  varint(ops.length);
  for (const o of ops) {
    if (o[0] === 'c') { varint(0); varint(o[1]); varint(o[2]); } else { varint(1); varint(o[2] - o[1]); for (let k = o[1]; k < o[2]; k++) out.push(newB[k]); }
  }
  return Uint8Array.from(out);
}

export function applyDelta(oldB, delta) {
  let p = 0;
  const varint = () => { let n = 0, mul = 1, b; do { b = delta[p++]; n += (b & 127) * mul; mul *= 128; } while (b & 128); return n; };
  const chunks = [];
  let total = 0;
  for (let n = varint(); n > 0; n--) {
    if (varint() === 0) { const from = varint(), len = varint(); chunks.push(oldB.subarray(from, from + len)); total += len; }
    else { const len = varint(); chunks.push(delta.subarray(p, p + len)); p += len; total += len; }
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}
