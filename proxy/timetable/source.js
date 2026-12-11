// Adresa a hlavičky zdroje z config/regions.json: ${PROMĚNNÁ} v hlavičkách se doplní z prostředí.
// Když proměnná chybí a zdroj má anonUrl (Belgian Mobility bez klíče), použije se anonymní adresa bez těch hlaviček.
const missingKey = (src, env) => Object.values(src.headers ?? {}).some((v) => (String(v).match(/\$\{(\w+)\}/g) ?? []).some((m) => !env[m.slice(2, -1)]));
// zdroj, ke kterému chybí klíč a anonymně nejde, se vůbec nestahuje
export const usable = (src, env = {}) => Boolean(src.anonUrl) || !missingKey(src, env);
export function pickSource(src, env = {}) {
  const missing = missingKey(src, env);
  if (missing && src.anonUrl) return [src.anonUrl, {}];
  const headers = Object.fromEntries(Object.entries(src.headers ?? {}).map(([k, v]) => [k, String(v).replace(/\$\{(\w+)\}/g, (_, n) => env[n] ?? '')]));
  return [src.url, headers];
}
