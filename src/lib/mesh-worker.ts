import { parentPort, workerData } from 'node:worker_threads';
import { MeshError, parseMesh } from './mesh.js';

const { buffer, filename } = workerData as { buffer: Uint8Array; filename: string };
try {
  const mesh = parseMesh(Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength), filename);
  parentPort!.postMessage({ mesh });
} catch (error) {
  if (!(error instanceof MeshError)) throw error;
  parentPort!.postMessage({ message: error.message, code: error.code });
}
