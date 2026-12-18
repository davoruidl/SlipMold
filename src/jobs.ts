import type { BuildResult, Settings, Source, Suggestion } from './types.ts';

export type Request = { job: 'build' | 'suggest'; source: Source; settings: Settings };
export type Response = { ok: true; value: BuildResult | Suggestion } | { ok: false; error: string };

const spawn = () => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });

/**
 * Every job gets a fresh worker. That lets a newer edit cancel a running build,
 * and throws away the WebAssembly memory each build leaves behind.
 */
let spare = spawn();
let running: { worker: Worker; cancel: () => void } | undefined;

function run<T>(req: Request): Promise<T | undefined> {
  running?.cancel();
  const worker = spare;
  spare = spawn();
  return new Promise((resolve, reject) => {
    const end = () => { worker.terminate(); if (running?.worker === worker) running = undefined; };
    running = { worker, cancel: () => { end(); resolve(undefined); } };
    worker.onmessage = ({ data }: MessageEvent<Response>) => {
      end();
      if (data.ok) resolve(data.value as T); else reject(new Error(data.error));
    };
    worker.onerror = e => { end(); reject(new Error(e.message || 'The geometry engine failed to start.')); };
    worker.postMessage(req);
  });
}

/** Both resolve to undefined when a newer job replaced them. */
export const build = (source: Source, settings: Settings) => run<BuildResult>({ job: 'build', source, settings });
export const suggest = (source: Source, settings: Settings) => run<Suggestion>({ job: 'suggest', source, settings });
