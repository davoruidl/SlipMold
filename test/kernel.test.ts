import Module, { type Manifold, type ManifoldToplevel, type Vec3 } from 'manifold-3d';
import { beforeEach, describe, expect, test } from 'vitest';
import { defaultSettings, handleShapes, patterns, presets, sections } from '../src/defaults.ts';
import { handlePath, highFor, smoothProfile } from '../src/profile.ts';
import { relief } from '../src/pattern.ts';
import { trace } from '../src/stamp.ts';
import { surfaceRadius } from '../src/surface.ts';
import { Kernel } from '../src/kernel.ts';
import type { BuildResult, MeshData, PatternKind, Settings, Source } from '../src/types.ts';

let wasm: ManifoldToplevel, kernel: Kernel;
// A fresh engine each time: builds leave WebAssembly memory behind, as the app's one-shot workers know.
beforeEach(async () => { wasm = await Module(); wasm.setup(); kernel = new Kernel(wasm); });

const solid = (m: MeshData) => new wasm.Manifold(new wasm.Mesh({ numProp: 3, vertProperties: m.positions, triVerts: m.index }).merge());
const data = (m: Manifold): MeshData => {
  const g = m.getMesh();
  return { positions: g.vertProperties, index: g.triVerts };
};
const imported = (m: Manifold): Source => ({ kind: 'mesh', mesh: { mesh: data(m), scale: 1, rotate: [0, 0, 0] } });

/** mm3 of overlap accepted as facet noise. */
const NOISE = 15;

/** The promises every mold has to keep. */
function check(r: BuildResult) {
  for (const p of r.parts) {
    const form = solid(p.form);
    expect(form.status(), p.name).toBe('NoError');
    expect(form.decompose().length, `${p.name} tray is one piece`).toBe(1);
    expect(form.boundingBox().min[2]).toBeCloseTo(0, 3);
    for (const x of p.pieces) {
      const m = solid(x.form);
      expect(m.status(), x.name).toBe('NoError');
      if (/^(Plate|Tray)/.test(x.name)) expect(m.decompose().length, `${p.name} ${x.name}`).toBe(1);
      expect(m.boundingBox().min[2]).toBeCloseTo(0, 3);
    }
    for (const x of p.extras) {
      const m = solid(x.form);
      expect(m.status(), x.name).toBe('NoError');
      if (!x.name.startsWith('Clips')) expect(m.decompose().length, `${p.name} ${x.name}`).toBe(1);
      else if (p.extras.length === 3) expect(m.decompose().length).toBe(2);
      expect(m.boundingBox().min[2]).toBeCloseTo(0, 3);
    }
    expect(p.trapped, `${p.name} plaster lifts out of its tray`).toBeLessThan(NOISE);
  }
  const plaster = r.parts.map(p => solid(p.plaster));
  const clay = solid(r.cast);
  const cast = r.handle ? clay.add(solid(r.handle.cast)) : clay;
  plaster.forEach((m, i) => {
    expect(m.intersect(cast).volume(), 'plaster stays out of the cavity').toBeLessThan(NOISE);
    for (let j = i + 1; j < plaster.length; j++) {
      expect(m.intersect(plaster[j]).volume(), `${r.parts[i].name} / ${r.parts[j].name} overlap`).toBeLessThan(NOISE);
    }
  });
  // Core lifts out first, then the bottom and the sides, each past whatever is still there.
  const rank = (i: number) => ['Core', 'Bottom'].indexOf(r.parts[i].name) + 1 || 3;
  const order = [...r.parts.keys()].sort((a, b) => rank(a) - rank(b));
  const gone = new Set<number>();
  for (const i of order) {
    for (const d of [1, 6]) {
      const moved = plaster[i].translate(r.parts[i].pull.map(v => v * d) as Vec3);
      expect(moved.intersect(cast).volume(), `${r.parts[i].name} releases the cast`).toBeLessThan(NOISE);
      plaster.forEach((o, j) => {
        if (j !== i && !gone.has(j)) expect(moved.intersect(o).volume(), `${r.parts[i].name} slides past ${r.parts[j].name}`).toBeLessThan(NOISE);
      });
    }
    gone.add(i);
  }
}

