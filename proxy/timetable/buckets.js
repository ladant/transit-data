// Rozdělení spojů do souborů (kbelíků) a bezpečné názvy souborů – společné pro sestavení i proxy.
export const TRIP_BUCKETS = 256;

export const bucketOf = (id) => {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (h >>> 0) % TRIP_BUCKETS;
};

// ID uzlu jako název souboru (Belgie: dvojtečky, lomítka)
export const safeId = (id) => String(id).replace(/[^A-Za-z0-9_.-]/g, (c) => `~${c.charCodeAt(0).toString(16)}`);
