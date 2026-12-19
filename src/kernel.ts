import type { CrossSection, Manifold, ManifoldToplevel, Mat4, SimplePolygon, Vec2, Vec3 } from 'manifold-3d';
import { handlePath, handleSection, handleSize, smoothProfile } from './profile.ts';
import { isShaped, shapedBody, surfaceRadius } from './surface.ts';
import type { BuildResult, ClaySection, MeshData, PartResult, Print, Settings, Source, Stamp, Suggestion, TrayAssembly, Vessel } from './types.ts';

const RAD = Math.PI / 180;
/** Slice and cut just inside flat faces instead of exactly on them. */
const EPS = 0.02;
/** Faces leaning back less than this are facet noise, not undercuts. */
const UNDERCUT_TOL = Math.sin(1 * RAD);
/** Divisible by 2, 3 and 4 so split planes fall on facet edges. */
const ROUND_SEGMENTS = 192;

const ml = (mm3: number) => mm3 / 1000;
const shoelace = (p: SimplePolygon) =>
  p.reduce((a, [x, y], i) => {
    const [u, v] = p[(i + 1) % p.length];
    return a + x * v - u * y;
  }, 0) / 2;

interface Cavity {
  /** Object plus pouring spout, split axis at the origin. Runs past zTop. */
  solid: Manifold;
  /** Object only. */
  body: Manifold;
  zMin: number;
  /** Plaster top, where the spout opens. */
  zTop: number;
  spoutHeight: number;
  filledMl: number;
  size: Vec3;
  /** Height of the stamp's face. */
  stampZ?: number;
  /** Object with spout but without the stamp, to judge the floor inside. */
  unstamped?: Manifold;
  /** Middle of the rim, where a core hangs. */
  axis: Vec2;
}

/** The recess under the foot, which only a bottom piece can shape. */
interface Foot {
  zSplit: number;
  holes: SimplePolygon[];
  bossTop: number;
}

/** A side piece: pulled along d, with e = z x d running across it. */
interface Side { d: Vec2; e: Vec2; phi: number }

/** A seam between two walls: a point on the outline and the way out. */
interface Seam { p: Vec2; dir: Vec2 }

/** Rails along a seam are wider at their outer edge, so a clip hooks behind them. */
const NECK = 3, REACH = 6, TIP = 6, LIP = 3;
/** Bow-tie keys in the underside: pocket depth, half length, half width at the ends and at the waist. */
const BOW = { deep: 2.6, long: 12, end: 7, waist: 4 };
/** Pins in the cut faces: half the width across flats, and half the length. */
const PIN = { r: 3, half: 8 };
/** Kept free around a piece that had to be cut. */
const MARGIN = 3;

interface Surface { pos: Float64Array; nrm: Float64Array; area: Float64Array; count: number }

export class Kernel {
  private wasm: ManifoldToplevel;
  constructor(wasm: ManifoldToplevel) { this.wasm = wasm; }

  // ------------------------------------------------------------------ shapes

  fromMesh(data: MeshData): Manifold {
    const { Manifold, Mesh } = this.wasm;
    // Weld: STL and STEP repeat every corner.
    let extent = 0;
    for (const v of data.positions) extent = Math.max(extent, Math.abs(v));
    const q = 1 / Math.max(extent * 2e-6, 1e-6);
    const seen = new Map<string, number>();
    const verts: number[] = [];
    const remap = new Uint32Array(data.positions.length / 3);
    for (let i = 0; i < remap.length; i++) {
      const x = data.positions[i * 3], y = data.positions[i * 3 + 1], z = data.positions[i * 3 + 2];
      const key = `${Math.round(x * q)},${Math.round(y * q)},${Math.round(z * q)}`;
      let id = seen.get(key);
      if (id === undefined) { id = verts.length / 3; seen.set(key, id); verts.push(x, y, z); }
      remap[i] = id;
    }
    const tris: number[] = [];
    for (let i = 0; i < data.index.length; i += 3) {
      const a = remap[data.index[i]], b = remap[data.index[i + 1]], c = remap[data.index[i + 2]];
      if (a !== b && b !== c && a !== c) tris.push(a, b, c);
    }
    if (!tris.length) throw new Error('The file contains no triangles.');

    const attempt = (tri: number[]): Manifold | undefined => {
      for (const tol of [0, 0.01, 0.05]) {
        try {
          const mesh = new Mesh({ numProp: 3, vertProperties: new Float32Array(verts), triVerts: new Uint32Array(tri) });
          const m = new Manifold(mesh.merge(tol));
          if (m.status() === 'NoError' && !m.isEmpty()) return m;
        } catch { /* try a looser weld */ }
      }
    };
    let m = attempt(tris);
    if (m && m.volume() < 0) {
      const flipped: number[] = [];
      for (let i = 0; i < tris.length; i += 3) flipped.push(tris[i], tris[i + 2], tris[i + 1]);
      m = attempt(flipped);
    }
    if (!m) {
      throw new Error('This model is not watertight, so it has no clear inside. Open it in PrusaSlicer, right-click it, choose the Windows repair option, export it as STL and import that file.');
    }
    // Overlapping shells become one solid. Closed voids inside are dropped.
    const shells = m.decompose();
    if (shells.length > 1) m = Manifold.union(shells.filter(s => s.volume() > 0));
    if (m.numTri() > 150_000) m = m.simplify(0.02);
    return m;
  }

  vessel(v: Vessel, split: { angle: number; clayWall: number; sides?: number; coarse?: boolean }): Manifold {
    const { Manifold, CrossSection, Mesh } = this.wasm;
    const wall = smoothProfile(v.profile);
    const height = wall[wall.length - 1][1];
    const shaped = isShaped(v), radius = surfaceRadius(v);
    let body: Manifold;
    if (shaped) {
      const { positions, index } = shapedBody(v, split.angle, v.ease ? split.sides : undefined, split.coarse);
      body = new Manifold(new Mesh({ numProp: 3, vertProperties: positions, triVerts: index }));
    } else {
      body = new CrossSection([[0, 0], ...wall, [0, height]]).revolve(ROUND_SEGMENTS);
    }
    if (v.footDepth > 0) body = this.hollowFoot(body, v, Math.min(v.footDepth, height * 0.3), split.clayWall);
    return v.handle.on && !v.handle.separate ? body.add(this.handle(v)) : body;
  }

  private handle(v: Vessel): Manifold {
    const { Manifold } = this.wasm;
    const wall = smoothProfile(v.profile), height = wall[wall.length - 1][1];
    const rings = handlePath(v, wall, isShaped(v) ? surfaceRadius(v) : undefined).map(({ x, z, angle, size }) =>
      // Across the path: width along y, thickness along the path normal.
      handleSection(v.handle, size).map(([y, t]): Vec3 => [x + t * Math.cos(angle), y, z + t * Math.sin(angle)]));
    const handle = Manifold.union(rings.slice(1).map((r, i) => Manifold.hull([...rings[i], ...r])));
    // Nothing may stick out above the rim or below the foot.
    return handle.trimByPlane([0, 0, 1], 0.5).trimByPlane([0, 0, -1], -(height - 0.5));
  }

  /**
   * Two-piece mold for a solid handle. It lies with both ends up, so slip goes
   * in at one end and air leaves at the other.
   */
  private handleMold(v: Vessel, s: Settings, warnings: string[]) {
    const { Manifold } = this.wasm;
    const path = handlePath(v, smoothProfile(v.profile), isShaped(v) ? surfaceRadius(v) : undefined);
    const raw = this.handle(v), k = 1 - s.shrinkage / 100;
    const middle = (path[0].z + path[path.length - 1].z) / 2;
    const flare = Math.tan(s.spoutFlare * RAD);
    // The path starts 0.6 thicknesses inside the wall (see handlePath).
    const ends = [path, [...path].reverse()].map(p => {
      const x = p[0].x + v.handle.thickness * 0.6 * p[0].size - 0.5;
      return { x, z: (p.find(q => q.x >= x) ?? p[0]).z, size: p[0].size };
    });
    const top = Math.min(ends[0].x, ends[1].x) - s.spoutHeight * k;
    const pieces = ends.flatMap(({ x, z, size }, i) => {
      const dir = i === 0 ? 1 : -1;
      // The collar is slightly wider than the handle, which leaves a line to cut along.
      const ring = (at: number): Vec3[] =>
        handleSection(v.handle, size, 1 + (x - at) * flare, 48).map(([y, t]) => [at, y, z + t]);
      return [
        raw.trimByPlane([0, 0, dir], dir * middle - 0.01).trimByPlane([1, 0, 0], x - 0.01),
        Manifold.hull([...ring(x), ...ring(top - 12)]),
      ];
    });
    let solid = Manifold.union(pieces).scale(1 / k).rotate([0, 90, 0]);
    const b = solid.boundingBox();
    solid = solid.translate([-(b.min[0] + b.max[0]) / 2, 0, 0]);
    const c: Cavity = {
      solid, body: solid, zMin: b.min[2], zTop: -top / k, spoutHeight: s.spoutHeight, filledMl: 0,
      size: [0, 0, 0], axis: [0, 0],
    };
    const own: Settings = { ...s, sides: 2, bottom: false, core: false, splitAngle: 0, offsetX: 0, offsetY: 0, plaster: Math.min(s.plaster, 18) };
    const parts = this.splitMold(c, { zSplit: 0, holes: [], bossTop: 0 }, own, false, undefined, warnings);
    parts.forEach((p, i) => { p.name = `Handle side ${i + 1}`; });
    return { parts, cast: solid.trimByPlane([0, 0, -1], -c.zTop), joined: raw.scale(1 / k), zMin: c.zMin, reach: (b.max[0] - b.min[0]) / 2 };
  }

