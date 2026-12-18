import { handlePath, highFor, radiusAt, smoothProfile } from './profile.ts';
import { crests, isShaped, surfaceRadius, twistAt } from './surface.ts';
import type { Vessel } from './types.ts';

const W = 300, H = 260, PAD = 18;
const NS = 'http://www.w3.org/2000/svg';

/** Side view of the vessel. Drag points, double-click the wall to add one, double-click a point to remove it. */
export class ProfileEditor {
  readonly el = document.createElementNS(NS, 'svg');
  private vessel!: Vessel;
  private drag = -1;
  /** Dragged point of the handle: 0 upper end, 1 lower end, 2 farthest out. */
  private grip = -1;
  private scale = 1;
  private onChange: () => void;

  constructor(onChange: () => void) {
    this.onChange = onChange;
    this.el.setAttribute('viewBox', `0 0 ${W} ${H}`);
    this.el.setAttribute('class', 'profile');
    this.el.setAttribute('role', 'img');
    this.el.setAttribute('aria-label', 'Vessel profile editor');
    this.el.addEventListener('pointerdown', e => {
      const i = (e.target as Element).getAttribute('data-i'), g = (e.target as Element).getAttribute('data-g');
      if (i === null && g === null) return;
      if (i !== null) this.drag = +i; else this.grip = +g!;
      this.el.setPointerCapture(e.pointerId);
    });
    this.el.addEventListener('pointermove', e => { if (this.drag >= 0) this.move(e); else if (this.grip >= 0) this.moveHandle(e); });
    const stop = () => { if (this.drag >= 0 || this.grip >= 0) { this.drag = this.grip = -1; this.render(); } };
    this.el.addEventListener('pointerup', stop);
    this.el.addEventListener('pointercancel', stop);
    this.el.addEventListener('dblclick', e => {
      if ((e.target as Element).hasAttribute('data-g')) return;
      const p = this.vessel.profile, i = (e.target as Element).getAttribute('data-i');
      if (i !== null) {
        if (+i === 0 || +i === p.length - 1) return;
        p.splice(+i, 1);
      } else {
        const [r, z] = this.locate(e);
        const at = p.findIndex(q => q[1] > z);
        if (at < 1 || z - p[at - 1][1] < 3 || p[at][1] - z < 3) return;
        p.splice(at, 0, [Math.max(r, 5), z]);
      }
      this.render();
      this.onChange();
    });
  }

  set(v: Vessel) { this.vessel = v; this.render(); }