describe('vessels', () => {
  for (const [name, p] of Object.entries(presets)) {
    test(name, () => {
      const s: Settings = { ...defaultSettings, ...p.settings };
      const r = kernel.build({ kind: 'vessel', vessel: p.vessel }, s);
      console.log(name, r.undercutPercent.toFixed(2), r.warnings, r.parts.map(x =>
        `${x.name} ${x.size.map(v => v.toFixed(0))} trapped=${x.trapped.toFixed(1)} ${x.plasterMl.toFixed(0)}ml`));
      expect(r.undercutPercent).toBeLessThan(0.3);
      expect(r.warnings).toEqual([]);
      expect(r.firedSize[2]).toBeCloseTo(p.vessel.profile.at(-1)![1], 0);
      expect(r.parts.every(x => x.fits && x.extras.every(e => e.fits))).toBe(true);
      check(r);
    });
  }
});

describe('trays that come apart', () => {
  const build = (name: string, settings: Partial<Settings> = {}) =>
    kernel.build({ kind: 'vessel', vessel: presets[name].vessel }, { ...defaultSettings, ...presets[name].settings, ...settings });
  test('plate, two walls and clips hold the plaster on every side', () => {
    const r = build('Vase');
    for (const p of r.parts) {
      const a = p.assembly!, plate = solid(a.plate), walls = a.walls.map(x => solid(x.mesh)), plaster = solid(a.plaster);
      // Grow the plaster sideways and down: the closed tray has to be there.
      const shell = walls[0].add(walls[1]).add(plate);
      for (const z of [8, a.height / 2, a.height - 1]) {
        const around = plaster.slice(z).hull(), ring = around.offset(1, 'Round').subtract(around);
        // Only the two hairline seams are open.
        expect(ring.subtract(shell.slice(z)).area(), `${p.name} at ${z}`).toBeLessThan(1);
      }
      // Walls cannot lift off the plate while closed, and cannot open while clipped.
      for (const w of walls) expect(w.translate([0, 0, 1]).intersect(plate).volume(), p.name).toBeGreaterThan(5);
      a.walls.forEach(({ pull }, i) => {
        const moved = walls[i].translate(pull.map(v => v * 1.5) as Vec3);
        for (const c of a.clips) expect(moved.intersect(solid(c)).volume(), p.name).toBeGreaterThan(5);
      });
    }
  });
  test('equal trays share walls that really fit', () => {
    const r = build('Vase');
    const [a, b] = r.parts;
    expect(b.sharesWith).toBe(a.name);
    expect(b.extras).toEqual([]);
    const move = a.assembly!.walls.map(x => solid(x.mesh).boundingBox()), own = b.assembly!.walls.map(x => solid(x.mesh).boundingBox());
    move.forEach((m, i) => m.max.forEach((v, j) => expect(v - m.min[j]).toBeCloseTo(own[i].max[j] - own[i].min[j], 1)));
  });
  test('one-piece trays are still available', () => {
    for (const name of ['Mug', 'Vase', 'Cornered']) {
      const r = build(name, { takeApart: false });
      expect(r.parts.every(p => !p.extras.length && !p.assembly)).toBe(true);
      check(r);
    }
  });
});

describe('layouts', () => {
  for (const sides of [2, 3, 4] as const) for (const bottom of [false, true]) for (const splitAngle of [0, 30]) {
    test(`${sides} sides${bottom ? ' + bottom' : ''} at ${splitAngle}`, () => {
      const vessel = { ...presets.Vase.vessel, footDepth: bottom ? 3 : 0 };
      const r = kernel.build({ kind: 'vessel', vessel }, { ...defaultSettings, sides, bottom, splitAngle });
      expect(r.parts.length).toBe(sides + Number(bottom));
      expect(r.warnings).toEqual([]);
      check(r);
    });
  }
});

