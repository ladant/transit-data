// Adresa a hlavičky zdroje z config/regions.json: ${PROMĚNNÁ} v hlavičkách se doplní z prostředí.
// Když proměnná chybí a zdroj má anonUrl (Belgian Mobility bez klíče), použije se anonymní adresa bez těch hlaviček.
export function pickSource(src, env = {}) {
  const missing = Object.values(src.headers ?? {}).some((v) => /\$\{(\w+)\}/.test(v) && String(v).match(/\$\{(\w+)\}/g).some((m) => !env[m.slice(2, -1)]));
  if (missing && src.anonUrl) return [src.anonUrl, {}];
  const headers = Object.fromEntries(Object.entries(src.headers ?? {}).map(([k, v]) => [k, String(v).replace(/\$\{(\w+)\}/g, (_, n) => env[n] ?? '')]));
  return [src.url, headers];
}
