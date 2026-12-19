import type { BuildResult, Settings, Source, Suggestion } from './types.ts';

export type Request = { job: 'build' | 'suggest'; source: Source; settings: Settings };
export type Response = { ok: true; value: BuildResult | Suggestion } | { ok: false; error: string };

/** Workers that could not load, which can happen before they are given a job. */
const broken = new WeakSet<Worker>();
function spawn() {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  worker.onerror = () => broken.add(worker);
  return worker;
}

/**
 * Every job gets a fresh worker. That lets a newer edit cancel a running build,
 * and throws away the WebAssembly memory each build leaves behind.
 */
let spare = spawn();
let running: { worker: Worker; cancel: () => void } | undefined;

function run<T>(req: Request): Promise<T | undefined> {
  running?.cancel();
  // A spare that failed to load would never answer. A new one may, and reports it if not.
  const worker = broken.has(spare) ? spawn() : spare;
  spare = spawn();
  return new Promise((resolve, reject) => {
    const end = () => { worker.terminate(); if (running?.worker === worker) running = undefined; };
    running = { worker, cancel: () => { end(); resolve(undefined); } };
    worker.onmessage = ({ data }: MessageEvent<Response>) => {
      end();
      if (data.ok) resolve(data.value as T); else reject(new Error(data.error));
    };
    worker.onerror = e => { end(); reject(new Error(e.message || 'The geometry engine could not be loaded. Reload the page. If you run the app on your own computer, check that it is still started.')); };
    worker.postMessage(req);
  });
}

/** Both resolve to undefined when a newer job replaced them. */
export const build = (source: Source, settings: Settings) => run<BuildResult>({ job: 'build', source, settings });
export const suggest = (source: Source, settings: Settings) => run<Suggestion>({ job: 'suggest', source, settings });