describe('twisted ribs', () => {
  const twisted = (ribs: object, rest: object = {}): Source =>
    ({ kind: 'vessel', vessel: { ...presets.Twist.vessel, ...rest, ribs: { ...presets.Twist.vessel.ribs, ...ribs } } });
  for (const sides of [2, 3, 4] as const) {
    test(`deep ribs are eased until ${sides} sides release`, () => {
      const r = kernel.build(twisted({ depth: 10, sharpness: 1 }), { ...defaultSettings, sides, splitAngle: 17 });
      expect(r.undercutPercent).toBeLessThan(0.3);
      expect(r.easedMm).toBeGreaterThan(1);
      check(r);
    });
  }
  test('without easing the lock is reported', () => {
    const r = kernel.build(twisted({}, { ease: false }), { ...defaultSettings, sides: 2 });
    expect(r.undercutPercent).toBeGreaterThan(5);
    expect(r.easedMm).toBe(0);
  });
  test('a recessed foot and a left-hand twist work with a bottom piece', () => {
    check(kernel.build(twisted({ twist: -140 }, { footDepth: 3, footRing: 4 }), { ...defaultSettings, sides: 3, bottom: true }));
  });
  test('a handle can sit on ribs', () => {
    const handle = { ...presets.Mug.vessel.handle, separate: false, span: 60 };
    check(kernel.build(twisted({ depth: 3 }, { handle }), { ...defaultSettings, sides: 2 }));
  });
  test('a twist confined to the middle keeps the ends straight', () => {
    const v = { ...presets.Cornered.vessel, twist: { from: 0.3, to: 0.6, smooth: true } };
    const r = surfaceRadius(v), turned = 90 * Math.PI / 180;
    expect(r(0.2, 40) / r(0, 40)).toBeCloseTo(r(0.2, 0) / r(0, 0), 6);
    expect(r(0.2 + turned, 150) / r(turned, 150)).toBeCloseTo(r(0.2, 0) / r(0, 0), 6);
  });
  test('four sides are suggested', () => expect(kernel.suggest(twisted({}), defaultSettings).sides).toBe(4));
});

describe('stamp', () => {
  // A letter L and a ring, so left and right, up and down, and holes all matter.
  const size = 200;
  const ink = Float32Array.from({ length: size * size }, (_, i) => {
    const x = i % size, y = Math.floor(i / size), d = Math.hypot(x - 145, y - 50);
    return Number((x > 10 && x < 40 && y > 10 && y < 190) || (x > 10 && x < 120 && y > 160 && y < 190) || (d < 40 && d > 18));
  });
  const outline = trace(ink, size, size);
  const stamp = { outline, width: 24, depth: 1, raised: false, turn: 0 };
  const build = (name: string, settings: Partial<Settings>, rest: object = {}) =>
    kernel.build({ kind: 'vessel', vessel: { ...presets[name].vessel, ...rest } }, { ...defaultSettings, ...presets[name].settings, stamp, ...settings });

  test('tracing keeps holes and proportions', () => {
    expect(outline.length).toBe(3);
    const area = wasm.CrossSection.evenOdd(outline).area() * 175 ** 2;
    expect(area / ink.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 1);
  });
  for (const [name, settings, rest] of [
    ['Mug', { sides: 1 }, {}], ['Mug', { sides: 2 }, {}], ['Vase', { sides: 2 }, {}], ['Bowl', { sides: 1, core: true }, {}],
    ['Cornered', { sides: 4 }, {}], ['Cornered', { sides: 3 }, { footDepth: 3 }],
  ] as const) {
    test(`${name} ${JSON.stringify(settings)} releases`, () => {
      const r = build(name, settings, rest);
      expect(r.warnings).toEqual([]);
      expect(r.undercutPercent).toBeLessThan(0.3);
      expect(r.undercut.includes(3)).toBe(true);
      expect(r.parts.some(p => p.name === 'Bottom')).toBe(settings.sides > 1);
      check(r);
    });
  }
  test('it reads the right way round from below', () => {
    const r = build('Mug', { sides: 1, shrinkage: 0 });
    const cut = solid(r.object).slice(0.5);
    // From below, right is -x and up is +y. The L stands on the left, its foot at the bottom, the ring top right.
    const clay = (right: number, up: number) => cut.windingNumber([[-right, up]])[0] > 0;
    const k = 24 / 175, at = (px: number, py: number): [number, number] => [(px - 98) * k, (100 - py) * k];
    expect(clay(...at(25, 100))).toBe(false);
    expect(clay(...at(100, 175))).toBe(false);
    expect(clay(...at(145, 22))).toBe(false);
    expect(clay(...at(145, 50))).toBe(true);
    expect(clay(...at(100, 100))).toBe(true);
  });
  test('raised only inside a recess', () => {
    const r = build('Vase', { sides: 2, stamp: { ...stamp, raised: true } });
    expect(r.warnings).toEqual([]);
    check(r);
    const flat = build('Mug', { sides: 1, stamp: { ...stamp, raised: true } });
    expect(flat.warnings[0]).toMatch(/needs a foot recess/);
    expect(solid(flat.object).boundingBox().min[2]).toBeCloseTo(0, 2);
  });
  test('it shrinks to fit the foot', () => {
    const r = build('Tumbler', { sides: 1, stamp: { ...stamp, width: 140 } });
    expect(r.stampWidth).toBeGreaterThan(20);
    expect(r.stampWidth).toBeLessThan(56);
  });
  test('the reported fit fits, and size is followed below it', () => {
    const fit = build('Tumbler', { sides: 1 }).stampFit!;
    expect(fit).toBeGreaterThan(24);
    const most = build('Tumbler', { sides: 1, stamp: { ...stamp, width: Math.floor(fit) } });
    expect(most.stampWidth).toBeUndefined();
    check(most);
    const small = build('Tumbler', { sides: 1, shrinkage: 0, stamp: { ...stamp, width: 15 } });
    const holes = solid(small.object).slice(0.02).toPolygons().slice().sort((a, b) => b.length - a.length);
    const xs = holes.flat().filter(([x, y]) => Math.hypot(x, y) < 15).map(p => p[0]);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(15, 0);
  });
  test('it does not count as a bump in the floor', () => expect(build('Vase', { sides: 2 }).section.bump).toBeLessThan(0.5));
});

