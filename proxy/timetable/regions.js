// Region z víc regionů v config/regions.json: "merge": ["pid", "cz"] vezme zdroje (feeds) a živé feedy (realtime) těchto regionů
// v uvedeném pořadí (dřívější zdroj má při duplicitách přednost), ostatní nastavení (název, pásmo, Co pojede…) je z regionu samého.
// Slouží sloučení PID se zbytkem ČR do jednoho jízdního řádu (jedna tabule, jedna sada živých dat).
export function resolveRegion(regions, id, seen = []) {
  const r = regions?.[id];
  if (!r?.merge) return r;
  if (seen.includes(id)) throw new Error(`region ${id}: cyklické merge`);
  const parts = r.merge.map((m) => {
    const p = resolveRegion(regions, m, [...seen, id]);
    if (!p) throw new Error(`region ${id}: neznámý region ${m}`);
    return p;
  });
  return { ...r, feeds: parts.flatMap((p) => p.feeds ?? []), realtime: [...parts.flatMap((p) => p.realtime ?? []), ...(r.realtime ?? [])] };
}
