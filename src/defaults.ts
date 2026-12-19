import type { Pattern, PatternKind, Section, Settings, Vessel, VesselHandle } from './types.ts';

export const BEDS: Record<string, [number, number, number]> = {
  'Prusa CORE One / One+': [250, 220, 270],
  'Prusa CORE One L': [300, 300, 330],
};

export const defaultSettings: Settings = {
  shrinkage: 12,
  rimTrim: 0,
  clayWall: 4,
  core: false,
  coreFloor: 5,
  coreCorner: 6,
  coreDraft: 3,
  fillInterior: true,
  sides: 2,
  bottom: false,
  splitAngle: 0,
  offsetX: 0,
  offsetY: 0,
  plaster: 22,
  spout: 'rim',
  spoutDiameter: 30,
  spoutHeight: 15,
  spoutFlare: 10,
  keyRadius: 6,
  keyClearance: 0.2,
  wall: 2.4,
  base: 2.4,
  draft: 2,
  bed: BEDS['Prusa CORE One / One+'],
  takeApart: true,
  clipGap: 0.1,
};

export const noHandle: VesselHandle = {
  on: false, separate: true, mid: 0.52, span: 55, reach: 26, width: 13, thickness: 8,
  square: 0, high: 0, edges: 0, lower: 1, flare: 0,
};

type HandleShape = Pick<VesselHandle, 'square' | 'high' | 'edges' | 'lower' | 'flare' | 'width' | 'thickness'>;
export const handleShapes: Record<string, HandleShape> = {
  Loop: { square: 0, high: 0, edges: 0, lower: 1, flare: 0, width: 13, thickness: 8 },
  Ear: { square: 0.15, high: 0.8, edges: 0.1, lower: 0.75, flare: 0.3, width: 14, thickness: 8 },
  Drop: { square: 0, high: -0.8, edges: 0, lower: 1.15, flare: 0.2, width: 12, thickness: 8 },
  Square: { square: 0.9, high: 0, edges: 0.6, lower: 1, flare: 0, width: 13, thickness: 8 },
  Strap: { square: 0.3, high: 0.2, edges: 0.8, lower: 1, flare: 0.15, width: 20, thickness: 6 },
  Slim: { square: 0.1, high: 0.2, edges: 0, lower: 0.9, flare: 0.5, width: 9, thickness: 7 },
};

export const noRibs = { on: false, count: 14, depth: 6, twist: 100, sharpness: 0.6 };

export const noPattern: Pattern = { kind: 'none', depth: 2, sharpness: 1, repeats: 12, rows: 5, twist: 0, foot: 3, rim: 4 };

/** Every pattern with the settings it starts from. Rows suit a vessel about as tall as it is wide. */
export const patterns: Record<PatternKind, { name: string } & Partial<Pattern>> = {
  none: { name: 'Plain' },
  diamond: { name: 'Diamond', depth: 2, sharpness: 1, repeats: 12, rows: 5 },
  honeycomb: { name: 'Honeycomb', depth: 1.5, sharpness: 0.6, repeats: 14, rows: 6 },
  scales: { name: 'Scales', depth: 2, sharpness: 0.7, repeats: 14, rows: 9 },
  hobnail: { name: 'Hobnail', depth: 2, sharpness: 0.5, repeats: 16, rows: 9 },
  hammered: { name: 'Hammered', depth: 1.5, sharpness: 0.8, repeats: 16, rows: 6 },
  weave: { name: 'Weave', depth: 2, sharpness: 0.5, repeats: 10, rows: 8 },
  zigzag: { name: 'Zigzag', depth: 1.5, sharpness: 0.7, repeats: 12, rows: 9 },
  waves: { name: 'Waves', depth: 1.5, sharpness: 0.3, repeats: 8, rows: 8 },
  rings: { name: 'Rings', depth: 1.5, sharpness: 0.6, repeats: 12, rows: 9 },
};

export const sections: Record<string, Pick<Section, 'repeat' | 'points' | 'rounding'>> = {
  Triangle: { repeat: 3, points: [[0, 1]], rounding: 0.25 },
  Square: { repeat: 4, points: [[0, 1]], rounding: 0.12 },
  Hexagon: { repeat: 6, points: [[0, 1]], rounding: 0.08 },
  Star: { repeat: 5, points: [[0, 1], [0.5, 0.68]], rounding: 0.2 },
  Petals: { repeat: 5, points: [[0, 0.76], [0.25, 0.96], [0.5, 1], [0.75, 0.96]], rounding: 0.7 },
  Oval: { repeat: 2, points: [[0, 1], [0.25, 0.84], [0.5, 0.68], [0.75, 0.84]], rounding: 1 },
};
const roundSection: Section = { on: false, ...structuredClone(sections.Square), twist: 90, foot: 1, rim: 1 };

/** Everything that makes a vessel other than round, switched off. */
export const plain = { section: roundSection, ribs: noRibs, pattern: noPattern, twist: { from: 0, to: 1, smooth: false }, ease: true, flatInside: true };

export const presets: Record<string, { vessel: Vessel; settings: Partial<Settings> }> = {
  Mug: {
    vessel: {
      profile: [[33, 0], [38, 6], [40, 30], [41, 65], [42, 92]],
      footDepth: 0, footRing: 6, handle: { ...noHandle, on: true }, ...structuredClone(plain),
    },
    settings: { sides: 1, bottom: false },
  },
  Tumbler: {
    vessel: {
      profile: [[28, 0], [31, 5], [35, 50], [39, 100]],
      footDepth: 0, footRing: 5, handle: { ...noHandle }, ...structuredClone(plain),
    },
    settings: { sides: 1, bottom: false },
  },
  Bowl: {
    vessel: {
      profile: [[26, 0], [27, 7], [48, 23], [61, 43], [66, 60]],
      footDepth: 2.5, footRing: 5, handle: { ...noHandle }, ...structuredClone(plain),
    },
    settings: { sides: 1, bottom: false },
  },
  Vase: {
    vessel: {
      profile: [[30, 0], [31, 8], [46, 48], [36, 90], [20, 120], [24, 140]],
      footDepth: 3, footRing: 5, handle: { ...noHandle }, ...structuredClone(plain),
    },
    settings: { sides: 2, bottom: true },
  },
  Twist: {
    vessel: {
      profile: [[24, 0], [32, 12], [43, 45], [42, 68], [28, 108], [22, 128], [31, 150]],
      footDepth: 0, footRing: 5, handle: { ...noHandle }, ...structuredClone(plain), ribs: { ...noRibs, on: true, depth: 7 },
    },
    settings: { sides: 4, bottom: false },
  },
  Cornered: {
    vessel: {
      profile: [[40, 0], [41, 8], [50, 55], [40, 105], [36, 125], [42, 150]],
      footDepth: 0, footRing: 5, handle: { ...noHandle },
      ...structuredClone(plain), section: { ...structuredClone(roundSection), on: true },
    },
    settings: { sides: 4, bottom: false },
  },
};