describe('inner core', () => {
  for (const [name, sides] of [['Mug', 1], ['Mug', 2], ['Mug', 3], ['Mug', 4], ['Bowl', 1], ['Bowl', 2], ['Bowl', 4], ['Cornered', 4]] as const) {
    test(`${name} in ${sides} sides`, () => {
      const { vessel } = presets[name];
      const s: Settings = { ...defaultSettings, sides, bottom: sides > 1 && vessel.footDepth > 0, core: true };
      const r = kernel.build({ kind: 'vessel', vessel }, s);
      expect(r.warnings).toEqual([]);
      const core = solid(r.parts.find(p => p.name === 'Core')!.plaster);
      // Slip has to get in: arms leave at least a third of the ring around the stem open.
      const top = r.moldSize[2] + s.spoutHeight;
      const ring = solid(r.object).slice(top - 0.5).subtract(core.slice(top - 4));
      expect(ring.subtract(core.slice(top + 5)).area() / ring.area()).toBeGreaterThan(0.33);
      // Clay is never thinner than asked for.
      const plug = core.trimByPlane([0, 0, -1], -(r.moldSize[2] - 1));
      const outside = solid(r.object);
      expect(plug.subtract(outside).volume()).toBeLessThan(NOISE);
      expect(r.parts.filter(p => p.name.startsWith('Side') || p.name === 'Mold').every(p => plug.minGap(solid(p.plaster), 20) > s.clayWall - 0.15)).toBe(true);
      check(r);
    });
  }
  test('a narrow neck is refused or flagged as thick', () => {
    const r = kernel.build({ kind: 'vessel', vessel: presets.Vase.vessel }, { ...defaultSettings, bottom: true, core: true });
    expect(r.thickest).toBeGreaterThan(20);
    const bottle = { ...presets.Vase.vessel, profile: [[30, 0], [40, 40], [9, 100], [9, 120]] as [number, number][] };
    expect(() => kernel.build({ kind: 'vessel', vessel: bottle }, { ...defaultSettings, core: true })).toThrow(/too narrow/);
  });
});

