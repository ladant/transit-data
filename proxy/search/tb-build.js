// Předpočet přestupů pro jeden den (tb.js) ve vlastním procesu, ať server mezitím odpovídá.
//   node proxy/search/tb-build.js <složka balíků> <jméno balíku net-…> <index dne v okně> <výstupní soubor>
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { deserialize } from './net.js';
import { buildTransfers, serializeTransfers } from './tb.js';

const [dir, name, day, out] = process.argv.slice(2);
const meta = JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));
const net = deserialize(readFileSync(join(dir, `${name}.bin`)), meta.tripIds);
const t = buildTransfers(net, Number(day));
writeFileSync(`${out}.tmp`, Buffer.concat(serializeTransfers(t)));
renameSync(`${out}.tmp`, out); // napůl zapsaný soubor nikdo nenačte