  private locate(e: MouseEvent): [number, number] {
    const m = this.el.getScreenCTM()!.inverse();
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m);
    return [Math.abs(p.x - W / 2) / this.scale, (H - PAD - p.y) / this.scale];
  }

  private move(e: PointerEvent) {
    const p = this.vessel.profile, i = this.drag;
    const [r, z] = this.locate(e);
    const half = (v: number) => Math.round(v * 2) / 2;
    const lo = i === 0 ? 0 : p[i - 1][1] + 3, hi = i === 0 ? 0 : i === p.length - 1 ? 300 : p[i + 1][1] - 3;
    p[i] = [half(Math.min(Math.max(r, 5), 150)), half(Math.min(Math.max(z, lo), hi))];
    this.render(true);
    this.onChange();
  }

  private moveHandle(e: PointerEvent) {
    const v = this.vessel, h = v.handle, wall = smoothProfile(v.profile), height = wall[wall.length - 1][1];
    const path = handlePath(v, wall, isShaped(v) ? surfaceRadius(v) : undefined);
    const top = path[0].z, bottom = path[path.length - 1].z, [r, z] = this.locate(e);
    const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);
    if (this.grip === 2) {
      const high = highFor(h, z, top, bottom);
      // Snaps to the middle.
      h.high = Math.abs(high) < 0.08 ? 0 : Math.round(high * 20) / 20;
      h.reach = Math.round(clamp(r - radiusAt(wall, (top + bottom) / 2) + h.thickness / 2, 12, 60));
    } else {
      const [a, b] = this.grip === 0 ? [clamp(z, bottom + 20, height), bottom] : [top, clamp(z, 0, top - 20)];
      h.span = Math.round(clamp(a - b, 20, 150));
      h.mid = clamp((this.grip === 0 ? b + h.span / 2 : a - h.span / 2) / height, 0.2, 0.8);
    }
    this.render(true);
    this.onChange();
  }

  render(keepScale = false) {
    const v = this.vessel, pts = v.profile, height = pts[pts.length - 1][1];
    const wide = Math.max(...pts.map(p => p[0])) + (v.handle.on ? v.handle.reach + 2 : 0);
    if (!keepScale) this.scale = Math.min((H - 2 * PAD) / (height * 1.06), (W / 2 - PAD) / (wide * 1.06));
    const k = this.scale;
    const X = (r: number) => (W / 2 + r * k).toFixed(1), Y = (z: number) => (H - PAD - z * k).toFixed(1);
    const wall = smoothProfile(pts), surface = surfaceRadius(v), twist = twistAt(v, height);
    const inner = wall[0][0] - v.footRing;
    const foot = v.footDepth > 0 && inner > 4
      ? [[inner, 0], [inner - v.footDepth * 0.4, v.footDepth], [-inner + v.footDepth * 0.4, v.footDepth], [-inner, 0]] : [];
    const outline = [...wall, ...[...wall].reverse().map(([r, z]) => [-r, z]), ...foot.reverse()];
    const path = outline.map(([r, z], i) => `${i ? 'L' : 'M'}${X(r)} ${Y(z)}`).join('') + 'Z';
    const line = v.handle.on ? handlePath(v, wall, isShaped(v) ? surface : undefined) : [];
    const side = (k: number) => line.map(p => [p.x + k * p.size * Math.cos(p.angle), p.z + k * p.size * Math.sin(p.angle)]);
    // One band per step, so tight inner corners do not punch holes.
    const t = v.handle.thickness / 2, [outer, under] = [side(t), side(-t)];
    const handle = line.slice(1).map((_, i) =>
      `<path class="handle" d="M${[outer[i], outer[i + 1], under[i + 1], under[i]].map(([x, z]) => `${X(x)} ${Y(z)}`).join('L')}Z"/>`).join('');
    const tip = line.reduce((a, p) => (p.x > a.x ? p : a), line[0]);
    const grips = line.length ? [line[0], line[line.length - 1], tip].map((p, i) => {
      // The ends sit inside the wall: show them on it.
      const x = i < 2 ? radiusAt(wall, p.z) + 2 : p.x;
      return `<circle class="grip" data-g="${i}" cx="${X(x)}" cy="${Y(p.z)}" r="5"/>`;
    }).join('') : '';
    // Front half of each corner and rib.
    const ribs = crests(v).map(({ angle, turn }) => {
      let d = '', pen = false;
      for (let q = 0; q <= 40; q++) {
        const z = (q / 40) * height, a = angle + turn * twist(z);
        // Seen from the -y side, which is the front.
        if (Math.sin(a) > 0) { pen = false; continue; }
        d += `${pen ? 'L' : 'M'}${X(surface(a, z) * Math.cos(a))} ${Y(z)}`;
        pen = true;
      }
      return `<path class="rib" d="${d}"/>`;
    }).join('');
    const label = this.drag >= 0
      ? `<text x="8" y="16">Ø ${(pts[this.drag][0] * 2).toFixed(0)} mm, height ${pts[this.drag][1].toFixed(1)} mm</text>` : '';
    this.el.innerHTML = `${handle}<path class="body" d="${path}"/>${ribs}
      <line class="axis" x1="${W / 2}" x2="${W / 2}" y1="${PAD / 2}" y2="${H - PAD / 2}"/>
      ${pts.map(([r, z], i) => `<circle data-i="${i}" cx="${X(r)}" cy="${Y(z)}" r="6"/>`).join('')}${grips}${label}`;
  }
}