  /**
   * Round plug that lifts straight up out of the cast. At every height it stays
   * the wall thickness away from the outside, and it only ever widens upwards.
   */
  private plug(c: Cavity, foot: Foot, s: Settings): { outline: Vec2[]; bottom: number; thickest: number } {
    const [ax, ay] = c.axis, w = s.clayWall;
    const rim = c.zTop - c.spoutHeight, bottom = Math.max(foot.bossTop, c.zMin) + s.coreFloor;
    const n = Math.max(Math.ceil(rim - c.zMin), 8), dz = (rim - 0.1 - c.zMin) / n;
    // Closest the outside comes to the axis, height by height.
    const near = Array.from({ length: n + 1 }, (_, i) => {
      const outer = c.body.slice(c.zMin + 0.05 + i * dz).toPolygons().sort((a, b) => shoelace(b) - shoelace(a))[0] ?? [];
      let d = Infinity;
      outer.forEach(([x, y], j) => {
        const [u, v] = outer[(j + 1) % outer.length];
        const ex = u - x, ey = v - y;
        const t = Math.min(Math.max(((ax - x) * ex + (ay - y) * ey) / (ex * ex + ey * ey || 1), 0), 1);
        d = Math.min(d, Math.hypot(x + t * ex - ax, y + t * ey - ay));
      });
      return Number.isFinite(d) ? d : 0;
    });
    const z = (i: number) => c.zMin + 0.05 + i * dz;
    const tan = Math.tan(s.coreDraft * RAD), span = Math.ceil(w / dz);
    const r = near.map((_, i) => {
      let m = Infinity;
      for (let j = Math.max(i - span, 0); j <= Math.min(i + span, n); j++) {
        const d = (j - i) * dz;
        if (Math.abs(d) <= w) m = Math.min(m, near[j] - Math.sqrt(w * w - d * d));
      }
      return m;
    });
    for (let i = n - 1; i >= 0; i--) r[i] = Math.min(r[i], r[i + 1] - dz * tan);
    if (bottom > rim - 5) throw new Error('The vessel is too shallow for a core with this floor thickness.');
    if (r[n] < 8) throw new Error('The opening is too narrow for a core. Use drain casting for this shape.');

    const at = (h: number) => { const f = Math.min(Math.max((h - z(0)) / dz, 0), n - 1e-6), i = Math.floor(f); return r[i] + (r[i + 1] - r[i]) * (f - i); };
    const corner = Math.max(Math.min(s.coreCorner, at(bottom) - 1, (rim - bottom) / 2), 0);
    const radius = (h: number) => {
      const e = Math.max(corner - (h - bottom), 0);
      return Math.max(at(h) - (corner - Math.sqrt(corner * corner - e * e)), 0.5);
    };
    const outline: Vec2[] = [];
    for (let i = 0; i <= 10; i++) { const h = bottom + (corner * i) / 10; if (corner > 0) outline.push([radius(h), h]); }
    let thickest = 0;
    for (let i = 0; i <= n; i++) {
      const h = z(i);
      if (h > bottom + corner) { outline.push([radius(h), h]); thickest = Math.max(thickest, near[i] - radius(h)); }
    }
    if (!corner) outline.unshift([radius(bottom), bottom]);
    return { outline, bottom, thickest };
  }

