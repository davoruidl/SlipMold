import { edges, relief } from './pattern.ts';
import { radiusAt, smoothProfile } from './profile.ts';
import type { MeshData, Section, Vessel } from './types.ts';

const TAU = 2 * Math.PI, RAD = Math.PI / 180;
/** Filled walls lean this much, so they slide instead of scraping. */
const EASE_DRAFT = 2 * RAD;

type P = [number, number];
const smoothstep = (t: number) => { const x = Math.min(Math.max(t, 0), 1); return x * x * (3 - 2 * x); };

const mod1 = (x: number) => x - Math.floor(x);

/** True when the body is anything other than a plain round one. */
export const isShaped = (v: Vessel) => v.section.on || (v.ribs.on && v.ribs.depth > 0) || hasPattern(v);
const hasPattern = (v: Vessel) => v.pattern.kind !== 'none' && v.pattern.depth > 0;

/** Control polygon of the top outline, all repeats, as [angle, radius]. */
export function sectionCorners({ repeat, points }: Section): P[] {
  const all: P[] = [];
  for (let i = 0; i < repeat; i++) for (const [t, r] of points) all.push([((i + t) / repeat) * TAU, r]);
  // Straight lines across wide gaps would cut through the middle.
  const out: P[] = [];
  all.forEach(([a, r], i) => {
    const [b, q] = i + 1 < all.length ? all[i + 1] : [all[0][0] + TAU, all[0][1]];
    const n = Math.ceil((b - a) / (125 * RAD));
    for (let k = 0; k < n; k++) out.push([a + ((b - a) * k) / n, r + ((q - r) * k) / n]);
  });
  return out;
}

/** Rounded outline as [x, y], scaled so its farthest point has radius 1. */
export function sectionOutline(s: Section): P[] {
  const c = sectionCorners(s).map(([a, r]): P => [r * Math.cos(a), r * Math.sin(a)]);
  const out: P[] = [];
  const cut = s.rounding / 2;
  c.forEach((p, i) => {
    if (cut < 0.005) { out.push(p); return; }
    const a = c[(i + c.length - 1) % c.length], b = c[(i + 1) % c.length];
    const from: P = [p[0] + (a[0] - p[0]) * cut, p[1] + (a[1] - p[1]) * cut];
    const to: P = [p[0] + (b[0] - p[0]) * cut, p[1] + (b[1] - p[1]) * cut];
    for (let k = 0; k <= 16; k++) {
      const t = k / 16, u = 1 - t;
      out.push([u * u * from[0] + 2 * u * t * p[0] + t * t * to[0], u * u * from[1] + 2 * u * t * p[1] + t * t * to[1]]);
    }
  });
  const max = Math.max(...out.map(([x, y]) => Math.hypot(x, y)));
  return out.map(([x, y]) => [x / max, y / max]);
}

/** Radius of the outline at any angle. */
function sectionRadius(s: Section): (theta: number) => number {
  const pts = sectionOutline(s).map(([x, y]) => ({ x, y, a: (Math.atan2(y, x) + TAU) % TAU })).sort((p, q) => p.a - q.a);
  return theta => {
    const a = ((theta % TAU) + TAU) % TAU;
    let lo = 0, hi = pts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pts[mid].a <= a) lo = mid + 1; else hi = mid; }
    const p = pts[(lo + pts.length - 1) % pts.length], q = pts[lo % pts.length];
    const dx = q.x - p.x, dy = q.y - p.y, den = Math.cos(a) * dy - Math.sin(a) * dx;
    return Math.abs(den) < 1e-9 ? Math.hypot(p.x, p.y) : (p.x * dy - p.y * dx) / den;
  };
}

/** How much of the twist has happened at a height, 0 to 1. */
export function twistAt(v: Vessel, height: number): (z: number) => number {
  const { from, to, smooth } = v.twist;
  const span = Math.max(to - from, 0.02);
  return z => {
    const t = Math.min(Math.max((z / height - from) / span, 0), 1);
    return smooth ? smoothstep(t) : t;
  };
}

/** Corner and rib lines, as a start angle plus the turn each makes from foot to rim. */
export function crests(v: Vessel): { angle: number; turn: number }[] {
  const lines: { angle: number; turn: number }[] = [];
  if (v.section.on) for (const [angle] of sectionCorners(v.section)) lines.push({ angle, turn: v.section.twist * RAD });
  if (v.ribs.on) for (let i = 0; i < v.ribs.count; i++) lines.push({ angle: (i / v.ribs.count) * TAU, turn: v.ribs.twist * RAD });
  return lines;
}

