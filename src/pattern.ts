import type { PatternKind } from './types.ts';

/** Where a point is within the pattern: u counts repeats around, v counts rows up. Returns 0 in the grooves and 1 on the outside. */
export type Relief = (u: number, v: number) => number;

const TAU = 2 * Math.PI;
const clamp = (x: number) => Math.min(Math.max(x, 0), 1);
const smooth = (x: number) => { const t = clamp(x); return t * t * (3 - 2 * t); };
const mod = (x: number, n: number) => ((x % n) + n) % n;
/** 0 at whole numbers, 1 halfway. */
const tri = (x: number) => 1 - Math.abs(2 * mod(x, 1) - 1);
const wave = (x: number) => Math.sin(Math.PI * x) ** 2;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
/** Sideways distance to the nearest centre in a row, where every other row is shifted by half. */
const beside = (u: number, row: number) => mod(u - (mod(row, 2) ? 0.5 : 0) + 0.5, 1) - 0.5;

/** Same number between 0 and 1 for the same cell, every time. */
const hash = (i: number, j: number, k: number) => {
  const x = Math.sin(i * 127.1 + j * 311.7 + k * 74.7) * 43758.5453;
  return x - Math.floor(x);
};

/** Edges go from soft (0) to crisp (1). Stretched so every pattern uses its full depth. */
export function relief(kind: PatternKind, sharp: number, repeats: number): Relief {
  const f = shape(kind, sharp, repeats);
  if (kind === 'none') return f;
  let low = 1, high = 0;
  for (let u = 0; u < Math.min(repeats, 4); u += 0.043) for (let v = 0; v < 4; v += 0.047) { const x = f(u, v); low = Math.min(low, x); high = Math.max(high, x); }
  return (u, v) => clamp((f(u, v) - low) / (high - low));
}

function shape(kind: PatternKind, sharp: number, repeats: number): Relief {
  switch (kind) {
    case 'diamond': return (u, v) => mix(wave(u + v) * wave(u - v), Math.min(tri(u + v), tri(u - v)), sharp);
    case 'honeycomb': {
      const groove = mix(0.3, 0.1, sharp);
      return (u, v) => {
        let d = Infinity;
        for (const j of [Math.floor(v), Math.floor(v) + 1]) {
          const x = Math.abs(beside(u, j)), y = Math.abs(v - j) * 0.75;
          d = Math.min(d, Math.max(x, x / 2 + y));
        }
        return smooth((0.5 - d) / groove);
      };
    }
    case 'scales': {
      const lip = mix(0.9, 0.25, sharp);
      return (u, v) => {
        const row = Math.ceil(v);
        // Upper rows hang over the ones below.
        for (const j of [row + 1, row]) {
          const x = beside(u, j), reach = 2 * Math.sqrt(Math.max(1 - 4 * x * x, 0)), down = j - v;
          if (down <= reach) return (0.25 + 0.375 * down) * smooth((reach - down) / lip + 0.15);
        }
        return 0;
      };
    }
    case 'hobnail': return (u, v) => {
      let best = 0;
      for (const j of [Math.floor(v), Math.floor(v) + 1]) {
        const d = 1 - (beside(u, j) / 0.45) ** 2 - ((v - j) / 0.72) ** 2;
        if (d > 0) best = Math.max(best, mix(d * d * (3 - 2 * d), Math.sqrt(d), sharp));
      }
      return best;
    };
    case 'hammered': {
      const k = mix(5, 30, sharp);
      return (u, v) => {
        const i = Math.floor(u), j = Math.floor(v);
        let sum = 0;
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
          const ci = mod(i + a, repeats), cj = j + b;
          const x = i + a + 0.5 + (hash(ci, cj, 1) - 0.5) * 0.7 - u, y = cj + 0.5 + (hash(ci, cj, 2) - 0.5) * 0.7 - v;
          sum += Math.exp(-k * (x * x + y * y));
        }
        return clamp((-Math.log(sum) / k) / 0.42);
      };
    }
    case 'weave': {
      const power = mix(2, 5, sharp);
      return (u, v) => {
        const x = mod(2 * u, 1) - 0.5, y = mod(v, 1) - 0.5;
        const [across, along] = mod(Math.floor(2 * u) + Math.floor(v), 2) ? [x, y] : [y, x];
        return (1 - Math.abs(2 * across) ** power) * (0.5 + 0.5 * Math.cos(Math.PI * along));
      };
    }
    case 'zigzag': return (u, v) => { const x = v + 0.8 * mix(wave(u), tri(u), sharp); return mix(wave(x), tri(x), sharp); };
    case 'waves': return (u, v) => { const x = v + 0.22 * Math.sin(TAU * u); return mix(wave(x), Math.abs(Math.sin(Math.PI * x)), sharp); };
    case 'rings': return (_, v) => mix(wave(v), Math.abs(Math.sin(Math.PI * v)), sharp);
    default: return () => 1;
  }
}

/** Lines, in repeats around, where the surface has an edge at this height. Mesh columns move onto them. */
export function edges(kind: PatternKind, sharp: number, repeats: number, v: number): number[] {
  if (kind !== 'diamond' || sharp < 0.3) return [];
  return Array.from({ length: repeats }, (_, i) => [i + v, i - v, i, i + 0.5]).flat();
}

/** Picture of a pattern, lit from the upper left. */
export function swatch(kind: PatternKind, size: number, rgb: [number, number, number]): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!, image = ctx.createImageData(size, size), f = relief(kind, 0.9, 64);
  const across = kind === 'weave' ? 2 : 3, up = { honeycomb: 4, scales: 5, weave: 4, rings: 4, waves: 4, zigzag: 4, hobnail: 5 }[kind as string] ?? 3;
  const at = (x: number, y: number) => f((x / size) * across, (1 - y / size) * up);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = (at(x + 1, y) - at(x - 1, y)) * size * 0.06, dy = (at(x, y + 1) - at(x, y - 1)) * size * 0.06;
    const light = 0.62 + 0.5 * ((0.5 * dx + 0.65 * dy + 0.75) / Math.hypot(dx, dy, 1));
    for (let c = 0; c < 3; c++) image.data[(y * size + x) * 4 + c] = rgb[c] * light;
    image.data[(y * size + x) * 4 + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}
