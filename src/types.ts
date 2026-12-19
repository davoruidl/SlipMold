/** All lengths in mm, angles in degrees, unless noted otherwise. */

export interface VesselHandle {
  on: boolean;
  /** Cast in its own mold, solid, and joined to the body afterwards. */
  separate: boolean;
  /** Centre height as a fraction of the vessel height. */
  mid: number;
  /** Distance between the two attachment points. */
  span: number;
  /** How far the handle stands out from the wall. */
  reach: number;
  width: number;
  thickness: number;
  /** 0 = round loop, 1 = square. */
  square: number;
  /** Where it stands out most: 1 = high, 0 = middle, -1 = low. */
  high: number;
  /** Cross-section, 0 = oval, 1 = flat with rounded edges. */
  edges: number;
  /** Size of the lower end compared to the upper one. */
  lower: number;
  /** Extra size where it joins the body, as a fraction. */
  flare: number;
}

export interface Ribs {
  on: boolean;
  count: number;
  /** Groove depth at the widest point. Scales with the radius elsewhere. */
  depth: number;
  /** Turn from foot to rim. The sign sets the direction. */
  twist: number;
  /** 0 = soft waves, 1 = crisp edges. */
  sharpness: number;
}

export type PatternKind = 'none' | 'diamond' | 'honeycomb' | 'scales' | 'hobnail' | 'hammered' | 'weave' | 'zigzag' | 'waves' | 'rings';

/** Relief all over the outside. Its highest points touch the profile. */
export interface Pattern {
  kind: PatternKind;
  /** Depth of the grooves at the widest point. Scales with the radius elsewhere. */
  depth: number;
  /** 0 = soft, 1 = crisp edges. */
  sharpness: number;
  /** How often it repeats around. */
  repeats: number;
  /** How often it repeats from foot to rim. */
  rows: number;
  /** Turn from foot to rim. */
  twist: number;
  /** Plain bands left at the foot and the rim. */
  foot: number;
  rim: number;
}

/** Outline seen from above, scaled at every height to touch the side profile. */
export interface Section {
  /** Off means round. */
  on: boolean;
  /** How often the points repeat around the vessel. */
  repeat: number;
  /** Corners of one repeat as [position 0..1, radius 0..1]. The first sits at position 0. */
  points: [number, number][];
  /** 0 = sharp corners, 1 = fully rounded. */
  rounding: number;
  /** Turn from foot to rim. */
  twist: number;
  /** Strength of the outline at the foot and the rim, 0 = round there. */
  foot: number;
  rim: number;
}

/** Where along the height the twisting happens, as fractions. */
export interface Twist { from: number; to: number; smooth: boolean }

export interface Vessel {
  /** Outer wall from foot to rim as [radius, height], first height is 0. */
  profile: [number, number][];
  /** Depth of the recess under the foot, 0 for a flat bottom. */
  footDepth: number;
  /** Width of the foot ring left around the recess. */
  footRing: number;
  /** Pick the ring width so the recess does not show as a bump inside the cast. */
  flatInside: boolean;
  handle: VesselHandle;
  section: Section;
  ribs: Ribs;
  pattern: Pattern;
  twist: Twist;
  /** Fill in places beside the split that would lock in the plaster. */
  ease: boolean;
}

export interface MeshData {
  positions: Float32Array;
  index: Uint32Array;
}

export interface Imported {
  mesh: MeshData;
  scale: number;
  /** Rotation about x, y, z applied in that order. */
  rotate: [number, number, number];
}

export type Source = { kind: 'vessel'; vessel: Vessel } | { kind: 'mesh'; mesh: Imported };

/** Mark on the foot, read from below. */
export interface Stamp {
  /** Loops for the even-odd rule, centred, y up, total width 1. */
  outline: [number, number][][];
  /** Fired size. */
  width: number;
  depth: number;
  /** Stands out of the clay instead of being pressed in. Needs a foot recess. */
  raised: boolean;
  turn: number;
}

export interface Settings {
  /** Total clay shrinkage, wet to fired, in percent. */
  shrinkage: number;
  /** Cut this much off the top, for models with an uneven rim. */
  rimTrim: number;
  /** Clay thickness when the slip is drained, as cast. */
  clayWall: number;
  /** Shape the inside with a plaster core instead of draining. */
  core: boolean;
  coreFloor: number;
  /** Rounding where the floor inside meets the wall. */
  coreCorner: number;
  coreDraft: number;
  fillInterior: boolean;

