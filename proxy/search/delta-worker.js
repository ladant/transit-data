// Výpočet rozdílu verzí v samostatném vlákně: na serveru s jedním jádrem by trval vteřiny a zastavil by hledání (service.js, delta).
import { parentPort, workerData } from 'node:worker_threads';
import { makeDelta } from './delta.js';

const out = makeDelta(workerData.old, workerData.next);
parentPort.postMessage(out, [out.buffer]);