describe('separate handle', () => {
  test('body and handle get their own molds', () => {
    const r = kernel.build({ kind: 'vessel', vessel: presets.Mug.vessel }, { ...defaultSettings, sides: 1 });
    expect(r.parts.map(p => p.name)).toEqual(['Mold', 'Handle side 1', 'Handle side 2']);
    expect(r.warnings).toEqual([]);
    expect(solid(r.handle!.cast).decompose().length).toBe(1);
    expect(solid(r.handle!.joined).volume()).toBeGreaterThan(3000);
    check(r);
  });
  test('it also fits ribbed and cornered bodies', () => {
    for (const name of ['Twist', 'Cornered']) {
      const { vessel } = presets[name];
      const r = kernel.build({ kind: 'vessel', vessel: { ...vessel, handle: { ...vessel.handle, on: true } } }, { ...defaultSettings, sides: 4 });
      expect(r.warnings).toEqual([]);
      check(r);
    }
  });
});

describe('handle shapes', () => {
  const mug = (handle: object, name = 'Mug'): Source =>
    ({ kind: 'vessel', vessel: { ...presets[name].vessel, handle: { ...presets.Mug.vessel.handle, ...handle } } });
  const extreme = { square: 1, high: 1, edges: 1, lower: 1.5, flare: 1 };
  for (const [name, shape] of Object.entries({ ...handleShapes, Extreme: extreme, 'Other extreme': { ...extreme, high: -1, lower: 0.5, thickness: 14, span: 40 } })) {
    test(`${name} releases and fills without trapped air`, () => {
      const r = kernel.build(mug(shape), { ...defaultSettings, sides: 1 });
      expect(r.warnings).toEqual([]);
      check(r);
      const cast = solid(r.handle!.cast);
      expect(cast.decompose().length).toBe(1);
      // Poured with both ends up: at every height each bit of the handle connects to what is above it.
      const { min, max } = cast.boundingBox();
      for (let z = min[2] + 0.5; z < max[2] - 1; z += 1) {
        const above = cast.slice(z + 0.5).offset(0.6);
        for (const blob of cast.slice(z).decompose()) expect(blob.intersect(above).isEmpty(), `pocket at ${z}`).toBe(false);
      }
    });
  }
  test('a shaped handle can be cast on', () => {
    for (const shape of [handleShapes.Ear, handleShapes.Square]) check(kernel.build(mug({ ...shape, separate: false }), { ...defaultSettings, sides: 2 }));
  });
  test('the fullest point follows the setting', () => {
    const tip = (high: number, square: number) => {
      const v = { ...presets.Mug.vessel, handle: { ...presets.Mug.vessel.handle, high, square } };
      const p = handlePath(v, smoothProfile([[40, 0], [40, 92]]));
      const far = p.reduce((a, b) => (b.x > a.x ? b : a));
      return { z: far.z, back: highFor(v.handle, far.z, p[0].z, p.at(-1)!.z) };
    };
    expect(tip(0.8, 0).z).toBeGreaterThan(tip(0, 0).z + 8);
    expect(tip(-0.8, 0).z).toBeLessThan(tip(0, 0).z - 8);
    for (const high of [-0.8, 0, 0.5]) expect(tip(high, 0).back).toBeCloseTo(high, 0);
  });
});

describe('floor inside', () => {
  const at = (vessel: object, settings: object = {}) => kernel.build({ kind: 'vessel', vessel: { ...presets.Vase.vessel, ...vessel } },
    { ...defaultSettings, sides: 2, bottom: true, ...settings });
  test('a wide foot ring shows as a bump', () => {
    const r = at({ flatInside: false, footRing: 12 });
    expect(r.section.bump).toBeGreaterThan(2);
  });
  test('a fitted ring hides the recess', () => {
    const r = at({});
    expect(r.section.bump).toBeLessThan(0.5);
    expect(r.footRing).toBeGreaterThanOrEqual(3);
    check(r);
  });
  test('the bowl preset is flat inside', () => {
    const p = presets.Bowl;
    expect(kernel.build({ kind: 'vessel', vessel: p.vessel }, { ...defaultSettings, ...p.settings }).section.bump).toBeLessThan(0.5);
  });
  test('the recess follows a square foot', () => {
    const v = presets.Cornered.vessel;
    const r = kernel.build({ kind: 'vessel', vessel: { ...v, footDepth: 2.5 } }, { ...defaultSettings, sides: 4, bottom: true });
    console.log('square foot bump', r.section.bump, r.footRing);
    expect(r.section.bump).toBeLessThan(0.8);
    check(r);
  });
  test('a flat foot gives a flat floor, a huge wall fills solid', () => {
    expect(at({ footDepth: 0 }).section.bump).toBeLessThan(0.05);
    expect(at({ footDepth: 0 }, { clayWall: 70 }).section.solid).toBe(true);
  });
});

