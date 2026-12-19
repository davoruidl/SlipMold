import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';
import { surfaceRadius } from './surface.ts';
import type { BuildResult, MeshData, Settings, Vessel } from './types.ts';

export type View = 'object' | 'section' | 'mold' | 'open' | 'trays';

const PLASTER = [0xf4f2ee, 0xebebea, 0xf0ece5, 0xe6e8ec, 0xe9ebe6];
const CAST = 0x7f9fdc, UNDERCUT = 0xd6322c, EASED = 0xe0b03a, HANDLE = 0x7f9fdc, STAMP = 0x14264d, TRAY = 0xf08a4b, TRAY_ALT = 0xd9702f, WALL = 0xf6b184, CLIP = 0x1f4fa8, TOO_BIG = 0xd6322c;

/** Where each view is first seen from. */
const FROM: Record<View, [number, number, number]> = { object: [260, -340, 260], mold: [260, -340, 260], section: [0, -500, 0.5], open: [220, -340, 300], trays: [60, -300, 420] };

export class Viewer {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(35, 1, 1, 8000);
  private controls: OrbitControls;
  private groups: Record<View, THREE.Group> = { object: new THREE.Group(), section: new THREE.Group(), mold: new THREE.Group(), open: new THREE.Group(), trays: new THREE.Group() };
  /** Mold pieces, moved by the slider. */
  private movers: { mesh: THREE.Object3D; pull: THREE.Vector3 }[] = [];
  /** Tray pieces: they set off one after the other, each between two slider positions. */
  private steps: { mesh: THREE.Object3D; move: THREE.Vector3; from: number; to: number }[] = [];
  private view: View = 'mold';
  private framed = '';
  private ground = new THREE.Group();
  private sun = new THREE.DirectionalLight(0xfff4e2, 2.2);
  /** Prints on their beds, in the order of the print list. */
  private beds: THREE.Group[] = [];
  private only = -1;
  /** Pixels covered by the panel and the top bar. */
  private inset = { left: 0, bottom: 0, top: 0 };
  private size = { w: 1, h: 1 };

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(260, -340, 260);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.addEventListener('change', () => this.draw());
    this.renderer.shadowMap.enabled = true;
    const fill = new THREE.DirectionalLight(0xffffff, 0.7);
    fill.position.set(1, -0.7, 1.4);
    this.camera.add(fill);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.normalBias = 0.6;
    this.sun.shadow.radius = 6;
    // Floor that only shows its dots and the shadows on it.
    const shade = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ color: 0x4a4338, opacity: 0.22 }));
    shade.receiveShadow = true;
    const dots = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      vertexShader: 'varying vec2 p; varying vec2 q; void main() { p = (modelMatrix * vec4(position, 1.0)).xy; q = position.xy * 2.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: 'varying vec2 p; varying vec2 q; void main() { vec2 c = (fract(p / 10.0) - 0.5) * 10.0; float w = fwidth(p.x) + fwidth(p.y); float a = (1.0 - smoothstep(0.35, 0.35 + w, length(c))) * (1.0 - smoothstep(0.25, 1.0, length(q))) * clamp(2.0 - w, 0.0, 1.0); gl_FragColor = vec4(0.35, 0.32, 0.27, a * 0.22); }',
    }));
    dots.position.z = -0.1;
    this.ground.add(shade, dots);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0xcfc8bc, 1.9), this.sun, this.sun.target, this.ground, this.camera, ...Object.values(this.groups));
    const host = canvas.parentElement!;
    this.measure();
    new ResizeObserver(() => this.measure()).observe(host);
  }

  /** Keeps the middle of the picture clear of what covers it. */
  setInset(inset: { left: number; bottom: number; top: number }) {
    if (inset.left === this.inset.left && inset.bottom === this.inset.bottom && inset.top === this.inset.top) return;
    this.inset = inset;
    this.measure(); // the window may have changed size along with the layout
    this.frame();
  }

  private measure() {
    const { clientWidth: w, clientHeight: h } = this.renderer.domElement.parentElement!;
    if (!w || !h) return;
    this.size = { w, h };
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.shift();
  }

  private shift() {
    const { w, h } = this.size, { left, bottom, top } = this.inset;
    this.camera.setViewOffset(w, h, -left / 2, (bottom - top) / 2, w, h);
    this.camera.updateProjectionMatrix();
    this.draw();
  }

  zoom(by: number) {
    this.camera.position.sub(this.controls.target).multiplyScalar(by).add(this.controls.target);
    this.controls.update();
    this.draw();
  }

  /** Puts the floor and the sun where the visible things are. */
  private settle() {
    const box = this.bounds();
    this.ground.visible = this.view !== 'section' && !box.isEmpty();
    if (!this.ground.visible) return;
    const ball = box.getBoundingSphere(new THREE.Sphere()), r = Math.max(ball.radius, 40);
    this.ground.position.set(ball.center.x, ball.center.y, box.min.z - 0.3);
    this.ground.scale.set(r * 8, r * 8, 1);
    this.sun.position.copy(ball.center).add(new THREE.Vector3(-0.75, -1, 1.5).multiplyScalar(r * 2));
    this.sun.target.position.copy(ball.center);
    const cam = this.sun.shadow.camera;
    cam.left = cam.bottom = -r * 1.7; cam.right = cam.top = r * 1.7; cam.near = r * 0.2; cam.far = r * 7;
    cam.updateProjectionMatrix();
  }

  private bounds() {
    const box = new THREE.Box3();
    if (this.view === 'trays' && this.only >= 0 && this.beds[this.only]) return box.setFromObject(this.beds[this.only]);
    return box.setFromObject(this.groups[this.view]);
  }

  /** Shows one print on its bed, or all of them. */
  focusPrint(i: number) {
    this.only = i;
    this.beds.forEach((b, k) => { b.visible = i < 0 || k === i; });
    if (this.view === 'trays') this.frame();
  }

  private draw() {
    // Many prints side by side are metres wide, so what the camera can see grows with its distance.
    const d = this.camera.position.distanceTo(this.controls.target);
    this.camera.near = Math.max(d / 200, 0.5);
    this.camera.far = d * 4 + 4000;
    this.camera.updateProjectionMatrix();
    this.renderer.render(this.scene, this.camera);
  }

  /** Edges sharper than the crease angle, in radians, are shown as edges. */
  private geometry(m: MeshData, crease = 0.45): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(m.positions, 3));
    g.setIndex(new THREE.BufferAttribute(m.index, 1));
    return toCreasedNormals(g, crease);
  }

  private mesh(m: MeshData, color: number) {
    const mesh = new THREE.Mesh(this.geometry(m), new THREE.MeshStandardMaterial({ color, roughness: 0.8 }));
    mesh.castShadow = mesh.receiveShadow = true;
    return mesh;
  }

  /**
   * Inside of a vessel and its rim, for looks only: the drained wall follows the
   * outside at the clay's thickness. A core leaves it round.
   */
  private inside(v: Vessel, s: Settings): MeshData {
    const grow = 1 / (1 - s.shrinkage / 100), tall = v.profile[v.profile.length - 1][1], outer = surfaceRadius(v);
    // Slip evens out the relief by the time it reaches the inside.
    const soft = (a: number, z: number) => {
      if (v.pattern.kind === 'none') return outer(a, z);
      let sum = 0;
      for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) sum += outer(a + i * 0.04, Math.min(Math.max(z + j * 1.6, 0), tall));
      return sum / 25;
    };
    const wall = s.clayWall / grow, floor = Math.min(v.footDepth + (s.core ? s.coreFloor : s.clayWall) / grow, tall * 0.8);
    const M = 288, N = 60, positions: number[] = [], index: number[] = [];
    const ring = (z: number, radius: (a: number) => number) => {
      for (let k = 0; k < M; k++) { const a = (k / M) * 2 * Math.PI, r = radius(a); positions.push(r * Math.cos(a) * grow, r * Math.sin(a) * grow, z * grow); }
    };
    for (let q = 0; q <= N; q++) {
      const z = floor + ((tall - floor) * q) / N;
      // Rounded where the floor meets the wall.
      const e = Math.max(1 - (z - floor) / 5, 0), corner = 5 * (1 - Math.sqrt(1 - e * e));
      let least = Infinity;
      if (s.core) for (let k = 0; k < M; k += 2) least = Math.min(least, outer((k / M) * 2 * Math.PI, z));
      ring(z, a => Math.max((s.core ? least : soft(a, z)) - wall - corner, 0.5));
    }
    ring(tall, a => outer(a, tall));
    for (let q = 0; q <= N; q++) for (let k = 0; k < M; k++) {
      const n = (k + 1) % M, A = q * M + k, B = q * M + n;
      index.push(A, A + M, B + M, A, B + M, B);
    }
    positions.push(0, 0, floor * grow);
    for (let k = 0; k < M; k++) index.push((N + 2) * M, k, (k + 1) % M);
    return { positions: new Float32Array(positions), index: new Uint32Array(index) };
  }

  show(r: BuildResult, s: Settings, vessel?: Vessel) {
    for (const g of Object.values(this.groups)) {
      g.traverse(o => { (o as THREE.Mesh).geometry?.dispose(); });
      g.clear();
    }
    const { object, section, mold, open, trays } = this.groups;

    // Object, with undercuts painted.
    let shown = r.object, marks = r.undercut;
    if (vessel) {
      // The collar from the pouring hole gets trimmed off, so it is not part of the piece.
      const { positions: p, index: t } = r.object, rim = r.moldSize[2] - 0.06, keep: number[] = [];
      for (let i = 0; i < marks.length; i++) if (p[t[i * 3] * 3 + 2] + p[t[i * 3 + 1] * 3 + 2] + p[t[i * 3 + 2] * 3 + 2] < 3 * rim) keep.push(i);
      shown = { positions: p, index: new Uint32Array(keep.flatMap(i => [t[i * 3], t[i * 3 + 1], t[i * 3 + 2]])) };
      marks = Uint8Array.from(keep, i => r.undercut[i]);
      object.add(this.mesh(this.inside(vessel, s), CAST));
    }
    const geo = this.geometry(shown, vessel?.pattern.kind === 'diamond' ? 0.15 : 0.45);
    const paint = new Float32Array(marks.length * 9);
    const colors = [CAST, UNDERCUT, EASED, STAMP].map(c => new THREE.Color(c));
    marks.forEach((u, t) => { for (let k = 0; k < 3; k++) colors[u].toArray(paint, t * 9 + k * 3); });
    geo.setAttribute('color', new THREE.BufferAttribute(paint, 3));
    const cast = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55 }));
    cast.castShadow = cast.receiveShadow = true;
    object.add(cast);
    geo.computeBoundingBox();
    const box = geo.boundingBox!;
    if (r.handle) object.add(this.mesh(r.handle.joined, HANDLE));
    // The split only matters here while something locks.
    if (s.sides > 1 && r.undercutPercent >= 0.3) {
      const reach = Math.max(-box.min.x, -box.min.y, box.max.x, box.max.y) + 15, h = box.max.z - box.min.z + 20;
      for (let i = 0; i < s.sides; i++) {
        const plane = new THREE.Mesh(new THREE.PlaneGeometry(reach, h),
          new THREE.MeshBasicMaterial({ color: 0x1f4fa8, transparent: true, opacity: 0.14, side: THREE.DoubleSide, depthWrite: false }));
        plane.geometry.translate(reach / 2, 0, 0);
        plane.rotation.set(Math.PI / 2, 0, 0);
        const turn = new THREE.Group();
        turn.add(plane);
        turn.rotation.z = THREE.MathUtils.degToRad(s.splitAngle + (360 / s.sides) * i);
        turn.position.z = (box.min.z + box.max.z) / 2;
        object.add(turn);
      }
    }

    const cut = new THREE.BufferGeometry();
    cut.setAttribute('position', new THREE.BufferAttribute(r.section.clay.positions, 3));
    cut.setIndex(new THREE.BufferAttribute(r.section.clay.index, 1));
    section.add(new THREE.Mesh(cut, new THREE.MeshBasicMaterial({ color: CAST, side: THREE.DoubleSide })));

    // Plaster mold around the cast.
    this.movers = r.parts.map((p, i) => {
      const mesh = this.mesh(p.plaster, PLASTER[i % PLASTER.length]);
      mold.add(mesh);
      return { mesh, pull: new THREE.Vector3(...p.pull) };
    });
    mold.add(this.mesh(r.cast, CAST));
    if (r.handle) mold.add(this.mesh(r.handle.cast, HANDLE));

    // Closed trays with their plaster, ready to open.
    this.steps = [];
    let edge = 0;
    for (const { assembly: a } of r.parts) {
      if (!a) continue;
      const tray = new THREE.Group();
      const put = (m: MeshData, color: number, move: THREE.Vector3, from: number, to: number) => {
        const mesh = this.mesh(m, color);
        tray.add(mesh);
        this.steps.push({ mesh, move, from, to });
      };
      (a.plates ?? [a.plate]).forEach((m, i) => tray.add(this.mesh(m, i % 2 ? TRAY_ALT : TRAY)));
      for (const c of a.clips) put(c, CLIP, new THREE.Vector3(0, 0, a.height + 15), 0, 0.35);
      for (const w of a.walls) put(w.mesh, WALL, new THREE.Vector3(...w.pull).multiplyScalar(55), 0.35, 0.7);
      put(a.plaster, PLASTER[0], new THREE.Vector3(0, 0, a.height + 15), 0.7, 1);
      const box = new THREE.Box3().setFromObject(tray);
      tray.position.set(edge - box.min.x, -(box.min.y + box.max.y) / 2, 0);
      edge += box.max.x - box.min.x + 110;
      open.add(tray);
    }

    // One print bed per print.
    const prints = r.parts.flatMap(p => [p, ...p.pieces, ...p.extras]);
    this.beds = [];
    const [bx, by] = s.bed, perRow = prints.length > 5 ? Math.ceil(Math.sqrt(prints.length * 1.6)) : prints.length;
    prints.forEach((p, i) => {
      const x = (i % perRow) * (bx + 40), y = -Math.floor(i / perRow) * (by + 40);
      const tray = this.mesh(p.form, p.fits ? (/^(Clips|Joiners)/.test(p.name) ? CLIP : p.name.startsWith('Wall') ? WALL : TRAY) : TOO_BIG);
      tray.position.set(x, y, 0);
      const bed = new THREE.Mesh(new THREE.PlaneGeometry(bx, by), new THREE.MeshStandardMaterial({ color: 0x3b4648, roughness: 1 }));
      bed.receiveShadow = true;
      bed.position.set(x, y, -0.5);
      const spot = new THREE.Group();
      spot.add(tray, bed);
      spot.visible = this.only < 0 || this.only === i;
      trays.add(spot);
      this.beds.push(spot);
    });
    if (this.only >= prints.length) this.focusPrint(-1);
    this.setView(this.view);
    // Reframe only when the overall arrangement changes, not on every slider step.
    const key = `${r.parts.length} ${prints.length}`;
    if (this.framed !== key) { this.framed = key; this.frame(); }
    this.settle();
    this.draw();
  }

  /** 0 is closed, 200 is fully apart. */
  setExplode(mm: number) {
    for (const { mesh, move, from, to } of this.steps) {
      mesh.position.copy(move).multiplyScalar(Math.min(Math.max((mm / 200 - from) / (to - from), 0), 1));
    }
    for (const { mesh, pull } of this.movers) mesh.position.copy(pull).multiplyScalar(mm);
    this.draw();
  }

  setView(v: View) {
    const changed = v !== this.view;
    this.view = v;
    for (const [k, g] of Object.entries(this.groups)) g.visible = k === v;
    this.settle();
    if (changed) {
      this.camera.position.copy(this.controls.target).add(new THREE.Vector3(...FROM[v]));
      this.frame();
    } else this.draw();
  }

  /** Looks at the foot from below, with the stamp the right way up. */
  lookBelow() {
    this.camera.position.copy(this.controls.target).add(new THREE.Vector3(0, 60, -400));
    this.frame();
  }

  frame() {
    const box = this.bounds();
    if (box.isEmpty()) return;
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    this.settle();
    const fov = THREE.MathUtils.degToRad(this.camera.fov) / 2;
    const { w, h } = this.size, { left, bottom, top } = this.inset;
    const fit = Math.min(Math.tan(fov) * Math.max(h - bottom - top, 80) / h, Math.tan(fov) * Math.max(w - left, 80) / h);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    this.controls.target.copy(sphere.center);
    this.camera.position.copy(sphere.center).addScaledVector(dir, (sphere.radius * 1.02) / Math.sin(Math.atan(fit)));
    this.controls.update();
    this.draw();
  }
}