/** Outside radius at any angle and height. The farthest corners and rib crests touch the side profile. */
export function surfaceRadius(v: Vessel): (theta: number, z: number) => number {
  const wall = smoothProfile(v.profile);
  const height = wall[wall.length - 1][1], widest = Math.max(...wall.map(p => p[0]));
  const { ribs, section, pattern } = v;
  const bumps = hasPattern(v) ? relief(pattern.kind, pattern.sharpness, pattern.repeats) : undefined;
  const outline = section.on ? sectionRadius(section) : undefined;
  const twist = twistAt(v, height);
  // Exponent 2 is a soft wave, 1 a knife edge. The small constant keeps edges printable.
  const power = 2 - ribs.sharpness * 0.9;
  return (theta, z) => {
    const R = radiusAt(wall, z), turn = twist(z);
    let r = R;
    if (outline) {
      // Blend towards a circle at the ends, if asked to.
      const t = z / height;
      const amount = (section.foot + (1 - section.foot) * smoothstep(t / 0.45)) * (section.rim + (1 - section.rim) * smoothstep((1 - t) / 0.45));
      r *= 1 + (outline(theta - section.twist * RAD * turn) - 1) * amount;
    }
    if (ribs.on) {
      const s = Math.sin((ribs.count / 2) * (theta - ribs.twist * RAD * turn));
      r -= ribs.depth * (R / widest) * Math.min(1, (s * s + 0.004) ** (power / 2));
    }
    if (bumps) {
      // Runs out over 3 mm next to the plain bands.
      const ends = Math.min(smoothstep((z - pattern.foot) / 3), smoothstep((height - pattern.rim - z) / 3));
      if (ends > 0) {
        const around = mod1((theta - pattern.twist * RAD * turn) / TAU) * pattern.repeats;
        r -= pattern.depth * (R / widest) * ends * (1 - bumps(around, (z / height) * pattern.rows));
      }
    }
    return Math.max(r, R * 0.2);
  };
}

/**
 * Fills in one horizontal slice until every piece can pull straight out. Within
 * a piece, anything underneath a point (seen along the pull) has to be solid.
 * Slices are independent because the sides are pulled horizontally.
 * Columns at multiples of m / sides lie on the parting planes.
 */
function ease(r: Float64Array, offset: Float64Array, sides: number) {
  const m = r.length, span = m / sides, c = 1 / Math.tan(EASE_DRAFT);
  const half = Math.PI / sides;
  const pass = () => {
    const pieces: Float64Array[] = [];
    for (let i = 0; i < sides; i++) {
      const at = (k: number) => (i * span + k) % m;
      const x = new Float64Array(span + 1), h = new Float64Array(span + 1);
      const sin = new Float64Array(span + 1), cos = new Float64Array(span + 1), out = new Float64Array(span + 1);
      for (let k = 0; k <= span; k++) {
        const a = ((k + offset[at(k)]) / m) * TAU - half;
        sin[k] = Math.sin(a); cos[k] = Math.cos(a);
        out[k] = r[at(k)];
        x[k] = out[k] * sin[k]; h[k] = out[k] * cos[k];
      }
      for (let k = 0; k <= span; k++) {
        // Where does the ray at this angle leave the shadow cone under point j?
        const a = cos[k] + c * sin[k], b = cos[k] - c * sin[k];
        for (let j = 0; j <= span; j++) {
          let lo = 0, hi = Infinity;
          if (a > 1e-9) hi = Math.min(hi, (h[j] + c * x[j]) / a); else if (a < -1e-9) lo = Math.max(lo, (h[j] + c * x[j]) / a);
          if (b > 1e-9) hi = Math.min(hi, (h[j] - c * x[j]) / b); else if (b < -1e-9) lo = Math.max(lo, (h[j] - c * x[j]) / b);
          if (lo <= hi && hi < Infinity && hi > out[k]) out[k] = hi;
        }
      }
      pieces.push(out);
    }
    pieces.forEach((p, i) => {
      for (let k = 1; k < span; k++) r[i * span + k] = p[k];
      r[i * span] = Math.max(p[0], pieces[(i + sides - 1) % sides][span]);
    });
  };
  pass();
  // Neighbours can end at different radii on the seam. Ramp the lower one up to meet the other.
  for (let i = 0; i < sides; i++) {
    const edge = i * span, top = r[edge];
    for (let k = 1; k < span / 2; k++) {
      const ramp = top * (1 - (k / m) * TAU);
      for (const at of [(edge + k) % m, (edge - k + m) % m]) r[at] = Math.max(r[at], ramp);
    }
  }
  pass();
}