describe('outlines', () => {
  for (const [name, shape] of Object.entries(sections)) for (const sides of [2, 4] as const) {
    test(`twisted ${name} in ${sides} sides`, () => {
      const p = presets.Cornered.vessel;
      const r = kernel.build({ kind: 'vessel', vessel: { ...p, section: { ...p.section, ...shape } } }, { ...defaultSettings, sides });
      console.log(name, sides, 'filled', r.easedMm.toFixed(1), r.warnings);
      expect(r.undercutPercent).toBeLessThan(0.3);
      expect(r.parts.every(x => x.fits)).toBe(true);
      check(r);
    });
  }
  test('everything at once', () => {
    const p = presets.Cornered.vessel;
    const vessel = {
      ...p, footDepth: 3, handle: { ...presets.Mug.vessel.handle, separate: false },
      section: { ...p.section, repeat: 1, points: [[0, 1], [0.3, 0.7], [0.6, 0.9]] as [number, number][], rounding: 0, foot: 0, rim: 0.5, twist: -60 },
      ribs: { ...presets.Twist.vessel.ribs, on: true, depth: 2, twist: 120 },
    };
    check(kernel.build({ kind: 'vessel', vessel }, { ...defaultSettings, sides: 2, bottom: true }));
  });
});

describe('imported models', () => {
  test('a hollow cup becomes a solid cavity', () => {
    const cup = wasm.Manifold.cylinder(80, 30, 35, 96).subtract(wasm.Manifold.cylinder(80, 27, 32, 96).translate([0, 0, 4]));
    const r = kernel.build(imported(cup), { ...defaultSettings, shrinkage: 0 });
    expect(r.filledMl).toBeGreaterThan(190);
    expect(r.warnings).toEqual([]);
    check(r);
  });
  test('a round spout reaches a domed top', () => {
    const r = kernel.build(imported(wasm.Manifold.sphere(40, 96)), { ...defaultSettings, spout: 'round', spoutDiameter: 24 });
    expect(r.warnings).toEqual([]);
    check(r);
  });
  test('undercuts are reported', () => {
    const dent = wasm.Manifold.cube([60, 60, 60], true).subtract(wasm.Manifold.cylinder(80, 8, 8, 48, true).rotate([0, 90, 0]).translate([0, 20, 0]));
    const r = kernel.build(imported(dent), defaultSettings);
    expect(r.undercutPercent).toBeGreaterThan(3);
    expect(r.undercut.includes(1)).toBe(true);
    expect(Math.max(...r.parts.map(p => p.trapped))).toBeGreaterThan(NOISE);
  });
  test('an open mesh is refused', () => {
    const m = data(wasm.Manifold.cube(10));
    expect(() => kernel.fromMesh({ positions: m.positions, index: m.index.slice(0, -6) })).toThrow(/watertight/);
  });
  test('shrinkage scales the cavity', () => {
    const r = kernel.build(imported(wasm.Manifold.cube([44, 44, 88])), { ...defaultSettings, shrinkage: 12 });
    expect(r.moldSize[2]).toBeCloseTo(100, 1);
  });
});

