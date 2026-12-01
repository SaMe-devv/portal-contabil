// Envio de notas lidas no navegador (XML/zip) para o servidor, em lotes de até ~3 MB.
import { api } from './api.js';
import { gzipBase64, toWire } from './parser.js';

const MAX_BATCH_BYTES = 3_000_000; // a Vercel limita cada envio a ~4,5 MB

export async function sendNotes(url, extra, notes, progress) {
  const totals = { novas: 0, repetidas: 0, outros: 0, invalidas: 0 };
  let batch = [];
  let size = 0;
  const flush = async () => {
    if (!batch.length) return;
    const result = await api(url, { method: 'POST', body: { ...extra, notes: batch } });
    Object.keys(totals).forEach((key) => { totals[key] += result[key]; });
    batch = [];
    size = 0;
  };
  for (let i = 0; i < notes.length; i++) {
    const wire = toWire(notes[i]);
    if (notes[i].raw) wire.gz = await gzipBase64(notes[i].raw);
    const bytes = JSON.stringify(wire).length;
    if (size + bytes > MAX_BATCH_BYTES || batch.length >= 1500) await flush();
    batch.push(wire);
    size += bytes;
    if (progress && i % 100 === 0) progress(i, notes.length);
  }
  await flush();
  return totals;
}
