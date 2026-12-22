// Brotli balíku pro telefon ve vedlejším procesu s nízkou prioritou (spouští service.js): vstup stdin, výstup stdout. Na jednom jádru trvá
// přes minutu a v pomocných vláknech serveru by se o procesor dělil rovným dílem s tabulemi (22. 12.: tabule po startu čekala 34 s).
import { setPriority } from 'node:os';
import { brotliCompressSync, constants } from 'node:zlib';
try { setPriority(10); } catch { /* poběží s běžnou prioritou */ }
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const raw = Buffer.concat(chunks);
process.stdout.write(brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }));