describe('patterns', () => {
  for (const [kind, p] of Object.entries(patterns)) if (kind !== 'none') for (const sides of [2, 3, 4] as const) {
    test(`${kind} in ${sides} sides`, () => {
      const vessel = structuredClone(presets.Tumbler.vessel), { name: _, ...look } = p;
      Object.assign(vessel.pattern, look, { kind });
      const r = kernel.build({ kind: 'vessel', vessel }, { ...defaultSettings, sides });
      console.log(kind, sides, r.undercutPercent.toFixed(2), r.easedMm.toFixed(2), r.warnings, r.parts.map(x => x.trapped.toFixed(1)).join(' '), solid(r.object).numTri());
      expect(r.undercutPercent).toBeLessThan(0.3);
      expect(r.warnings).toEqual([]);
      check(r);
    });
  }
  test('repeats meet behind, at any sharpness', () => {
    for (const kind of Object.keys(patterns)) for (const sharp of [0, 0.5, 1]) for (const repeats of [5, 12]) {
      const f = relief(kind as PatternKind, sharp, repeats);
      let low = 1, high = 0;
      for (let v = 0; v < 6; v += 0.037) {
        expect(f(0, v)).toBeCloseTo(f(repeats, v), 5);
        for (let u = 0; u < repeats; u += 0.071) { const x = f(u, v); low = Math.min(low, x); high = Math.max(high, x); }
      }
      expect(low, kind).toBeGreaterThanOrEqual(0);
      expect(high, kind).toBeLessThanOrEqual(1);
      expect(high, `${kind} reaches the profile`).toBeGreaterThan(0.9);
      if (kind !== 'none') expect(low, `${kind} uses its depth`).toBeLessThan(0.15);
    }
  });
  test('the foot and rim bands stay plain, and a pattern combines with everything else', () => {
    const vessel = { ...structuredClone(presets.Cornered.vessel), ribs: { ...presets.Twist.vessel.ribs }, footDepth: 3 };
    vessel.pattern = { ...vessel.pattern, kind: 'honeycomb', twist: 40 };
    const r = kernel.build({ kind: 'vessel', vessel }, { ...defaultSettings, sides: 4, bottom: true });
    expect(r.undercutPercent).toBeLessThan(0.3);
    check(r);
    const plainOne = structuredClone(presets.Tumbler.vessel), one = structuredClone(plainOne);
    one.pattern.kind = 'diamond';
    const a = surfaceRadius(plainOne), b = surfaceRadius(one);
    for (const z of [1, 2.9, 96, 99]) for (let t = 0; t < 6; t += 0.1) expect(b(t, z)).toBeCloseTo(a(t, z), 6);
  });
});

