// Výpočet rozdílu verzí v samostatném vlákně: na serveru s jedním jádrem by trval vteřiny a zastavil by hledání (service.js, delta).
import { parentPort, workerData } from 'node:worker_threads';
import { setPriority } from 'node:os';
import { makeDelta } from './delta.js';

// nejnižší priorita jen pro tohle vlákno (na Linuxu, viz worker.js): jinak by se o jádro dělilo s hledáním
if (process.platform === 'linux') try { setPriority(0, 19); } catch { /* poběží stejně */ }

const out = makeDelta(workerData.old, workerData.next);
parentPort.postMessage(out, [out.buffer]);
