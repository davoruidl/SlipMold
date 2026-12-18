/** What the user chose. The outlines are traced from it just before building. */
export interface StampChoice {
  on: boolean;
  kind: 'text' | 'logo';
  text: string;
  font: string;
  bold: boolean;
  /** Logo as a data URL, scaled down so it can be remembered between visits. */
  image?: string;
  imageName?: string;
  invert: boolean;
  /** Fired width of the text. */
  width: number;
  /** Fired length of the logo's longest side. */
  logoSize: number;
  depth: number;
  raised: boolean;
  turn: number;
}

export const FONTS = ['Segoe UI', 'Arial', 'Arial Black', 'Georgia', 'Times New Roman', 'Courier New', 'Impact', 'Segoe Script'];

export const defaultStamp: StampChoice = {
  on: false, kind: 'text', text: 'SLIP', font: 'Arial', bold: true, invert: false, width: 32, logoSize: 32, depth: 1, raised: false, turn: 0,
};

type P = [number, number];
const PIXELS = 900;

/** Drops points that sit on a straight line between their neighbours. */
function thin(points: P[], tolerance: number): P[] {
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = points[a], [bx, by] = points[b];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
    let far = tolerance, at = -1;
    for (let i = a + 1; i < b; i++) {
      const [x, y] = points[i];
      const d = len < 1e-9 ? Math.hypot(x - ax, y - ay) : Math.abs((x - ax) * dy - (y - ay) * dx) / len;
      if (d > far) { far = d; at = i; }
    }
    if (at > 0) { keep[at] = 1; stack.push([a, at], [at, b]); }
  }
  return points.filter((_, i) => keep[i]);
}

/**
 * Outlines of the ink in a picture, by marching squares. `ink` holds 0 to 1 per
 * pixel, so soft edges give smooth curves. The result is centred, y up, width 1.
 * Holes come out as separate loops: fill with the even-odd rule.
 */
export function trace(ink: Float32Array, width: number, height: number): P[][] {
  const W = width + 2;
  // One empty pixel all around closes every loop.
  const at = (x: number, y: number) => (x < 1 || y < 1 || x > width || y > height ? 0 : ink[(y - 1) * width + x - 1]);
  // Crossings live on grid edges: 2 * cell for the edge to the right, +1 for the edge down.
  const links = new Map<number, number[]>();
  const spot = new Map<number, P>();
  const cross = (x: number, y: number, down: boolean) => {
    const key = 2 * (y * W + x) + (down ? 1 : 0);
    if (!spot.has(key)) {
      const a = at(x, y), b = down ? at(x, y + 1) : at(x + 1, y), t = (0.5 - a) / (b - a);
      spot.set(key, down ? [x, y + t] : [x + t, y]);
    }
    return key;
  };
  const join = (a: number, b: number) => {
    for (const [p, q] of [[a, b], [b, a]]) { const l = links.get(p); if (l) l.push(q); else links.set(p, [q]); }
  };
  for (let y = 0; y <= height; y++) for (let x = 0; x <= width; x++) {
    const a = at(x, y) >= 0.5, b = at(x + 1, y) >= 0.5, c = at(x + 1, y + 1) >= 0.5, d = at(x, y + 1) >= 0.5;
    if (a === b && b === c && c === d) continue;
    const top = () => cross(x, y, false), bottom = () => cross(x, y + 1, false), left = () => cross(x, y, true), right = () => cross(x + 1, y, true);
    if (a === c && b === d) {
      // Two diagonal corners: keep the ink apart.
      if (a) { join(top(), left()); join(bottom(), right()); } else { join(top(), right()); join(bottom(), left()); }
      continue;
    }
    const cut: number[] = [];
    if (a !== b) cut.push(top());
    if (b !== c) cut.push(right());
    if (c !== d) cut.push(bottom());
    if (d !== a) cut.push(left());
    join(cut[0], cut[1]);
  }

  const loops: P[][] = [];
  const used = new Set<number>();
  for (const start of links.keys()) {
    if (used.has(start)) continue;
    const loop: P[] = [];
    let here = start;
    for (;;) {
      used.add(here);
      loop.push(spot.get(here)!);
      const next = links.get(here)!.find(k => !used.has(k));
      if (next === undefined) break;
      here = next;
    }
    // Specks of a few pixels are noise.
    if (loop.length < 12) continue;
    const half = loop.length >> 1;
    const thinned = [...thin(loop.slice(0, half + 1), 0.25).slice(0, -1), ...thin([...loop.slice(half), loop[0]], 0.25).slice(0, -1)];
    if (thinned.length > 2) loops.push(thinned);
  }
  if (!loops.length) return [];
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of loops.flat()) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const k = 1 / (x1 - x0);
  return loops.map(l => l.map(([x, y]) => [(x - (x0 + x1) / 2) * k, ((y0 + y1) / 2 - y) * k]));
}

function canvas(w: number, h: number) {
  const c = document.createElement('canvas');
  c.width = Math.max(Math.round(w), 1);
  c.height = Math.max(Math.round(h), 1);
  return { c, g: c.getContext('2d', { willReadFrequently: true })! };
}

function textOutline({ text, font, bold }: StampChoice): P[][] {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const face = (px: number) => `${bold ? 'bold ' : ''}${px}px "${font}", sans-serif`;
  const probe = canvas(1, 1).g;
  probe.font = face(100);
  const wide = Math.max(...lines.map(l => probe.measureText(l).width));
  const px = Math.min((100 * PIXELS) / wide, 500);
  const { c, g } = canvas((wide * px) / 100 + px, lines.length * px * 1.15 + px * 0.6);
  g.font = face(px);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  lines.forEach((l, i) => g.fillText(l, c.width / 2, px * (0.8 + i * 1.15)));
  const { data } = g.getImageData(0, 0, c.width, c.height);
  return trace(Float32Array.from({ length: c.width * c.height }, (_, i) => data[i * 4 + 3] / 255), c.width, c.height);
}

const picture = (src: string) => new Promise<HTMLImageElement>((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = () => reject(new Error('This picture could not be read. Use an SVG, PNG or JPG file.'));
  img.src = src;
});

/** Reads a logo file into a data URL of moderate size. */
export async function readLogo(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await picture(url);
    const w = img.naturalWidth || 300, h = img.naturalHeight || 300, k = PIXELS / Math.max(w, h);
    const { c, g } = canvas(w * k, h * k);
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function logoOutline({ image, invert }: StampChoice): Promise<P[][]> {
  if (!image) return [];
  const img = await picture(image);
  const { c, g } = canvas(img.naturalWidth, img.naturalHeight);
  g.drawImage(img, 0, 0);
  const { data } = g.getImageData(0, 0, c.width, c.height), n = c.width * c.height;
  const alpha = (i: number) => data[i * 4 + 3] / 255;
  const dark = (i: number) => 1 - (0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]) / 255;
  let clear = 0, darkest = 0;
  for (let i = 0; i < n; i++) { if (alpha(i) < 0.5) clear++; darkest = Math.max(darkest, dark(i) * alpha(i)); }
  // On a transparent background the shape itself is the ink, if it is all light. Otherwise dark is ink.
  const shape = clear > n * 0.01 && darkest < 0.5;
  return trace(Float32Array.from({ length: n }, (_, i) => {
    const v = shape ? alpha(i) : dark(i) * alpha(i);
    return invert ? 1 - v : v;
  }), c.width, c.height);
}

export const stampOutline = async (s: StampChoice): Promise<P[][]> => (s.kind === 'text' ? textOutline(s) : logoOutline(s));
