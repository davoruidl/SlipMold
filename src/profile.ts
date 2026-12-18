import type { Vessel, VesselHandle } from './types.ts';

type P = [number, number];

/** Smooth wall through the control points. Height only ever rises, so it never folds over. */
export function smoothProfile(points: P[], steps = 14): P[] {
  const n = points.length;
  if (n < 3) return points.map(p => [...p] as P);
  const h = points.slice(1).map((p, i) => p[1] - points[i][1]);
  const d = points.slice(1).map((p, i) => (p[0] - points[i][0]) / h[i]);
  const slope = points.map((_, i) => {
    if (i === 0) return d[0];
    if (i === n - 1) return d[n - 2];
    // No bulge past a point where the wall turns, and no overshoot next to straight parts.
    if (d[i - 1] * d[i] <= 0) return 0;
    const m = (d[i - 1] * h[i] + d[i] * h[i - 1]) / (h[i - 1] + h[i]);
    return Math.sign(m) * Math.min(Math.abs(m), 3 * Math.abs(d[i - 1]), 3 * Math.abs(d[i]));
  });
  const out: P[] = [];
  for (let i = 0; i < n - 1; i++) {
    const [r0, z0] = points[i], [r1] = points[i + 1];
    for (let k = 0; k < steps; k++) {
      const t = k / steps, t2 = t * t, t3 = t2 * t;
      const r = (2 * t3 - 3 * t2 + 1) * r0 + (t3 - 2 * t2 + t) * h[i] * slope[i] +
        (3 * t2 - 2 * t3) * r1 + (t3 - t2) * h[i] * slope[i + 1];
      out.push([Math.max(r, 1), z0 + t * h[i]]);
    }
  }
  out.push([...points[n - 1]]);
  return out;
}

export function radiusAt(wall: P[], z: number): number {
  for (let i = 1; i < wall.length; i++) {
    if (z <= wall[i][1]) {
      const a = wall[i - 1], b = wall[i];
      return a[0] + ((b[0] - a[0]) * (z - a[1])) / (b[1] - a[1]);
    }
  }
  return wall[wall.length - 1][0];
}

export interface PathPoint {
  x: number;
  z: number;
  angle: number;
  /** Size of the cross-section here, 1 = as set. */
  size: number;
}

/** Largest cross-section along the handle, 1 = as set. */
export const handleSize = (h: VesselHandle) => Math.max(1, h.lower) * (1 + h.flare);

/** How fast the height changes around the loop. Lower is squarer. */
const heightPower = (h: VesselHandle) => 1 - 0.7 * h.square;

/** Centre line of the handle, starting and ending inside the body. It stands out once and comes back, so slip fills it without trapping air. */
export function handlePath(v: Vessel, wall: P[], surface?: (theta: number, z: number) => number): PathPoint[] {
  const H = wall[wall.length - 1][1], h = v.handle;
  const { mid, reach, thickness } = h;
  const margin = (thickness / 2) * handleSize(h) + 1;
  const half = Math.max(Math.min(h.span / 2, H / 2 - margin), 1);
  const centre = Math.min(Math.max(mid * H, half + margin), H - half - margin);
  // On a shaped body the wall turns under the handle, so reach in to its lowest point.
  const rootAt = (z: number) => {
    const R = radiusAt(wall, z);
    if (!surface) return R;
    const a = (h.width * handleSize(h)) / 2 / R;
    return Math.min(...[-1, -0.5, 0, 0.5, 1].map(k => surface(a * k, z)));
  };
  // The nearer end climbs faster, so both ends still leave the wall head on.
  const peak = 0.5 - 0.2 * Math.abs(h.high), bend = Math.log(0.5) / Math.log(peak);
  const out = (u: number) => Math.sin(Math.PI * (h.high >= 0 ? u ** bend : (1 - u) ** bend));
  const sizeAt = (u: number) => (1 + (h.lower - 1) * u) * (1 + h.flare * Math.max(1 - Math.min(u, 1 - u) / 0.22, 0) ** 2);
  const inset = (u: number) => thickness * 0.6 * sizeAt(u);
  const roots = [rootAt(centre + half) - inset(0), rootAt(centre - half) - inset(1)];
  const ex = 0.75 - 0.45 * h.square, ez = heightPower(h);
  const fine = Array.from({ length: 401 }, (_, i) => {
    const u = i / 400, c = Math.cos(Math.PI * u);
    const z = centre + half * Math.sign(c) * Math.abs(c) ** ez;
    return { x: roots[0] * (1 - u) + roots[1] * u + (reach + thickness * 0.1) * Math.max(out(u), 0) ** ex, z };
  });
  // Even steps along the curve, however sharp its corners are.
  const along = [0];
  for (let i = 1; i < fine.length; i++) along.push(along[i - 1] + Math.hypot(fine[i].x - fine[i - 1].x, fine[i].z - fine[i - 1].z));
  const n = 40, total = along[along.length - 1];
  const pts: P[] = [];
  for (let i = 0, j = 1; i <= n; i++) {
    const d = (total * i) / n;
    while (j < fine.length - 1 && along[j] < d) j++;
    const t = (d - along[j - 1]) / (along[j] - along[j - 1]), a = fine[j - 1], b = fine[j];
    pts.push([a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t]);
  }
  return pts.map(([x, z], i) => {
    const a = pts[Math.max(i - 1, 0)], b = pts[Math.min(i + 1, n)];
    return { x, z, angle: Math.atan2(b[1] - a[1], b[0] - a[0]) + Math.PI / 2, size: sizeAt(i / n) };
  });
}

/** Cross-section as [along the width, along the thickness]. */
export function handleSection(h: VesselHandle, size: number, grow = 0, steps = 32): P[] {
  const m = 1 - 0.65 * h.edges, bow = (x: number) => Math.sign(x) * Math.abs(x) ** m;
  return Array.from({ length: steps }, (_, i) => {
    const a = (i / steps) * 2 * Math.PI;
    return [((h.width / 2) * size + grow) * bow(Math.sin(a)), ((h.thickness / 2) * size + grow) * bow(Math.cos(a))];
  });
}

/** The setting that puts the farthest point at height z, given the two ends. */
export function highFor(h: VesselHandle, z: number, top: number, bottom: number): number {
  const c = Math.min(Math.max((z - (top + bottom) / 2) / ((top - bottom) / 2), -1), 1);
  const u = Math.acos(Math.sign(c) * Math.abs(c) ** (1 / heightPower(h))) / Math.PI;
  return Math.min(Math.max((0.5 - u) / 0.2, -1), 1);
}