/**
 * Closed mesh of a shaped body. Columns start on the split angle, so the
 * parting planes run along mesh edges. With `sides`, it is filled for release.
 */
export function shapedBody(v: Vessel, splitAngle: number, sides: number | undefined, coarse = false): MeshData {
  const radius = surfaceRadius(v);
  const height = v.profile[v.profile.length - 1][1];
  let m = coarse ? 288 : 576;
  const patterned = hasPattern(v) ? v.pattern : undefined;
  const fine = Math.min(Math.ceil(height / (coarse ? 4 : 1.25)), patterned ? 220 : 180);
  // Rings land on the rows of the pattern.
  let rings = patterned ? Math.max(Math.round(fine / (2 * patterned.rows)), 1) * 2 * patterned.rows : fine;
  if (patterned?.kind === 'diamond' && !patterned.twist && !coarse) {
    // Square cells, so the slanted edges of the diamonds run along mesh edges. Still a multiple of 12 around.
    const { repeats, rows } = patterned;
    for (let cols = 576; cols >= 240; cols -= 12) {
      const up = (cols * rows) / repeats;
      if (cols % (2 * repeats) || up > 200 || (splitAngle * cols) % 360) continue;
      [m, rings] = [cols, up];
      break;
    }
  }
  const start = splitAngle * RAD;
  const lines = crests(v), twist = twistAt(v, height);
  const positions = new Float32Array(((rings + 1) * m + 2) * 3), index: number[] = [];
  const slice = new Float64Array(m), offset = new Float64Array(m);
  for (let q = 0; q <= rings; q++) {
    const z = (q / rings) * height;
    // Move the nearest column onto each corner, so sharp edges stay sharp.
    // Columns on a parting plane (for 2, 3 or 4 sides) have to stay put.
    offset.fill(0);
    const creases = lines.map(({ angle, turn }) => angle + turn * twist(z));
    if (patterned) {
      for (const u of edges(patterned.kind, patterned.sharpness, patterned.repeats, (z / height) * patterned.rows)) {
        creases.push((u / patterned.repeats) * TAU + patterned.twist * RAD * twist(z));
      }
    }
    for (const angle of creases) {
      const at = ((((angle - start) / TAU) * m) % m + m) % m;
      const k = Math.round(at) % m;
      if (offset[k] === 0 && k % (m / 12) !== 0) offset[k] = (at - Math.round(at)) * 0.98;
    }
    for (let k = 0; k < m; k++) slice[k] = radius(start + ((k + offset[k]) / m) * TAU, z);
    if (sides) ease(slice, offset, sides);
    for (let k = 0; k < m; k++) {
      const a = start + ((k + offset[k]) / m) * TAU;
      positions.set([slice[k] * Math.cos(a), slice[k] * Math.sin(a), z], (q * m + k) * 3);
    }
  }
  const out = (i: number) => Math.hypot(positions[i * 3], positions[i * 3 + 1]);
  for (let q = 0; q < rings; q++) for (let k = 0; k < m; k++) {
    const n = (k + 1) % m, A = q * m + k, B = q * m + n, C = A + m, D = B + m;
    let other = false;
    if (patterned) {
      // Fold each square along the diagonal that follows the surface best.
      const x = positions[A * 3] + positions[D * 3], y = positions[A * 3 + 1] + positions[D * 3 + 1];
      const middle = radius(Math.atan2(y, x), ((q + 0.5) / rings) * height);
      other = Math.abs(out(B) + out(C) - 2 * middle) < Math.abs(out(A) + out(D) - 2 * middle) - 1e-4;
    }
    if (other) index.push(A, B, C, B, D, C); else index.push(A, B, D, A, D, C);
  }
  const bottom = (rings + 1) * m, top = bottom + 1;
  positions[top * 3 + 2] = height;
  for (let k = 0; k < m; k++) {
    const n = (k + 1) % m;
    index.push(bottom, n, k, top, rings * m + k, rings * m + n);
  }
  return { positions, index: new Uint32Array(index) };
}