  /**
   * Core: the plug, hanging from arms that rest on the mold. Slip is poured
   * through the gaps between the arms.
   */
  private corePiece(c: Cavity, plug: ReturnType<Kernel['plug']>, arms: { dir: Vec2; length: number }[], keys: Manifold[], s: Settings, warnings: string[]): PartResult {
    const { Manifold, CrossSection } = this.wasm;
    const tan = Math.tan(this.coreTrayDraft * RAD), lift = Math.tan(s.coreDraft * RAD);
    const [rr, rz] = plug.outline[plug.outline.length - 1];
    const stem = rr + (c.zTop - rz) * lift, thick = s.plaster, top = c.zTop + thick;
    const turned = (grow: number, from: number, to: number) => {
      const side: Vec2[] = [
        ...(grow ? [[plug.outline[0][0] + grow, from] as Vec2] : []),
        ...plug.outline.map(([x, z]): Vec2 => [x + grow, z]),
        [stem + (to - c.zTop) * lift + grow, to],
      ];
      // The tray is thickened from below wherever it would lean out more than 45 degrees.
      if (grow) for (let i = side.length - 2; i >= 0; i--) side[i][0] = Math.max(side[i][0], side[i + 1][0] - (side[i + 1][1] - side[i][1]));
      return new CrossSection([[0, from], ...side, [0, to]]).revolve(ROUND_SEGMENTS).translate([c.axis[0], c.axis[1], 0]);
    };
    const half = armHalf(stem, arms.length);
    const beam = ({ dir: [x, y], length }: { dir: Vec2; length: number }, z: number, reach: number, pad: number): Vec3[] =>
      ([[-half - pad, half + pad], [-half - pad, -half - pad], [reach, -half - pad], [reach, half + pad]] as Vec2[])
        .map(([u, t]) => [x * u - y * t, y * u + x * t, z]);
    const piece = Manifold.union([
      turned(0, plug.bottom, top + 2),
      ...arms.map(a => Manifold.hull([...beam(a, c.zTop, a.length - 1, 0), ...beam(a, top + 2, a.length - 1 + tan * (thick + 2), tan * (thick + 2))])),
      ...keys,
    ]);
    const under = keys.length ? s.keyRadius * 0.6 + 1.2 : s.base, zBase = plug.bottom - s.base, shelf = c.zTop - under;
    const outer = Manifold.union([
      turned(s.wall, zBase, top),
      ...arms.flatMap(a => {
        const end = a.length - 1 + s.wall;
        const brace = Math.min(end, shelf - zBase);
        return [
          Manifold.hull([...beam(a, shelf, end, s.wall), ...beam(a, top, end + tan * thick, s.wall + tan * thick)]),
          // Brace at 45 degrees, so the arms print without supports.
          Manifold.hull([...beam(a, shelf, end, s.wall), ...beam(a, shelf - brace, end - brace, s.wall)]),
        ];
      }),
    ]).trimByPlane([0, 0, 1], zBase);
    const toPrint: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -zBase, 1];
    return this.finish('Core', this.mainBody(piece, 'Core', warnings), outer, [0, 0, 1], toPrint, top - zBase, { ...s, takeApart: false }, c.axis);
  }

  /** Slant of the core tray, which stays in one piece. */
  private coreTrayDraft = 0;

  /** Ring width chosen by the last hollowFoot call. */
  private footRing?: number;

  /**
   * Recess under the foot, following its outline. Clay builds up from the
   * plaster on both sides of the ring, so a narrow ring fills solid and the
   * floor inside stays flat. A wide one leaves a trough around a bump.
   */
  private hollowFoot(body: Manifold, v: Vessel, depth: number, clay: number): Manifold {
    const { Manifold } = this.wasm;
    const foot = body.slice(0.01);
    const recess = (ring: number): Manifold | undefined => {
      const outline = foot.offset(-ring, 'Round', 2, 96).simplify(0.01);
      const area = outline.area();
      if (area < 80) return undefined;
      // Slanted walls, so the plaster pulls down out of it.
      const top = 1 - (0.4 * depth) / Math.sqrt(area / Math.PI);
      return Manifold.extrude(outline, depth, 0, 0, top).add(Manifold.extrude(outline, 0.6).translate([0, 0, -0.5]));
    };
    let ring = v.footRing;
    if (v.flatInside && clay > 0) {
      const slab = body.trimByPlane([0, 0, -1], -(depth + 4 * clay));
      const flat = (width: number) => {
        const hole = recess(width);
        return !hole || this.floorBump(slab.subtract(hole), clay) < 0.3;
      };
      let lo = 3, hi = Math.max(2 * clay, 3.5);
      if (flat(lo)) for (let i = 0; i < 5; i++) { const mid = (lo + hi) / 2; if (flat(mid)) lo = mid; else hi = mid; }
      ring = lo;
    }
    this.footRing = ring;
    const hole = recess(ring);
    return hole ? body.subtract(hole) : body;
  }

  /** Upright slice through the axis, as (distance, height). */
  private upright(m: Manifold, angle: number): CrossSection {
    const c = Math.cos(angle), s = Math.sin(angle);
    return m.transform([c, 0, s, 0, s, 0, -c, 0, 0, 1, 0, 0, 0, 0, 0, 1]).slice(1e-4);
  }

  /** Space left for slip once a wall has formed: everything farther than the wall from any plaster. */
  private hollow(slice: CrossSection, clay: number): CrossSection | undefined {
    return slice.offset(-clay, 'Round', 2, 64).decompose().sort((a, b) => b.area() - a.area())[0];
  }

  private floorBump(m: Manifold, clay: number): number {
    const { CrossSection } = this.wasm;
    let bump = 0;
    for (let i = 0; i < 6; i++) {
      const inside = this.hollow(this.upright(m, (i / 6) * Math.PI), clay);
      if (!inside) continue;
      const { min, max } = inside.bounds();
      const middle = inside.intersect(CrossSection.square([0.4, max[1] - min[1] + 2]).translate([-0.2, min[1] - 1]));
      if (!middle.isEmpty()) bump = Math.max(bump, middle.bounds().min[1] - min[1]);
    }
    return bump;
  }

  private claySection(c: Cavity, clay: number, core?: Manifold): ClaySection {
    const rim = c.zTop - c.spoutHeight;
    const outer = this.upright(c.solid, 0), inside = core ? this.upright(core, 0) : this.hollow(outer, clay);
    const { min, max } = outer.bounds();
    const below = this.wasm.CrossSection.square([max[0] - min[0] + 2, rim - min[1] + 1]).translate([min[0] - 1, min[1] - 1]);
    const polys = (inside ? outer.subtract(inside) : outer).intersect(below).toPolygons();
    const index = new Uint32Array(this.wasm.triangulate(polys).flat());
    const positions = new Float32Array(polys.flat().flatMap(([x, z]) => [x, 0, z]));
    return { clay: { positions, index }, bump: core ? 0 : this.floorBump(c.unstamped ?? c.solid, clay), solid: !inside };
  }

  /** Object at mold size, solid, standing on z = 0, with the spout added. */
  private cavity(source: Source, s: Settings, warnings: string[], draftOnly = false): Cavity {
    const { Manifold, CrossSection } = this.wasm;
    let m: Manifold;
    if (source.kind === 'vessel') {
      // Filling needs side pieces: a drop-out mold is pulled along the height, not across.
      m = this.vessel(source.vessel, { angle: s.splitAngle, // A core shapes the floor by itself, so the ring does not have to.
        clayWall: s.core ? 0 : s.clayWall * (1 - s.shrinkage / 100), sides: s.sides > 1 && !draftOnly ? s.sides : undefined, coarse: draftOnly });
    } else {
      const { mesh, rotate, scale } = source.mesh;
      m = this.fromMesh(mesh).scale(scale).rotate(rotate);
      const b = m.boundingBox();
      m = m.translate([-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2, -b.min[2]]);
    }
    if (s.rimTrim > 0) m = m.trimByPlane([0, 0, -1], -(m.boundingBox().max[2] - s.rimTrim));
    if (m.isEmpty()) throw new Error('Nothing is left of the model. Reduce the rim trim.');
    const blank = m;
    let stampZ: number | undefined;
    if (s.stamp && !draftOnly) {
      const done = this.stamped(m, s.stamp, warnings);
      if (done) { m = done.body; stampZ = done.z / (1 - s.shrinkage / 100); }
    }
    m = m.scale(1 / (1 - s.shrinkage / 100));

    let b = m.boundingBox();
    const size: Vec3 = [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
    if (Math.max(...size) > 1200) throw new Error(`This model would be ${(Math.max(...size) / 1000).toFixed(1)} m across in the mold. Check its units and scale.`);
    let filledMl = 0;
    if (s.fillInterior && source.kind === 'mesh') {
      // The space around the object, cut off at the rim, falls apart into the
      // outside and the hollow inside. Solid object = room minus the outside.
      const top = b.max[2] - EPS;
      const room = (pad: number, zTop: number) =>
        Manifold.cube([size[0] + 2 * pad, size[1] + 2 * pad, zTop - b.min[2] + pad])
          .translate([b.min[0] - pad, b.min[1] - pad, b.min[2] - pad]);
      const spaces = room(2, top).subtract(m).decompose();
      const edge = b.min[0] - 2 + 1e-3;
      const outside = spaces.find(c => c.boundingBox().min[0] < edge);
      if (outside && spaces.length > 1) {
        const solid = room(1, top - EPS).subtract(outside);
        const gained = solid.volume() - m.volume();
        if (gained > 100) { filledMl = ml(gained); m = solid; }
      }
      b = m.boundingBox();
    }
    const zMax = b.max[2], zTop = zMax + s.spoutHeight;
    const flare = Math.tan(s.spoutFlare * RAD);

    const rimZ = zMax - 0.05;
    const rim = m.slice(rimZ).toPolygons().map(p => ({ p, a: shoelace(p) })).sort((x, y) => y.a - x.a)[0];
    if (!rim || rim.a <= 0) throw new Error('Could not find the top of the model.');
    let cx = 0, cy = 0;
    rim.p.forEach(([x, y], i) => {
      const [u, v] = rim.p[(i + 1) % rim.p.length];
      const w = x * v - u * y;
      cx += (x + u) * w; cy += (y + v) * w;
    });
    cx /= 6 * rim.a; cy /= 6 * rim.a;
    // Vessels are centred by design. An uneven outline would pull the centroid off.
    if (source.kind === 'vessel') cx = cy = 0;

    // The spout runs past the plaster top so the drafted top is still cut through.
    const over = 12;
    let spout: Manifold;
    if (s.spout === 'rim' || s.core) {
      const h = zTop + over - rimZ, r = Math.sqrt(rim.a / Math.PI);
      if (r < 8) warnings.push(`The pouring hole is only ${(2 * r).toFixed(0)} mm wide. Switch the spout to a round hole, or turn the model so a flat face is on top.`);
      const outline: SimplePolygon = rim.p.map(([x, y]) => [x - cx, y - cy]);
      spout = Manifold.extrude([outline], h, 0, 0, 1 + (h * flare) / r).translate([cx, cy, rimZ]);
    } else {
      const r = s.spoutDiameter / 2;
      const disc = CrossSection.circle(r, 96).translate([cx, cy]);
      let z = rimZ, covered = false;
      while (z > b.min[2] + size[2] * 0.6) {
        covered = disc.subtract(m.slice(z)).area() < disc.area() * 0.02;
        if (covered) break;
        z -= Math.max(0.5, size[2] / 200);
      }
      if (!covered) warnings.push('The pouring hole is wider than the top of the model. Reduce its diameter.');
      const h = zTop + over - z;
      spout = Manifold.cylinder(h, r, r + h * flare, 96).translate([cx, cy, z]);
    }
    const off: Vec3 = source.kind === 'vessel' ? [0, 0, 0] : [-s.offsetX, -s.offsetY, 0];
    const unstamped = stampZ === undefined ? undefined : blank.scale(1 / (1 - s.shrinkage / 100)).add(spout).translate(off);
    return { solid: m.add(spout).translate(off), body: m.translate(off), stampZ, unstamped, zMin: b.min[2], zTop, spoutHeight: s.spoutHeight, filledMl, size, axis: [cx + off[0], cy + off[1]] };
  }

  /** Fired width the last stamp was reduced to, if it did not fit. */
  private stampWidth?: number;
  /** Largest fired width that fits. */
  private stampFit?: number;

  /**
   * Presses the stamp into the foot, or raises it inside the foot recess. The
   * walls lean, so the plaster pulls straight down out of the letters.
   */
  private stamped(body: Manifold, stamp: Stamp, warnings: string[]): { body: Manifold; z: number } | undefined {
    const { Manifold, CrossSection } = this.wasm;
    if (!stamp.outline.length) { warnings.push('The stamp is empty. Type some text or choose a logo.'); return undefined; }
    // Mirrored, because it is read from below.
    const art = CrossSection.evenOdd(stamp.outline).mirror([1, 0]).rotate(stamp.turn);
    const { min, max } = body.boundingBox(), zMin = min[2];

    // Find the level surface to stamp: the foot itself, or the ceiling of its recess.
    const foot = body.slice(zMin + 0.02);
    const rings = foot.toPolygons().sort((a, b) => shoelace(b) - shoelace(a));
    if (!rings.length) return undefined;
    const b = new CrossSection([rings[0]]).bounds();
    const middle: Vec2 = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2];
    const open = (z: number) => body.slice(z).windingNumber([middle])[0] === 0;
    let lo = zMin, recessed = false;
    if (open(zMin + 0.02)) {
      recessed = true;
      const limit = zMin + (max[2] - zMin) * 0.3;
      let hi = zMin + 0.5;
      while (hi < limit && open(hi)) hi += 0.5;
      if (hi >= limit) { warnings.push('There is no flat area under the foot for the stamp.'); return undefined; }
      lo = hi - 0.5;
      for (let i = 0; i < 9; i++) { const mid = (lo + hi) / 2; if (open(mid)) lo = mid; else hi = mid; }
      lo = hi;
    }
    const face = lo;
    let room = body.slice(face + 0.05);
    if (recessed) room = room.subtract(body.slice(face - 0.05));
    room = new CrossSection(room.offset(-1.5, 'Round', 2, 32).toPolygons());

    let raised = stamp.raised;
    const depth = raised ? Math.min(stamp.depth, face - zMin - 0.3) : stamp.depth;
    if (raised && depth < 0.4) {
      warnings.push('A raised stamp needs a foot recess deeper than the stamp, or the piece would rock on it. It is pressed in instead.');
      raised = false;
    }
    const deep = raised ? depth : stamp.depth;

    const extent = (c: CrossSection) => { const q = c.bounds(); return Math.max(q.max[0] - q.min[0], q.max[1] - q.min[1]); };
    const longest = extent(art);
    const shrink = (width: number) => {
      while (width * longest > 4) {
        const shape = art.scale(width).translate(middle);
        if (shape.subtract(room).area() <= shape.area() * 0.001) break;
        width *= 0.98;
      }
      return width;
    };
    const fit = room.isEmpty() ? 0 : shrink(extent(room) / longest);
    const width = shrink(Math.min(stamp.width, fit));
    if (width * longest <= 4) { warnings.push('The foot has no room for a stamp.'); return undefined; }
    this.stampWidth = width < stamp.width ? width : undefined;
    this.stampFit = fit;
    const shape = art.scale(width).translate(middle).simplify(0.02);
    const kept = shape.offset(-0.35, 'Round', 2, 16).offset(0.35, 'Round', 2, 16);
    if (kept.area() < shape.area() * 0.85) warnings.push('Parts of the stamp are thinner than 0.7 mm and may not print. Make it larger or bolder.');

    const LAYERS = 5, step = deep / LAYERS, inset = step * Math.tan(15 * RAD);
    const layers: Manifold[] = [];
    for (let i = 0; i < LAYERS; i++) {
      const outline = i ? shape.offset(-inset * i, 'Miter', 2) : shape;
      if (outline.isEmpty()) break;
      // Each layer starts where the widest one does, so they merge cleanly.
      const from = raised ? face - (i + 1) * step : face - 0.5, to = raised ? face + 0.3 : face + (i + 1) * step;
      layers.push(Manifold.extrude(outline, to - from).translate([0, 0, from]));
    }
    const mark = Manifold.union(layers);
    return { body: raised ? body.add(mark) : body.subtract(mark), z: raised ? face - deep : face + deep };
  }

  private foot(c: Cavity): Foot {
    const { Manifold } = this.wasm;
    const zSplit = c.zMin + 0.05;
    const holes = c.body.slice(zSplit).toPolygons().filter(p => shoelace(p) < -0.3).map(p => [...p].reverse());
    if (!holes.length) return { zSplit, holes, bossTop: zSplit };
    const limit = (c.zTop - c.zMin) * 0.4;
    const recess = Manifold.extrude(holes, limit).translate([0, 0, zSplit]).subtract(c.body);
    const touching = recess.decompose().filter(p => p.boundingBox().min[2] < zSplit + 1e-3);
    return { zSplit, holes, bossTop: Math.max(zSplit, ...touching.map(p => p.boundingBox().max[2])) };
  }

  // --------------------------------------------------------------- undercuts

  private sidesOf(n: number, angle: number): Side[] {
    return Array.from({ length: n }, (_, i) => {
      const phi = angle * RAD + (Math.PI / n) * (1 + 2 * i);
      return { phi, d: [Math.cos(phi), Math.sin(phi)], e: [-Math.sin(phi), Math.cos(phi)] };
    });
  }

  private surface(mesh: MeshData): Surface {
    const { positions: v, index: t } = mesh;
    const count = t.length / 3;
    const pos = new Float64Array(count * 9), nrm = new Float64Array(count * 3), area = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < 3; k++) for (let j = 0; j < 3; j++) pos[i * 9 + k * 3 + j] = v[t[i * 3 + k] * 3 + j];
      const p = pos.subarray(i * 9, i * 9 + 9);
      const ux = p[3] - p[0], uy = p[4] - p[1], uz = p[5] - p[2];
      const wx = p[6] - p[0], wy = p[7] - p[1], wz = p[8] - p[2];
      const x = uy * wz - uz * wy, y = uz * wx - ux * wz, z = ux * wy - uy * wx, l = Math.hypot(x, y, z) || 1;
      nrm[i * 3] = x / l; nrm[i * 3 + 1] = y / l; nrm[i * 3 + 2] = z / l;
      area[i] = l / 2;
    }
    return { pos, nrm, area, count };
  }

  /**
   * Percentage of the cavity wall that would lock the cast into the plaster. A
   * face is an undercut when it looks away from the pull of the piece touching it.
   */
  private undercuts(
    surf: Surface, layout: { sides: number; bottom: boolean; splitAngle: number },
    foot: Foot, zTop: number, shift: Vec2 = [0, 0], flags?: Uint8Array,
  ): number {
    const { pos, nrm, area, count } = surf;
    const sides = layout.sides > 1 ? this.sidesOf(layout.sides, layout.splitAngle) : [];
    const cot = layout.sides > 1 ? 1 / Math.tan(Math.PI / layout.sides) : 0;
    const inHole = (x: number, y: number) => foot.holes.some(poly => {
      let hit = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i], [xj, yj] = poly[j];
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
      }
      return hit;
    });
    let total = 0, bad = 0;
    for (let t = 0; t < count; t++) {
      const p = pos.subarray(t * 9, t * 9 + 9);
      if (Math.min(p[2], p[5], p[8]) > zTop - 0.01) continue; // open end of the spout
      const a = area[t], nx = nrm[t * 3], ny = nrm[t * 3 + 1], nz = nrm[t * 3 + 2];
      total += a;
      const zc = (p[2] + p[5] + p[8]) / 3;
      const pulledDown = !sides.length || (layout.bottom && (zc < foot.zSplit ||
        // Nudged into the plaster, since upright walls stand right on the outline.
        (zc < foot.bossTop && inHole((p[0] + p[3] + p[6]) / 3 + nx * 0.02, (p[1] + p[4] + p[7]) / 3 + ny * 0.02))));
      let hit = 0;
      if (pulledDown) {
        if (nz > UNDERCUT_TOL) hit = a;
      } else {
        for (const { d, e } of sides) {
          if (nx * d[0] + ny * d[1] < -UNDERCUT_TOL) hit += a * insideFraction(p, d, e, cot, shift);
        }
      }
      if (hit > a * 0.02) { bad += hit; if (flags) flags[t] = 1; }
    }
    return (100 * bad) / total;
  }

  /** Fewest pieces, and the best way to turn the split, that release the object. */
  suggest(source: Source, s: Settings): Suggestion {
    const c = this.cavity(source, { ...s, offsetX: 0, offsetY: 0 }, [], true);
    const foot = this.foot(c);
    const surf = this.surface(meshOf(c.solid.trimByPlane([0, 0, -1], -c.zTop)));
    const half = Math.min(c.size[0], c.size[1]) / 2;
    const shifts = source.kind === 'vessel' ? [0] : [0, 0.1, -0.1, 0.2, -0.2];
    // Corners and ribs drown out the small foot recess in the score, so settle that one up front.
    const shaped = source.kind === 'vessel' && isShaped(source.vessel);
    let best: Suggestion | undefined;
    for (const sides of [1, 2, 3, 4] as const) {
      for (const bottom of sides === 1 ? [false] : s.stamp ? [true] : shaped ? [foot.holes.length > 0] : [false, true]) {
        let here: Suggestion | undefined;
        for (const k of sides === 2 ? shifts : [0]) {
          for (let a = 0; a < (sides === 1 ? 1 : 360 / sides); a += 5) {
            const offsetX = -Math.sin(a * RAD) * k * half, offsetY = Math.cos(a * RAD) * k * half;
            const u = this.undercuts(surf, { sides, bottom, splitAngle: a }, foot, c.zTop, [offsetX, offsetY]);
            // Small gains do not justify moving away from a simpler split.
            if (!here || u < here.undercutPercent - 0.05) here = { sides, bottom, splitAngle: a, offsetX, offsetY, undercutPercent: u };
          }
        }
        if (here!.undercutPercent < 0.3) return here!;
        if (!best || here!.undercutPercent < best.undercutPercent * 0.75) best = here;
      }
    }
    return best!;
  }

  // ------------------------------------------------------------------ pieces

  build(source: Source, s: Settings): BuildResult {
    const warnings: string[] = [];
    this.coreTrayDraft = s.draft;
    // Walls that swing away need no slant. The plate needs an edge thick enough for the ridge.
    if (s.takeApart) s = { ...s, draft: 0, base: Math.max(s.base, 4) };
    this.footRing = this.stampWidth = this.stampFit = undefined;
    const c = this.cavity(source, s, warnings);
    const foot = this.foot(c);
    // Side pieces slide sideways, which would shear a stamp off. It always needs a bottom piece.
    const bottom = s.sides > 1 && (s.bottom || c.stampZ !== undefined);
    const plug = s.core ? this.plug(c, foot, s) : undefined;
    const parts = s.sides === 1 ? this.dropOut(c, s, plug, warnings) : this.splitMold(c, foot, s, bottom, plug, warnings);

    const cast = c.solid.trimByPlane([0, 0, -1], -c.zTop);
    const object = meshOf(cast);
    const undercut = new Uint8Array(object.index.length / 3);
    const undercutPercent = this.undercuts(this.surface(object), { ...s, bottom }, foot, c.zTop, [0, 0], undercut);
    const k = 1 - s.shrinkage / 100;

    const coreMesh = parts.find(p => p.name === 'Core')?.plaster;
    const core = coreMesh && new this.wasm.Manifold(new this.wasm.Mesh({ numProp: 3, vertProperties: coreMesh.positions, triVerts: coreMesh.index }).merge());
    const clay = core ? cast.subtract(core) : cast;

    let handle: BuildResult['handle'];
    let handleMl = 0;
    if (source.kind === 'vessel' && source.vessel.handle.on && source.vessel.handle.separate) {
      const h = this.handleMold(source.vessel, s, warnings);
      // Show its mold standing next to the main one.
      const beside: Vec3 = [c.size[0] / 2 + h.reach + 4 * s.plaster + 20, 0, c.zMin - h.zMin];
      for (const p of h.parts) move(p.plaster, beside);
      parts.push(...h.parts);
      handle = { joined: meshOf(h.joined.subtract(c.body)), cast: meshOf(h.cast.translate(beside)) };
      handleMl = ml(h.cast.volume());
    }

    // Same outline and height: one set of walls does for both.
    parts.forEach((p, i) => {
      const twin = parts.slice(0, i).find(q => q.assembly && q.assembly.key === p.assembly?.key && !q.sharesWith);
      if (twin) { p.sharesWith = twin.name; p.extras = []; }
    });

    if (c.stampZ !== undefined) {
      const { positions: p, index: t } = object;
      for (let i = 0; i < t.length; i += 3) {
        if ([0, 1, 2].every(j => Math.abs(p[t[i + j] * 3 + 2] - c.stampZ!) < 0.02)) undercut[i / 3] ||= 3;
      }
    }

    let easedMm = 0;
    if (source.kind === 'vessel' && isShaped(source.vessel) && source.vessel.ease && s.sides > 1) {
      const radius = surfaceRadius(source.vessel), { handle } = source.vessel, { positions: p, index: t } = object;
      for (let i = 0; i < t.length; i += 3) {
        const [x, y, z] = [0, 1, 2].map(j => (p[t[i] * 3 + j] + p[t[i + 1] * 3 + j] + p[t[i + 2] * 3 + j]) / 3);
        if (z < 1 || z > c.size[2] - 0.1 || (handle.on && !handle.separate && x > 0 && Math.abs(y) < (handle.width * handleSize(handle)) / 2 / k + 1)) continue;
        // The least at its corners: between them, steep grooves are cut short without being filled.
        const gain = Math.min(...[0, 1, 2].map(j => {
          const [a, b, c] = [0, 1, 2].map(i3 => p[t[i + j] * 3 + i3]);
          return Math.hypot(a, b) - radius(Math.atan2(b, a), c * k) / k;
        }));
        if (gain > 0.4 && !undercut[i / 3]) undercut[i / 3] = 2;
        easedMm = Math.max(easedMm, gain);
      }
    }
    return {
      easedMm, cast: meshOf(clay), thickest: plug?.thickest, stampWidth: this.stampWidth, stampFit: this.stampFit, handle, section: this.claySection(c, s.clayWall, core), footRing: this.footRing,
      object, undercut, undercutPercent, parts, warnings,
      moldSize: c.size, firedSize: [c.size[0] * k, c.size[1] * k, c.size[2] * k],
      filledMl: c.filledMl, slipMl: ml(clay.volume()) + handleMl,
    };
  }

  /** Convex block under an outline, widening with depth so it leaves its tray. */
  private plate(outline: CrossSection, zFace: number, depth: number, grow: number): Manifold {
    const ring = (o: CrossSection, z: number): Vec3[] => o.toPolygons().flat().map(([x, y]) => [x, y, z]);
    return this.wasm.Manifold.hull([
      ...ring(outline, zFace),
      ...ring(grow > 0 ? outline.offset(grow, 'Miter', 4) : outline, zFace - depth),
    ]);
  }

  /** Keeps the main body and reports plaster that the cavity cuts loose. */
  private mainBody(m: Manifold, name: string, warnings: string[]): Manifold {
    const pieces = m.decompose();
    if (pieces.length < 2) return m;
    const main = pieces.reduce((a, b) => (b.volume() > a.volume() ? b : a));
    const lost = pieces.reduce((a, b) => a + b.volume(), 0) - main.volume();
    if (lost > 200) warnings.push(`${name}: ${ml(lost).toFixed(1)} ml of plaster is cut off from the rest of the piece and was left out. Try a different split.`);
    return main;
  }

  private dropOut(c: Cavity, s: Settings, plug: ReturnType<Kernel['plug']> | undefined, warnings: string[]): PartResult[] {
    const { Manifold } = this.wasm;
    const tan = Math.tan(s.draft * RAD);
    const outline = c.solid.trimByPlane([0, 0, -1], -c.zTop).project().hull().offset(s.plaster, 'Round', 2, 96).simplify(0.01);
    const depth = c.zTop - c.zMin + s.plaster;
    let piece = this.plate(outline, c.zTop, depth + 2, tan * (depth + 2)).subtract(c.solid);
    const results: PartResult[] = [];
    if (plug) {
      const { min, max } = outline.bounds();
      const arms = [{ dir: [1, 0] as Vec2, length: max[0] }, { dir: [-1, 0] as Vec2, length: -min[0] }];
      // Domes under the arms sit in dimples on top of the mold.
      const r = Math.min(s.keyRadius, (s.plaster - 6) / 2), R = r / Math.sin(60 * RAD);
      const dome = (a: typeof arms[0], grow: number) => Manifold.sphere(R + grow, 64)
        .translate([a.dir[0] * (a.length - r - 3), 0, c.zTop + R / 2]).trimByPlane([0, 0, -1], -(c.zTop + (grow ? 0.5 : EPS)));
      for (const a of arms) piece = piece.subtract(dome(a, s.keyClearance));
      results.push(this.corePiece(c, plug, arms, arms.map(a => dome(a, 0)), s, warnings));
    }
    const tray = this.plate(outline.offset(s.wall, 'Round', 2, 96), c.zTop + s.base, depth + s.base, tan * depth);
    return [this.finish('Mold', this.mainBody(piece, 'Mold', warnings), tray, [0, 0, -1], flip(c.zTop + s.base), depth + s.base, s), ...results];
  }

  private splitMold(c: Cavity, foot: Foot, s: Settings, hasBottom: boolean, plug: ReturnType<Kernel['plug']> | undefined, warnings: string[]): PartResult[] {
    const { Manifold, CrossSection } = this.wasm;
    const tan = Math.tan(s.draft * RAD);
    const n = s.sides, half = Math.PI / n, sin = Math.sin(half), cos = Math.cos(half);
    const sides = this.sidesOf(n, s.splitAngle);
    const zLo = hasBottom ? foot.zSplit : c.zMin - s.plaster;
    const at = (p: Side, x: number, h: number, z: number): Vec3 => [p.e[0] * x + p.d[0] * h, p.e[1] * x + p.d[1] * h, z];
    const wedge = (m: Manifold, p: Side) => {
      for (const k of [cos, -cos]) m = m.trimByPlane([p.d[0] * sin - p.e[0] * k, p.d[1] * sin - p.e[1] * k, 0], 0);
      return m;
    };

    // How far the cavity reaches across (x) and along the pull (h) of each piece.
    const reach = sides.map((p, i) => {
      const part = wedge(c.solid, p);
      if (part.isEmpty()) throw new Error(`Side ${i + 1} does not touch the object. Move the split back towards the middle.`);
      const b = part.transform(toLocal(p)).boundingBox();
      return { lo: b.min[0], hi: b.max[0], h: b.max[2] };
    });
    // Neighbouring pieces share a parting face, so both get the same length.
    const right = sides.map((_, i) => Math.max(reach[i].hi, -reach[(i + 1) % n].lo, 0) + s.plaster);
    const left = sides.map((_, i) => right[(i + n - 1) % n]);
    const depth = sides.map((_, i) => Math.max(reach[i].h + s.plaster, n > 2 ? (Math.max(left[i], right[i]) * cos) / sin + 8 : 0));

    /** Block from depth h0 to h1, widening along the pull. Faces that meet a bottom piece or a core stay flat. */
    const block = (i: number, h0: number, h1: number, pad: number) => {
      const rect = (h: number): Vec3[] => {
        const g = tan * Math.max(h, 0) + pad;
        const lo = zLo - (hasBottom ? pad : g), hi = c.zTop + (plug ? pad : g);
        return ([[-left[i] - g, lo], [right[i] + g, lo], [right[i] + g, hi], [-left[i] - g, hi]] as Vec2[])
          .map(([x, z]) => at(sides[i], x, h, z));
      };
      return Manifold.hull([...rect(h0), ...rect(h1)]);
    };
    const plaster = sides.map((p, i) => wedge(block(i, 0, depth[i] + 2, 0), p));
    if (foot.bossTop > foot.zSplit && hasBottom) {
      const recess = Manifold.extrude(foot.holes, foot.bossTop - foot.zSplit + 1.01).translate([0, 0, foot.zSplit - 1]);
      plaster.forEach((m, i) => { plaster[i] = m.subtract(recess); });
    }
    plaster.forEach((m, i) => { plaster[i] = m.subtract(c.solid); });

    // Keys between neighbours: domes shallow enough to slide out at the pull angle.
    const slope = Math.min(60, half / RAD - 5) * RAD;
    let keyDepth = 0;
    for (let j = 0; j < n; j++) {
      const next = (j + 1) % n;
      const psi = sides[j].phi + half;
      const u: Vec2 = [Math.cos(psi), Math.sin(psi)], m: Vec2 = [-u[1], u[0]];
      // World to parting face: (along the face, up, away from the neighbour).
      const toFace: Mat4 = [u[0], 0, -m[0], 0, u[1], 0, -m[1], 0, 0, 1, 0, 0, 0, 0, 0, 1];
      const section = c.solid.transform(toFace).slice(1e-4);
      const length = right[j] / sin;
      let spots: Vec2[] = [], r = s.keyRadius;
      for (; r >= 3; r *= 0.8) {
        const gap = r + 2.5, w = length - gap - 4, h = c.zTop - zLo - 2 * gap;
        if (w <= 0 || h <= 0) continue;
        const pts = CrossSection.square([w, h]).translate([4, zLo + gap])
          .subtract(section.offset(gap, 'Round', 2, 32)).toPolygons().flat();
        if (!pts.length) continue;
        const best = (f: (p: Vec2) => number) => pts.reduce((a, b) => (f(b) > f(a) ? b : a));
        const hi = best(([x, z]) => z + x * 0.5), lo = best(([x, z]) => -z + x * 0.5);
        spots = Math.hypot(hi[0] - lo[0], hi[1] - lo[1]) > 3 * r ? [hi, lo] : [lo];
        break;
      }
      if (!spots.length) warnings.push('No room for alignment keys on one parting face. Increase the plaster thickness.');
      spots.forEach(([x, z], k) => {
        // Alternate which piece carries the dome so the mold only closes one way.
        const [giver, taker, dir] = k === 0 ? [j, next, 1] : [next, j, -1];
        const R = r / Math.sin(slope), back = R * Math.cos(slope);
        keyDepth = Math.max(keyDepth, R - back);
        const dome = (grow: number, overlap: number) =>
          Manifold.sphere(R + grow, 64).translate([u[0] * x - dir * m[0] * back, u[1] * x - dir * m[1] * back, z])
            .trimByPlane([dir * m[0], dir * m[1], 0], -overlap);
        plaster[giver] = plaster[giver].add(dome(0, 0.02));
        plaster[taker] = plaster[taker].subtract(dome(s.keyClearance, 0.5));
      });
    }

    const results: PartResult[] = [];
    if (plug) {
      // One arm over each seam, except that four sides would leave no room to pour.
      const seams = sides.map((_, j) => j).filter(j => n < 4 || j % 2 === 0);
      const arms = seams.map((j): { dir: Vec2; length: number } => {
        const psi = sides[j].phi + half;
        return { dir: [Math.cos(psi), Math.sin(psi)], length: right[j] / sin };
      });
      const stem = plug.outline[plug.outline.length - 1][0] + s.spoutHeight * Math.tan(s.coreDraft * RAD);
      const across = (armHalf(stem, arms.length) - 3) / sin, kr = s.keyRadius * 0.8, keys: Manifold[] = [];
      if (s.plaster >= 2 * kr + 6) {
        for (const j of seams) for (const [i, side] of [[j, 1], [(j + 1) % n, -1]]) {
          const x = side * (right[j] - kr - 3), start = Math.abs(x) * cos / sin;
          const ridge = (grow: number) => wedge(this.ridge(sides[i], x, start - kr * cos / sin - 2, Math.min(start + across, depth[i] - 6), c.zTop, -1, kr, grow), sides[i]);
          // Only what is under an arm, so nothing hangs past the edge of the core.
          const arm = arms[seams.indexOf(j)], hw = armHalf(stem, arms.length) - 1;
          const under = Manifold.cube([arm.length - 2, 2 * hw, 20]).translate([0, -hw, c.zTop - 10])
            .rotate([0, 0, Math.atan2(arm.dir[1], arm.dir[0]) / RAD]);
          keys.push(ridge(0).intersect(under));
          plaster[i] = plaster[i].subtract(ridge(s.keyClearance));
        }
      } else {
        warnings.push('The plaster is too thin for ridges that locate the core. Increase it or use smaller keys.');
      }
      results.push(this.corePiece(c, plug, arms, keys, s, warnings));
    }
    if (hasBottom) results.push(this.bottomPiece(c, foot, s, sides, left, right, depth, at, wedge, plaster, warnings));

    const base = Math.max(s.base, keyDepth + 1.2);
    const pieces = sides.map((p, i) => {
      const name = `Side ${i + 1}`;
      const local = toLocal(p);
      local[14] = base;
      const tray = block(i, -base, depth[i], s.wall);
      return this.finish(name, this.mainBody(plaster[i], name, warnings), tray, [p.d[0], p.d[1], 0], local, depth[i] + base, s);
    });
    return [...pieces, ...results];
  }

  /**
   * Alignment ridge on a level face at height z, standing up (dir 1) or hanging
   * down (dir -1). It narrows along the pull so a side piece slides off it.
   */
  private ridge(p: Side, x: number, start: number, end: number, z: number, dir: 1 | -1, kr: number, grow: number): Manifold {
    const arch = (h: number, k: number): Vec3[] => {
      const at = (u: number, up: number): Vec3 => [p.e[0] * u + p.d[0] * h, p.e[1] * u + p.d[1] * h, z + dir * up];
      return [
        ...Array.from({ length: 13 }, (_, q) => {
          const a = (q / 12) * Math.PI;
          return at(x + Math.cos(a) * (kr * k + grow), Math.sin(a) * (kr * 0.5 * k + grow));
        }),
        at(x + kr * k + grow, -0.5), at(x - kr * k - grow, -0.5),
      ];
    };
    return this.wasm.Manifold.hull([...arch(start, 1), ...arch(end + grow, 0.85)]);
  }

  /** Also cuts the matching grooves into the side pieces. */
  private bottomPiece(
    c: Cavity, foot: Foot, s: Settings, sides: Side[], left: number[], right: number[], depth: number[],
    at: (p: Side, x: number, h: number, z: number) => Vec3, wedge: (m: Manifold, p: Side) => Manifold,
    plaster: Manifold[], warnings: string[],
  ): PartResult {
    const { Manifold, CrossSection } = this.wasm;
    const tan = Math.tan(s.draft * RAD), cot = 1 / Math.tan(Math.PI / sides.length), z = foot.zSplit;
    const corners = sides.flatMap((p, i) => {
      const h = depth[i], g = tan * h;
      return ([[-left[i] - g, h], [right[i] + g, h], [-left[i], left[i] * cot], [right[i], right[i] * cot]] as Vec2[])
        .map(([x, hh]) => at(p, x, hh, 0).slice(0, 2) as Vec2);
    });
    const outline = CrossSection.hull([corners]);
    let bottom = this.plate(outline, z, s.plaster + 2, tan * (s.plaster + 2));
    if (foot.bossTop > z) {
      const boss = Manifold.extrude(foot.holes, foot.bossTop - z + EPS).translate([0, 0, z - EPS]).subtract(c.body);
      bottom = Manifold.union([bottom, ...boss.decompose().filter(p => p.boundingBox().min[2] < z)]);
    }
    // Ridges start at the parting faces, beside the cavity, and narrow along the
    // pull, so each side slides off them both here and in its tray.
    const kr = s.keyRadius * 0.8, kd = kr * 0.5;
    let ridgeTop = 0;
    if (s.plaster < 2 * kr + 6) {
      warnings.push('The plaster is too thin for alignment ridges on the bottom piece. Increase it or use smaller keys.');
    } else {
      ridgeTop = kd;
      sides.forEach((p, i) => {
        for (const x of [right[i] - kr - 3, 3 + kr - left[i]]) {
          const start = Math.abs(x) * cot, end = Math.min(start + 22, depth[i] - 6);
          const ridge = (grow: number) => wedge(this.ridge(p, x, start - kr * cot - 2, end, z, 1, kr, grow), p);
          bottom = bottom.add(ridge(0));
          plaster[i] = plaster[i].subtract(ridge(s.keyClearance));
        }
      });
    }
    const base = Math.max(s.base, Math.max(foot.bossTop - z, ridgeTop) + 1.2);
    const tray = this.plate(outline.offset(s.wall, 'Miter', 4), z + base, s.plaster + base, tan * s.plaster);
    return this.finish('Bottom', this.mainBody(bottom.subtract(c.body), 'Bottom', warnings), tray, [0, 0, -1], flip(z + base), s.plaster + base, s);
  }

  /** Turns a plaster piece (running past its fill line) into tray and plaster meshes. */
  private finish(name: string, piece: Manifold, outer: Manifold, pull: Vec3, toPrint: Mat4, fill: number, s: Settings, axis?: Vec2): PartResult {
    const poured = piece.transform(toPrint);
    if (s.takeApart) return this.finishOpen(name, poured, pull, toPrint, fill, s);
    let form = outer.transform(toPrint).subtract(poured);
    const shells = form.decompose();
    if (shells.length > 1) form = this.wasm.Manifold.union(shells.filter(x => x.volume() > 1));

    const plaster = poured.trimByPlane([0, 0, -1], -fill);
    const cut = this.cutUp(form, s, { poured, axis });
    const whole = cut?.whole ?? form, lowered = plaster.translate([0, 0, cut?.raised ?? 0]);
    const trapped = Math.max(cut?.clash ?? 0, ...[1, 5].map(lift => lowered.translate([0, 0, lift]).intersect(whole).volume()));

    return {
      ...this.lay(name, cut?.pieces[0] ?? form, s), pull, trapped, plasterMl: ml(plaster.volume()), extras: [],
      pieces: cut ? this.cutPrints('Tray', cut, s) : [],
      plaster: meshOf(plaster.transform(inverse(toPrint))),
    };
  }

  /** Whether a print fits in any of the turns that lay tries. */
  private fitsBed(form: Manifold, s: Settings, margin = 0): boolean {
    for (let a = 0; a <= 90; a += 5) {
      const { min, max } = form.rotate([0, 0, a]).boundingBox();
      if (max.every((v, i) => v - min[i] <= s.bed[i] - (i < 2 ? 2 * margin : 0))) return true;
    }
    return false;
  }

  /** Dovetail rail standing on z = 0, pointing along x from r0. Wider at the bottom, so a clip tightens as it slides down. */
  private rail(r0: number, inner: number, height: number, grow: number): Manifold {
    const taper = Math.min(0.015, 1.2 / height);
    return this.wasm.Manifold.extrude(new this.wasm.CrossSection([[
      [inner, -NECK], [r0, -NECK], [r0 + REACH, -TIP], [r0 + REACH, TIP], [r0, NECK], [inner, NECK],
    ]]).offset(grow, 'Miter', 4), height, 0, 0, [1, 1 - (taper * height) / TIP]);
  }

  /** Clip for such a rail, in pieces if it is longer than the bed. */
  private clip(r0: number, height: number, s: Settings): Manifold[] {
    const long = Math.max(height - 14, height * 0.6), up = (height - long) / 2, wide = TIP + s.clipGap + LIP;
    const whole = this.wasm.Manifold.cube([REACH + s.clipGap + LIP - 0.3, 2 * wide, long]).translate([r0 + 0.3, -wide, up])
      .subtract(this.rail(r0, -3, height, s.clipGap));
    const n = Math.ceil(long / (Math.max(s.bed[0], s.bed[1]) - 2 * MARGIN));
    // Not cut where the walls are, so a clip bridges every joint.
    const at = (i: number) => up + (long * (i - (i > 0 && i < n ? 0.2 : 0))) / n;
    return Array.from({ length: n }, (_, i) => (n === 1 ? whole : whole.trimByPlane([0, 0, 1], at(i) + 0.1).trimByPlane([0, 0, -1], 0.1 - at(i + 1))));
  }

  /** Clips lying on their backs, side by side, on as many beds as they need. */
  private clipPrints(clip: Manifold[], count: number, s: Settings): Print[] {
    const flat = clip.map(m => m.rotate([0, 90, 0])), all = Array.from({ length: count }, () => flat).flat();
    const pitch = 2 * (TIP + s.clipGap + LIP) + 6, room = Math.max(Math.floor((Math.min(s.bed[0], s.bed[1]) - 2 * MARGIN + 6) / pitch), 1);
    const beds = Math.ceil(all.length / room);
    return Array.from({ length: beds }, (_, b) => this.lay(beds > 1 ? `Clips ${b + 1}` : 'Clips',
      this.wasm.Manifold.union(all.slice(b * room, (b + 1) * room).map((m, i) => {
        const q = m.boundingBox();
        return m.translate([-q.min[0], i * pitch, -q.min[2]]);
      })), s));
  }

  /** Collar around a joint between stacked pieces. It belongs to the lower one, and the upper one drops into it. */
  private collar(form: Manifold, h: number, keepOut: Manifold[]): Manifold {
    const { Manifold, CrossSection } = this.wasm, GAP = 0.15, THICK = 2, STEP = 0.2;
    const outer = (z: number) => new CrossSection(form.slice(z).toPolygons().filter(p => shoelace(p) > 0));
    const layers: Manifold[] = [];
    for (let z = h - 4; z < h + 6 - 1e-6; z += STEP) {
      const o = outer(z + STEP / 2), grow = Math.min(GAP + THICK, (z - (h - 4) + STEP) * 0.6);
      // The inner side only opens up above the joint.
      const ring = o.offset(grow, 'Round', 2, 64).subtract(z < h - 1e-6 ? o.offset(-0.3, 'Miter', 4) : outer(z + STEP).add(o).offset(GAP, 'Round', 2, 64));
      layers.push(Manifold.extrude(ring, STEP + (z + STEP < h + 6 - 1e-6 ? 0.01 : 0)).translate([0, 0, z]));
    }
    return keepOut.reduce((m, k) => m.subtract(k), Manifold.union(layers));
  }

  /** Heights at which something this tall is cut. */
  private levels(height: number, s: Settings): number[] {
    if (height <= s.bed[2]) return [];
    const n = Math.ceil(height / (s.bed[2] - 8));
    return Array.from({ length: n - 1 }, (_, i) => (height * (i + 1)) / n);
  }

  /**
   * Cuts a plate or tray that is larger than the bed into a grid of pieces.
   * Bow-tie keys in the underside and pins in the cut faces join them. A tray
   * with its own walls (shell given) also gets a rail and a clip where a cut
   * runs through a wall, and collars between stacked pieces.
   */
  private cutUp(form: Manifold, s: Settings, shell?: { poured: Manifold; axis?: Vec2 }) {
    if (this.fitsBed(form, s)) return undefined;
    const { Manifold, CrossSection } = this.wasm;
    // The keys need a thicker floor than a one-piece tray has.
    const raised = shell ? Math.max(BOW.deep + 1.4 - s.base, 0) : 0;
    if (raised) form = form.translate([0, 0, raised]).add(Manifold.extrude(form.slice(0.02), raised + 0.02));
    const poured = shell?.poured.translate([0, 0, raised]);
    const b = form.boundingBox(), size = [0, 1].map(i => b.max[i] - b.min[i]), H = b.max[2], zs = this.levels(H, s);
    const most = shell?.axis ? 2 : 5;
    const cutsAt = (axis: 0 | 1, n: number) => n === 2 && shell?.axis ? [shell.axis[axis]]
      : Array.from({ length: n - 1 }, (_, i) => b.min[axis] + (size[axis] * (i + 1)) / n);
    const counts: [number, number][] = [];
    for (let i = 1; i <= most; i++) for (let j = 1; j <= most; j++) if (i * j <= 12) counts.push([i, j]);
    const longest = ([i, j]: [number, number]) => Math.max(size[0] / i, size[1] / j);
    counts.sort((p, q) => p[0] * p[1] - q[0] * q[1] || longest(p) - longest(q));

    // Hopeless grids are ruled out without building them.
    const across = Math.hypot(s.bed[0], s.bed[1]), narrow = Math.max(s.bed[0], s.bed[1]);
    for (const [nx, ny] of counts) {
      if (!shell?.axis && (longest([nx, ny]) > across || Math.min(size[0] / nx, size[1] / ny) > narrow)) continue;
      const planes = [...cutsAt(0, nx).map(at => ({ axis: 0 as const, at })), ...cutsAt(1, ny).map(at => ({ axis: 1 as const, at }))];
      const split = (m: Manifold, heights = zs): Manifold[] => {
        let cells = [m];
        const cut = (n: Vec3, at: number) => {
          cells = cells.flatMap(c => [c.trimByPlane(n.map(v => -v) as Vec3, 0.05 - at), c.trimByPlane(n, at + 0.05)]).filter(c => !c.isEmpty());
        };
        for (const { axis, at } of planes) cut(axis ? [0, 1, 0] : [1, 0, 0], at);
        // Stacked pieces rest on each other without a gap.
        for (const z of heights) cells = cells.flatMap(c => [c.trimByPlane([0, 0, -1], -z), c.trimByPlane([0, 0, 1], z)]).filter(c => !c.isEmpty());
        return cells.flatMap(c => c.decompose()).filter(c => c.volume() > 5);
      };
      let whole = form;
      const seams: { place: (m: Manifold) => Manifold; r0: number }[] = [];
      if (shell) {
        for (const { axis, at } of planes) {
          const near = form.trimByPlane(axis ? [0, 1, 0] : [1, 0, 0], at - 12).trimByPlane(axis ? [0, -1, 0] : [-1, 0, 0], -at - 12);
          const q = near.boundingBox(), foot = near.slice(0.02).bounds(), across = axis ? 0 : 1;
          for (const k of [1, -1]) {
            const reach = k > 0 ? q.max[across] : -q.min[across], low = k > 0 ? foot.max[across] : -foot.min[across];
            const angle = axis ? (k > 0 ? 0 : 180) : 90 * k;
            const place = (m: Manifold) => m.rotate([0, 0, angle]).translate(axis ? [0, at, 0] : [at, 0, 0]);
            const r0 = reach + 2;
            seams.push({ place, r0 });
            whole = whole.add(place(this.rail(r0, low - 3, H, 0)));
          }
        }
        whole = whole.subtract(poured!);
      }
      if (!split(whole).every(c => this.fitsBed(c, s, MARGIN) && (zs.length > 0 || c.boundingBox().min[2] < 0.01))) continue;

      const within = (m: Manifold, inside: Manifold) => inside.intersect(m).volume() > m.volume() * 0.9995;
      const joiners: { placed: Manifold; hole: Manifold; flat: Manifold }[] = [];

      // Keys along every cut, clear of the dimples and of each other.
      const bow = (grow: number, deep: number) => Manifold.extrude(new CrossSection([[
        [-BOW.long, -BOW.end], [0, -BOW.waist], [BOW.long, -BOW.end], [BOW.long, BOW.end], [0, BOW.waist], [-BOW.long, BOW.end],
      ]]).offset(grow, 'Miter', 4), deep);
      const floor = whole.trimByPlane([0, 0, -1], -(BOW.deep + 1.2));
      for (const { axis, at } of planes) {
        const along = axis ? 0 : 1;
        const place = (m: Manifold, v: number) => (axis ? m.rotate([0, 0, 90]).translate([v, at, 0]) : m.translate([at, v, 0]));
        const cross = planes.filter(p => p.axis !== axis).map(p => p.at);
        let last = -Infinity;
        for (let v = b.min[along] + BOW.end + 3; v < b.max[along] - BOW.end - 3; v += 4) {
          if (v - last < 40 || cross.some(c => Math.abs(c - v) < BOW.long + BOW.end + 3) || !within(place(bow(1.5, BOW.deep + 1.2), v), floor)) continue;
          last = v;
          joiners.push({ placed: place(bow(0, BOW.deep - 0.3), v), hole: place(bow(0.12, BOW.deep + 0.5), v).translate([0, 0, -0.5]), flat: bow(0, BOW.deep - 0.3) });
        }
      }

      // Octagonal pins, so holes print without supports whichever way they run.
      const pin = (grow: number, half: number) => Manifold.cylinder(2 * half, (PIN.r + grow) / Math.cos(Math.PI / 8), undefined, 8, true).rotate([0, 0, 22.5]);
      const pins = (section: CrossSection, place: (m: Manifold, p: Vec2) => Manifold) => {
        for (const area of section.offset(-PIN.r - 2.2, 'Round', 2, 16).decompose()) {
          const pts = area.toPolygons().flat(), chosen: Vec2[] = [];
          const gap = (p: Vec2) => Math.min(...chosen.map(c => Math.hypot(c[0] - p[0], c[1] - p[1])));
          const { min, max } = area.bounds();
          chosen.push([min[0] - 1e4, (min[1] + max[1]) / 2]); // farthest first, starting from one side
          for (let found = 0, tries = 0; found < 2 && tries < 12 && pts.length; tries++) {
            const p = pts.reduce((a, c) => (gap(c) > gap(a) ? c : a));
            if (gap(p) < 20) break;
            pts.splice(pts.indexOf(p), 1);
            if (!within(place(pin(1.4, PIN.half + 2), p), whole)) continue;
            if (!found) chosen.length = 0;
            found++;
            chosen.push(p);
            joiners.push({ placed: place(pin(0, PIN.half), p), hole: place(pin(0.12, PIN.half + 0.6), p), flat: pin(0, PIN.half).rotate([90, 0, 0]).translate([0, 0, PIN.r]) });
          }
        }
      };
      for (const { axis, at } of planes) {
        // Cut face as (along, up).
        const turn: Mat4 = axis ? [1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, -at, 1] : [0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -at, 1];
        const face = whole.transform(turn).slice(1e-4);
        const bounds = [b.min[axis ? 0 : 1], ...planes.filter(p => p.axis !== axis).map(p => p.at), b.max[axis ? 0 : 1]];
        const tiers = [BOW.deep + 1, ...zs, H];
        for (let i = 0; i + 1 < bounds.length; i++) for (let j = 0; j + 1 < tiers.length; j++) {
          const w = bounds[i + 1] - bounds[i], h = tiers[j + 1] - tiers[j];
          pins(face.intersect(CrossSection.square([w - 8, h]).translate([bounds[i] + 4, tiers[j]])),
            (m, [v, z]) => (axis ? m.rotate([90, 0, 0]).translate([v, at, z]) : m.rotate([0, 90, 0]).translate([at, v, z])));
        }
      }
      const lanes = (axis: 0 | 1) => [b.min[axis] - 50, ...planes.filter(p => p.axis === axis).map(p => p.at), b.max[axis] + 50];
      for (const z of zs) {
        const face = whole.slice(z), X = lanes(0), Y = lanes(1);
        for (let i = 0; i + 1 < X.length; i++) for (let j = 0; j + 1 < Y.length; j++) {
          pins(face.intersect(CrossSection.square([X[i + 1] - X[i] - 4, Y[j + 1] - Y[j] - 4]).translate([X[i] + 2, Y[j] + 2])),
            (m, [x, y]) => m.translate([x, y, z]));
        }
      }

      if (joiners.length) whole = whole.subtract(Manifold.union(joiners.map(j => j.hole)));
      const clip = seams.length ? this.clip(0, H, s) : [];
      const onRail = seams.map(({ place, r0 }) => place(Manifold.union(clip).translate([r0, 0, 0])));
      let pieces = split(whole);
      if (shell) {
        const keepOut = seams.map(({ place, r0 }) => place(Manifold.cube([40, 26, H]).translate([r0 - 1, -13, 0])));
        for (const z of zs) {
          const parts = split(this.collar(whole, z, keepOut), []);
          pieces = pieces.map(p => {
            const q = p.boundingBox();
            if (Math.abs(q.max[2] - z) > 0.01) return p;
            const mine = parts.filter(c => { const a = c.boundingBox(), m = [0, 1].map(i => (a.min[i] + a.max[i]) / 2); return m.every((v, i) => v > q.min[i] - 3 && v < q.max[i] + 3); });
            return Manifold.union([p, ...mine]);
          });
        }
      }
      const placed = [...joiners.map(j => j.placed), ...onRail], joined = Manifold.union(pieces);
      const clash = Math.max(0, ...placed.map(m => m.intersect(joined).volume()));
      return { pieces, whole, raised, clash, joiners: joiners.map(j => j.flat), clip, clips: seams.length, planes };
    }
    return undefined;
  }

  /** Every print after the first for something that was cut. */
  private cutPrints(name: string, cut: NonNullable<ReturnType<Kernel['cutUp']>>, s: Settings): Print[] {
    const prints = cut.pieces.slice(1).map((m, i) => this.lay(`${name} ${i + 2}`, m, s));
    if (cut.joiners.length) {
      const across = Math.floor((Math.min(s.bed[0], s.bed[1]) - 2 * MARGIN) / 30);
      prints.push(this.lay('Joiners', this.wasm.Manifold.union(cut.joiners.map((m, i) => m.translate([(i % across) * 30, Math.floor(i / across) * 22, 0]))), s));
    }
    if (cut.clips) prints.push(...this.clipPrints(cut.clip, cut.clips, s));
    return prints;
  }

  /**
   * Extra seams for walls too long for the bed. Follows the outline from one
   * seam to the next and cuts where it is straight, away from the plate's cuts.
   */
  private wallCuts(path: Vec2[], s: Settings, planes: { axis: 0 | 1; at: number }[]): Seam[] | undefined {
    const out = s.wall + 2.2 + REACH, STEP = 4;
    const at: number[] = [0];
    for (let i = 1; i < path.length; i++) at.push(at[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
    const total = at[at.length - 1], n = Math.ceil(total / STEP);
    const point = (d: number): { p: Vec2; n: Vec2 } => {
      d = Math.min(Math.max(d, 0), total);
      let i = 1;
      while (i < path.length - 1 && at[i] < d) i++;
      const [x, y] = path[i - 1], [u, v] = path[i], len = at[i] - at[i - 1] || 1, f = (d - at[i - 1]) / len;
      return { p: [x + (u - x) * f, y + (v - y) * f], n: [(v - y) / len, -(u - x) / len] };
    };
    const spots = Array.from({ length: n + 1 }, (_, i) => point((i / n) * total));
    const straight = (i: number) => {
      const d = (i / n) * total;
      if (d < 22 || d > total - 22) return false;
      if (planes.some(q => Math.abs(spots[i].p[q.axis] - q.at) < 14)) return false;
      const a = point(d - 14).n, c = point(d + 14).n;
      return a[0] * c[0] + a[1] * c[1] > Math.cos(22 * RAD);
    };
    const room = [s.bed[0] - 2 * MARGIN, s.bed[1] - 2 * MARGIN];
    const fits = (i: number, j: number) => {
      if (Math.hypot(spots[j].p[0] - spots[i].p[0], spots[j].p[1] - spots[i].p[1]) > Math.hypot(...room)) return false;
      const pts = spots.slice(i, j + 1).flatMap(({ p, n: q }): Vec2[] => [p, [p[0] + q[0] * out, p[1] + q[1] * out]]);
      for (let a = 0; a <= 90; a += 5) {
        const c = Math.cos(a * RAD), t = Math.sin(a * RAD);
        const x = pts.map(p => p[0] * c - p[1] * t), y = pts.map(p => p[0] * t + p[1] * c);
        // Half a rail sticks out at either end.
        if (Math.max(...x) - Math.min(...x) + 12 <= room[0] && Math.max(...y) - Math.min(...y) + 12 <= room[1]) return true;
      }
      return false;
    };
    /** Farthest cuts first, with no piece longer than cap. */
    const walk = (cap: number): number[] | undefined => {
      const cuts: number[] = [];
      for (let from = 0; ;) {
        const good = (j: number) => ((j - from) / n) * total <= cap && fits(from, j);
        if (good(n)) return cuts;
        let next = -1;
        for (let j = n - 1; j > from + 3; j--) if (straight(j) && good(j)) { next = j; break; }
        if (next < 0 || cuts.length > 8) return undefined;
        cuts.push(next);
        from = next;
      }
    };
    let best = walk(Infinity);
    // Same number of pieces, but about equally long.
    if (best?.length) {
      let lo = total / (best.length + 1), hi = total;
      while (hi - lo > 4) { const cap = (lo + hi) / 2, w = walk(cap); if (w && w.length <= best.length) { best = w; hi = cap; } else lo = cap; }
    }
    return best?.map(i => ({ p: spots[i].p, dir: spots[i].n }));
  }

  /** Centres a print on the bed, and turns it only if it does not fit straight. */
  private lay(name: string, form: Manifold, s: Settings): Print {
    const spin = (a: number) => {
      const b = form.rotate([0, 0, a]).boundingBox();
      return { a, size: [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]] as Vec3 };
    };
    const ok = (d: Vec3) => d.every((v, i) => v <= s.bed[i]);
    let turn = spin(0);
    for (let a = 90; a > 0 && !ok(turn.size); a -= 5) { const t = spin(a); if (ok(t.size)) turn = t; }
    form = form.rotate([0, 0, turn.a]);
    const b = form.boundingBox();
    form = form.translate([-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2, -b.min[2]]);
    return { name, size: turn.size, fits: ok(turn.size), form: meshOf(form) };
  }

  /**
   * Tray that comes apart: a face plate, two wall halves that grip a ridge
   * around its edge, and two clips that slide down over the seams. The seams sit
   * at the far ends of the outline, so both halves pull straight off. Walls too
   * long for the bed get more seams and clips, and the plate is cut up and keyed.
   */
  private finishOpen(name: string, poured: Manifold, pull: Vec3, toPrint: Mat4, fill: number, s: Settings): PartResult {
    const { Manifold, CrossSection } = this.wasm;
    const outline = poured.project().hull();
    const prism = (o: CrossSection, from: number, to: number) => Manifold.extrude(o, to - from).translate([0, 0, from]);
    const biggest = (m: Manifold) => m.decompose().reduce((a, b) => (b.volume() > a.volume() ? b : a));

    // Ridge around the plate, sloped at 45 degrees both ways.
    const RIDGE = 1.2, MID = 2;
    const ridge = (grow: number) => Manifold.hull([
      [outline.offset(-0.01, 'Miter', 4), MID - RIDGE - grow], [outline.offset(RIDGE + grow, 'Round', 2, 64), MID], [outline.offset(-0.01, 'Miter', 4), MID + RIDGE + grow],
    ].flatMap(([o, z]) => (o as CrossSection).toPolygons().flat().map(([x, y]): Vec3 => [x, y, z as number])));
    // A hair inside the walls, so no film is left where plaster and plate end together.
    const plate = biggest(prism(outline.offset(-0.01, 'Miter', 4), 0, fill).subtract(poured))
      // Only around the edge, so the dimples for the keys stay open.
      .add(ridge(0).subtract(prism(outline.offset(-0.5, 'Miter', 4), -1, MID + 3)));

    // Seams go to the two ends of the outline, where no long face lies across them.
    const rim = outline.toPolygons()[0], around = rim.reduce((a, [x, y], i) => a + Math.hypot(rim[(i + 1) % rim.length][0] - x, rim[(i + 1) % rim.length][1] - y), 0);
    let u: Vec2 = [1, 0], clearest = -1;
    for (let i = 0; i < 36; i++) {
      const a = (45 + i * 5) * RAD, dir: Vec2 = [Math.cos(a), Math.sin(a)];
      let off = Math.PI / 2;
      rim.forEach(([x, y], j) => {
        const [x2, y2] = rim[(j + 1) % rim.length], len = Math.hypot(x2 - x, y2 - y);
        if (len > around * 0.06) off = Math.min(off, Math.acos(Math.min(Math.abs(((y2 - y) * dir[0] - (x2 - x) * dir[1]) / len), 1)));
      });
      if (off > clearest + 1e-6) { clearest = off; u = dir; }
    }
    const w: Vec2 = [-u[1], u[0]];
    const far = (k: number) => rim.reduce((a, b) => (k * (b[0] * u[0] + b[1] * u[1]) > k * (a[0] * u[0] + a[1] * u[1]) ? b : a));
    const p1 = far(1), p2 = far(-1);
    const BAND = 1.6, r0 = s.wall + BAND + 0.6, SEAM = 0.1;
    const place = (m: Manifold, { p, dir }: Seam) => m.rotate([0, 0, Math.atan2(dir[1], dir[0]) / RAD]).translate([p[0], p[1], 0]);
    const cut = this.cutUp(plate, s);
    const i1 = rim.indexOf(p1), i2 = rim.indexOf(p2);
    /** Outline from one end to the other, counterclockwise. */
    const path = (from: number, to: number): Vec2[] => Array.from({ length: ((to - from + rim.length) % rim.length) + 1 }, (_, i) => rim[(from + i) % rim.length]);
    const halves = [path(i1, i2), path(i2, i1)];
    const extra = halves.map(h => this.wallCuts(h, s, cut?.planes ?? []) ?? []);
    const ends: Seam[] = [{ p: p1, dir: u }, { p: p2, dir: [-u[0], -u[1]] }, ...extra.flat()];
    const zs = this.levels(fill, s);

    const ring = (grow: number) => outline.offset(s.wall + grow, 'Round', 2, 96);
    const step = (wide: number, z: number, thin: number) => Manifold.hull([[ring(wide), z], [ring(0), thin]]
      .flatMap(([o, h]) => (o as CrossSection).toPolygons().flat().map(([x, y]): Vec3 => [x, y, h as number])));
    let shell = Manifold.union([
      prism(ring(0), 0, fill), prism(ring(BAND), 0, 4), step(BAND, 4 - EPS, 4 + BAND),
      prism(ring(BAND), fill - 4, fill), step(BAND, fill - 4 + EPS, fill - 4 - BAND),
      ...ends.map(e => place(this.rail(r0, -3, fill, 0), e)),
    ]).subtract(prism(outline, -1, fill + 1)).subtract(ridge(0.25));

    const R = 2000, at = (p: Vec2, a: number, b: number): Vec2 => [p[0] + u[0] * a + w[0] * b, p[1] + u[1] * a + w[1] * b];
    const keepOut = ends.map(e => place(Manifold.cube([40, 26, fill]).translate([r0 - 1, -13, 0]), e));
    const collars = zs.map(z => this.collar(shell, z, keepOut).subtract(prism(outline, -1, fill + 1)));
    /** Closed ring of walls to its separate pieces, in order around the plate. */
    const open = (m: Manifold) => {
      const slit = extra.flat().map(e => place(Manifold.cube([r0 + REACH + 8, 2 * SEAM, fill + 2]).translate([-4, -SEAM, -1]), e));
      const cutOpen = slit.length ? m.subtract(Manifold.union(slit)) : m;
      return [1, -1].flatMap((k, side) => {
        const loop = [p1, at(p1, R, 0), at(p1, R, k * R), at(p2, -R, k * R), at(p2, -R, 0), p2];
        const half = new CrossSection([k > 0 ? loop : loop.reverse()]).offset(-SEAM, 'Miter', 4);
        const body = cutOpen.intersect(prism(half, -1, fill + 1));
        if (!extra[side].length) return [{ body: biggest(body), pull: [k * w[0], k * w[1], 0] as Vec3 }];
        const bits = body.decompose(), stops = [halves[side][0], ...extra[side].map(e => e.p), halves[side][halves[side].length - 1]];
        return stops.slice(1).map((to, i) => {
          const from = stops[i], len = Math.hypot(to[0] - from[0], to[1] - from[1]);
          // Straight away from the line between its two seams.
          const pullTo: Vec3 = [(to[1] - from[1]) / len, -(to[0] - from[0]) / len, 0];
          // The wall touching the middle of this stretch, which is the one that starts and ends at its seams.
          const score = (b: Manifold) => {
            const q = b.boundingBox(), c = [from, to].map(p => Math.hypot(...[0, 1].map(j => Math.max(q.min[j] - p[j], p[j] - q.max[j], 0))));
            return Math.max(...c) * 1e6 - b.volume();
          };
          const mine = bits.reduce((a, b) => (score(b) < score(a) ? b : a));
          bits.splice(bits.indexOf(mine), 1);
          return { body: mine, pull: pullTo };
        });
      });
    };
    const bare = shell;
    if (collars.length) shell = Manifold.union([shell, ...collars]);
    const walls = open(shell);

    const clip = this.clip(r0, fill, s);
    const clips = ends.map(e => place(Manifold.union(clip), e));

    const plaster = poured.trimByPlane([0, 0, -1], -fill);
    const body = plaster.add(plate);
    const hit = (m: Manifold, by: Vec3, others: Manifold[]) => others.reduce((a, o) => a + m.translate(by).intersect(o).volume(), 0);
    const trapped = Math.max(
      cut?.clash ?? 0,
      ...[1, 5].map(d => hit(plaster, [0, 0, d], [plate])),
      ...[0, 1, 5].flatMap(d => walls.map(({ body: m, pull: q }, i) => hit(m, [q[0] * d, q[1] * d, 0], [body, ...walls.filter((_, j) => j !== i).map(x => x.body)]))),
      ...[0, 2, 10].flatMap(d => clips.map(m => hit(m, [0, 0, d], walls.map(x => x.body)))),
    );

    const { min } = outline.bounds();
    const key = `${fill.toFixed(1)} ${rim.map(([x, y]) => `${Math.abs(x - min[0]).toFixed(1)},${Math.abs(y - min[1]).toFixed(1)}`).sort().join(' ')}`;
    const assembly: TrayAssembly = {
      plate: meshOf(plate), plates: cut?.pieces.map(meshOf), plaster: meshOf(plaster), height: fill, key,
      walls: walls.map(x => ({ mesh: meshOf(x.body), pull: x.pull })), clips: clips.map(meshOf),
    };
    // Walls taller than the bed are stacked. Each collar goes with the wall below it.
    const tiers = [0, ...zs, fill];
    const stack = zs.length ? tiers.slice(1).map((top, i) => {
      const part = bare.trimByPlane([0, 0, 1], tiers[i]).trimByPlane([0, 0, -1], -top);
      const onTop = i ? part.subtract(collars[i - 1]) : part;
      return open(collars[i] ? onTop.add(collars[i]) : onTop);
    }) : [walls];
    return {
      ...this.lay(name, cut?.pieces[0] ?? plate, s), pull, trapped, plasterMl: ml(plaster.volume()), assembly,
      pieces: cut ? this.cutPrints('Plate', cut, s) : [],
      extras: [
        ...stack.flatMap((level, i) => level.map((x, j) => this.lay(`Wall ${String.fromCharCode(65 + j)}${zs.length ? ` level ${i + 1}` : ''}`, x.body, s))),
        ...this.clipPrints(clip, ends.length, s),
      ],
      plaster: meshOf(plaster.transform(inverse(toPrint))),
    };
  }
}

