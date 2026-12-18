import Module from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import { Kernel } from './kernel.ts';
import type { Request, Response } from './jobs.ts';

const ready = Module({ locateFile: () => wasmUrl }).then(wasm => { wasm.setup(); return new Kernel(wasm); });

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  let reply: Response;
  try {
    const kernel = await ready;
    reply = { ok: true, value: data.job === 'build' ? kernel.build(data.source, data.settings) : kernel.suggest(data.source, data.settings) };
  } catch (e) {
    reply = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  self.postMessage(reply);
};