describe('prints larger than the bed', () => {
  const scaled = (name: string, k: number) => ({ ...presets[name].vessel, profile: presets[name].vessel.profile.map(([r, z]) => [r * k, z * k] as [number, number]) });
  const cases: [string, () => Source, Partial<Settings>][] = [
    ['long box', () => imported(wasm.Manifold.cube([240, 100, 100])), {}],
    ['big vase', () => ({ kind: 'vessel', vessel: scaled('Vase', 1.8) }), presets.Vase.settings],
    ['big cornered vase', () => ({ kind: 'vessel', vessel: scaled('Cornered', 1.6) }), presets.Cornered.settings],
    ['wide bowl', () => ({ kind: 'vessel', vessel: scaled('Bowl', 1.9) }), presets.Bowl.settings],
    ['wide bowl with a core', () => ({ kind: 'vessel', vessel: scaled('Bowl', 1.7) }), { ...presets.Bowl.settings, core: true }],
    ['big vase with three sides', () => ({ kind: 'vessel', vessel: scaled('Vase', 2) }), { sides: 3, bottom: true }],
    ['tall tumbler', () => ({ kind: 'vessel', vessel: scaled('Tumbler', 2.4) }), presets.Tumbler.settings],
    ['tall tumbler with a core', () => ({ kind: 'vessel', vessel: scaled('Tumbler', 2.4) }), { ...presets.Tumbler.settings, core: true }],
    ['long box, one-piece trays', () => imported(wasm.Manifold.cube([240, 100, 100])), { takeApart: false }],
    ['wide bowl, one-piece tray', () => ({ kind: 'vessel', vessel: scaled('Bowl', 1.9) }), { ...presets.Bowl.settings, takeApart: false }],
  ];
  for (const [name, source, settings] of cases) test(name, () => {
    const r = kernel.build(source(), { ...defaultSettings, ...settings });
    console.log(name, r.warnings, r.parts.map(p => `${p.name} trapped=${p.trapped.toFixed(1)} ${[p, ...p.pieces, ...p.extras].map(x => `${x.name}${x.fits ? '' : '!!'} ${x.size.map(v => v.toFixed(0)).join('x')} (${solid(x.form).decompose().length})`).join(', ')}`).join('\n'));
    for (const p of r.parts) for (const x of [p, ...p.pieces, ...p.extras]) expect(x.fits, `${p.name} ${x.name}`).toBe(true);
    const split = r.parts.filter(p => p.pieces.length);
    expect(split.length).toBeGreaterThan(0);
    for (const p of split) expect(p.pieces.some(x => x.name === 'Joiners'), p.name).toBe(true);
    check(r);
  });
  test('split walls and plates still close around the plaster, and clips hold every wall', () => {
    for (const r of [kernel.build(imported(wasm.Manifold.cube([240, 100, 100])), defaultSettings),
      kernel.build({ kind: 'vessel', vessel: scaled('Tumbler', 2.4) }, { ...defaultSettings, sides: 1 })]) {
      const a = r.parts[0].assembly!, plates = a.plates!.map(solid), walls = a.walls.map(x => solid(x.mesh)), clips = a.clips.map(solid), plaster = solid(a.plaster);
      expect(walls.length).toBeGreaterThan(2);
      expect(clips.length).toBe(walls.length);
      const shell = wasm.Manifold.union([...walls, ...plates]);
      for (const z of [8, a.height / 2 + 1, a.height - 1]) {
        const around = plaster.slice(z).hull(), ring = around.offset(1, 'Round').subtract(around);
        expect(ring.subtract(shell.slice(z)).area(), `at ${z}`).toBeLessThan(2);
      }
      walls.forEach((m, i) => {
        const moved = m.translate(a.walls[i].pull.map(v => v * 1.5) as Vec3);
        expect(clips.filter(c => moved.intersect(c).volume() > 5).length, 'held by the clips at both ends').toBe(2);
        expect(clips.every(c => m.intersect(c).volume() < 1)).toBe(true);
      });
      plates.forEach((m, i) => plates.slice(i + 1).forEach(o => expect(m.intersect(o).volume()).toBeLessThan(1)));
    }
  });
  test('a core too wide to split is still flagged', () => {
    const r = kernel.build({ kind: 'vessel', vessel: scaled('Bowl', 4) }, { ...defaultSettings, ...presets.Bowl.settings, core: true });
    expect(r.parts.find(p => p.name === 'Core')!.fits).toBe(false);
  });
  test('a model in the wrong units is refused', () => {
    expect(() => kernel.build(imported(wasm.Manifold.cube([1800, 1500, 100])), defaultSettings)).toThrow(/units/);
  });
});

describe('suggestions', () => {
  const suggest = (source: Source) => kernel.suggest(source, defaultSettings);
  const vessel = (name: string): Source => ({ kind: 'vessel', vessel: presets[name].vessel });
  test('tumbler drops out of one piece', () => expect(suggest(vessel('Tumbler')).sides).toBe(1));
  test('a mug with a separate handle drops out of one piece', () => expect(suggest(vessel('Mug')).sides).toBe(1));
  const joined: Source = { kind: 'vessel', vessel: { ...presets.Mug.vessel, handle: { ...presets.Mug.vessel.handle, separate: false } } };
  test('a cast-on handle is split through', () => expect(suggest(joined)).toMatchObject({ sides: 2, bottom: false, splitAngle: 0 }));
  test('vase with a foot recess needs a bottom', () => expect(suggest(vessel('Vase'))).toMatchObject({ sides: 2, bottom: true }));
  test('a turned box with a neck finds a two-piece split', () => {
    const box = wasm.Manifold.cube([60, 40, 50], true).rotate([0, 0, 25]).add(wasm.Manifold.cylinder(70, 10, 10, 360, true));
    const s = suggest(imported(box));
    expect(s.sides).toBe(2);
    expect(s.undercutPercent).toBeLessThan(0.3);
    check(kernel.build(imported(box), { ...defaultSettings, ...s }));
  });
});