/** Share of a triangle inside a piece's wedge, h >= |x| cot(half angle). */
function insideFraction(p: Float64Array, d: Vec2, e: Vec2, cot: number, [sx, sy]: Vec2): number {
  const x: number[] = [], h: number[] = [];
  let inside = 0;
  for (let k = 0; k < 9; k += 3) {
    const X = p[k] - sx, Y = p[k + 1] - sy;
    const a = X * e[0] + Y * e[1], b = X * d[0] + Y * d[1];
    x.push(a); h.push(b);
    if (b >= Math.abs(a) * cot - 1e-4) inside++;
  }
  if (inside === 3) return 1; // the wedge is convex
  if (h.every((b, i) => b <= x[i] * cot + 1e-4) || h.every((b, i) => b <= -x[i] * cot + 1e-4)) return 0;
  // Straddles a parting plane: sample it.
  const N = 6;
  let hit = 0, n = 0;
  for (let i = 0; i < N; i++) for (let j = 0; j < N - i; j++) {
    const u = (i + 1 / 3) / N, v = (j + 1 / 3) / N, w = 1 - u - v;
    n++;
    if (h[0] * w + h[1] * u + h[2] * v > Math.abs(x[0] * w + x[1] * u + x[2] * v) * cot) hit++;
  }
  return hit / n;
}