  /** 1 = open drop-out mold, 2 to 4 = side pieces around the vertical axis. */
  sides: 1 | 2 | 3 | 4;
  /** Separate piece under the foot. Ignored when sides is 1. */
  bottom: boolean;
  splitAngle: number;
  /** Moves the split axis away from the middle of the object. */
  offsetX: number;
  offsetY: number;

  plaster: number;
  spout: 'rim' | 'round';
  spoutDiameter: number;
  spoutHeight: number;
  spoutFlare: number;
  keyRadius: number;
  keyClearance: number;

  wall: number;
  base: number;
  draft: number;
  bed: [number, number, number];
  /** Trays with walls that come off, instead of one-piece trays. */
  takeApart: boolean;
  /** Clearance inside the clips. */
  clipGap: number;

  stamp?: Stamp;
}

/** Upright cut through the middle of the cast after draining, at mold size. */
export interface ClaySection {
  /** Flat mesh in x and z, y is 0. */
  clay: MeshData;
  /** How far the floor inside stands above its own edge. 0 is flat. */
  bump: number;
  /** The wall is so thick that no hollow is left. */
  solid: boolean;
}

/** One thing to print, lying on z = 0 and centred on the bed. */
export interface Print {
  name: string;
  form: MeshData;
  size: [number, number, number];
  fits: boolean;
}

/** A take-apart tray standing closed around its plaster. */
export interface TrayAssembly {
  plate: MeshData;
  /** The plate as the pieces it is printed in, when it is larger than the bed. */
  plates?: MeshData[];
  plaster: MeshData;
  /** Each opens along its pull. */
  walls: { mesh: MeshData; pull: [number, number, number] }[];
  /** Slide off upwards. */
  clips: MeshData[];
  height: number;
  /** Trays with the same key can use the same walls and clips. */
  key: string;
}

export interface PartResult {
  name: string;
  /** Plaster piece, where it sits in the assembled mold. */
  plaster: MeshData;
  /** Direction the plaster piece is pulled away from the cast. */
  pull: [number, number, number];
  /** Printable tray, or only its face plate when it comes apart. Lies on z = 0, centred on the bed. */
  form: MeshData;
  size: [number, number, number];
  fits: boolean;
  plasterMl: number;
  /** Further pieces of a plate or tray larger than the bed, and what joins them. form is the first piece. */
  pieces: Print[];
  /** Walls and clips of a take-apart tray. Empty when another tray's are used. */
  extras: Print[];
  /** Name of the tray whose walls and clips fit this one too. */
  sharesWith?: string;
  assembly?: TrayAssembly;
  /** Overlap, in mm3, when the tray is opened and the plaster lifted out. Zero means it releases. */
  trapped: number;
}

export interface BuildResult {
  object: MeshData;
  /** One entry per triangle of object, 1 = undercut, 2 = filled in for release, 3 = stamp. */
  undercut: Uint8Array;
  undercutPercent: number;
  section: ClaySection;
  /** The clay as it leaves the mold, with the core taken out. */
  cast: MeshData;
  /** Fired width of the stamp, when it had to shrink to fit the foot. */
  stampWidth?: number;
  /** Largest fired width at which the stamp fits the foot. */
  stampFit?: number;
  /** Thickest clay between core and plaster. Only with a core. */
  thickest?: number;
  /** Separately cast handle: joined to the body, and lying in its own mold. */
  handle?: { joined: MeshData; cast: MeshData };
  /** Foot ring that was used, when a vessel has a recess. */
  footRing?: number;
  /** Object size in the mold, before the clay shrinks. */
  moldSize: [number, number, number];
  firedSize: [number, number, number];
  /** Deepest fill beside the split, at mold size. */
  easedMm: number;
  filledMl: number;
  slipMl: number;
  parts: PartResult[];
  warnings: string[];
}

export interface Suggestion {
  sides: 1 | 2 | 3 | 4;
  bottom: boolean;
  splitAngle: number;
  offsetX: number;
  offsetY: number;
  undercutPercent: number;
}
