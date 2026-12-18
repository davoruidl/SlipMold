import { sectionCorners, sectionOutline } from './surface.ts';
import type { Section } from './types.ts';

const W = 300, H = 230, R = 98, TAU = 2 * Math.PI;
const NS = 'http://www.w3.org/2000/svg';

/** Outline seen from above. Drag points, double-click to add one, double-click a point to remove it. */
export class SectionEditor {
  readonly el = document.createElementNS(NS, 'svg');
  private section!: Section;
  private drag = -1;

  constructor(onChange: () => void) {
    this.el.setAttribute('viewBox', `0 0 ${W} ${H}`);
    this.el.setAttribute('class', 'profile');
    this.el.setAttribute('role', 'img');
    this.el.setAttribute('aria-label', 'Top outline editor');
    this.el.addEventListener('pointerdown', e => {
      const i = (e.target as Element).getAttribute('data-i');
      if (i === null) return;
      this.drag = +i;
      this.el.setPointerCapture(e.pointerId);
    });
    this.el.addEventListener('pointermove', e => {
      if (this.drag < 0) return;
      const p = this.section.points, i = this.drag;
      const [t, r] = this.locate(e);
      // The first point anchors the pattern, the others stay between their neighbours.
      const lo = i ? p[i - 1][0] + 0.04 : 0, hi = i + 1 < p.length ? p[i + 1][0] - 0.04 : 0.96;
      p[i] = [i === 0 ? 0 : Math.min(Math.max(t, lo), hi), r];
      this.render();
      onChange();
    });
    const stop = () => {
      if (this.drag < 0) return;
      this.drag = -1;
      // The outline always reaches the side profile, so keep the farthest point on the circle.
      const p = this.section.points, max = Math.max(...p.map(q => q[1]));
      this.section.points = p.map(([t, r]) => [t, r / max]);
      this.render();
    };
    this.el.addEventListener('pointerup', stop);
    this.el.addEventListener('pointercancel', stop);
    this.el.addEventListener('dblclick', e => {
      const p = this.section.points, i = (e.target as Element).getAttribute('data-i');
      if (i !== null) {
        if (+i === 0) return;
        p.splice(+i, 1);
      } else {
        const [t, r] = this.locate(e);
        if (p.length >= 12 || t > 0.96 || p.some(q => Math.abs(q[0] - t) < 0.04)) return;
        p.push([t, r]);
        p.sort((a, b) => a[0] - b[0]);
      }
      const max = Math.max(...p.map(q => q[1]));
      this.section.points = p.map(([t, r]) => [t, r / max]);
      this.render();
      onChange();
    });
  }

  set(s: Section) { this.section = s; this.render(); }

  /** Pointer as [position within its repeat, radius]. */
  private locate(e: MouseEvent): [number, number] {
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(this.el.getScreenCTM()!.inverse());
    const x = p.x - W / 2, y = H / 2 - p.y;
    const a = (Math.atan2(y, x) + TAU) % TAU;
    return [((a / TAU) * this.section.repeat) % 1, Math.min(Math.max(Math.hypot(x, y) / R, 0.25), 1)];
  }

  render() {
    const s = this.section;
    const at = (x: number, y: number) => `${(W / 2 + x * R).toFixed(1)} ${(H / 2 - y * R).toFixed(1)}`;
    const path = (pts: [number, number][]) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${at(x, y)}`).join('') + 'Z';
    const polar = ([a, r]: [number, number]): [number, number] => [r * Math.cos(a), r * Math.sin(a)];
    const dots = Array.from({ length: s.repeat }, (_, k) => s.points.map(([t, r], i) => {
      const [cx, cy] = at(...polar([((k + t) / s.repeat) * TAU, r])).split(' ');
      return k ? `<circle class="echo" cx="${cx}" cy="${cy}" r="2.5"/>` : `<circle data-i="${i}" cx="${cx}" cy="${cy}" r="6"/>`;
    }).join('')).reverse().join('');
    this.el.innerHTML = `<circle class="guide" cx="${W / 2}" cy="${H / 2}" r="${R}"/>
      <path class="body" d="${path(sectionOutline(s))}"/><path class="cage" d="${path(sectionCorners(s).map(polar))}"/>${dots}`;
  }
}
