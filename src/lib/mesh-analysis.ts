import { Worker } from 'node:worker_threads';
import { MeshError, type ParsedMesh } from './mesh.js';

const MAX_CONCURRENT = 2;
const ANALYSIS_TIMEOUT_MS = 15_000;
let active = 0;

/** Trennt CPU- und Speicheraufwand der Modellanalyse vom Webprozess. */
export async function analyzeMesh(buffer: Buffer, filename: string): Promise<ParsedMesh> {
  if (active >= MAX_CONCURRENT) {
    throw new MeshError('Die Modellanalyse ist ausgelastet. Bitte versuchen Sie es erneut.', 'busy');
  }
  active += 1;
  let worker: Worker | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const options = { workerData: { buffer, filename }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 384 } };
    worker = import.meta.url.endsWith('.ts')
      ? new Worker(
        `import('tsx/esm/api').then(({ tsImport }) => tsImport(${JSON.stringify(new URL('./mesh-worker.ts', import.meta.url).href)}, ${JSON.stringify(import.meta.url)}))`,
        { ...options, eval: true },
      )
      : new Worker(new URL('./mesh-worker.js', import.meta.url), options);

    return await new Promise<ParsedMesh>((resolve, reject) => {
      timeout = setTimeout(() => {
        reject(new MeshError('Die Modellanalyse hat zu lange gedauert.', 'too_large'));
      }, ANALYSIS_TIMEOUT_MS);
      worker!.once('message', (result: { mesh: ParsedMesh } | { message: string; code: MeshError['code'] }) => {
        if ('mesh' in result) resolve(result.mesh);
        else reject(new MeshError(result.message, result.code));
      });
      worker!.once('error', reject);
      worker!.once('exit', (code) => reject(new Error(`Modellanalyse beendet (Code ${code}).`)));
    });
  } finally {
    clearTimeout(timeout);
    try {
      await worker?.terminate();
    } finally {
      active -= 1;
    }
  }
}