/** Half the width of a core arm. Narrower when there are more of them, to keep the pouring gaps open. */
const armHalf = (stem: number, count: number) => Math.max(stem * (count > 2 ? 0.28 : 0.4), 9);

function move(m: MeshData, [x, y, z]: Vec3) {
  for (let i = 0; i < m.positions.length; i += 3) { m.positions[i] += x; m.positions[i + 1] += y; m.positions[i + 2] += z; }
}

function meshOf(m: Manifold): MeshData {
  const { vertProperties: v, numProp, triVerts } = m.getMesh();
  const n = v.length / numProp, positions = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) for (let j = 0; j < 3; j++) positions[i * 3 + j] = v[i * numProp + j];
  return { positions, index: new Uint32Array(triVerts) };
}

/** World to piece: x across, y up, z along the pull. Column-major. */
function toLocal(p: Side): Mat4 {
  return [p.e[0], 0, p.d[0], 0, p.e[1], 0, p.d[1], 0, 0, 1, 0, 0, 0, 0, 0, 1];
}

/** Upside down, with height z landing on 0. */
function flip(z: number): Mat4 {
  return [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, z, 1];
}

/** Inverse of a rotation plus translation. */
function inverse(m: Mat4): Mat4 {
  const c = (i: number) => -(m[i * 4] * m[12] + m[i * 4 + 1] * m[13] + m[i * 4 + 2] * m[14]);
  return [m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, c(0), c(1), c(2), 1];
}
