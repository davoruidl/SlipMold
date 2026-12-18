import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';
import type { BuildResult, MeshData, Settings } from './types.ts';

export type View = 'object' | 'section' | 'mold' | 'open' | 'trays';

const PLASTER = [0xf3f1ec, 0xe2e6e4, 0xeae4da, 0xdde1e8, 0xd9dcd6];
const CAST = 0x4f78c4, UNDERCUT = 0xd6322c, EASED = 0xe0b03a, HANDLE = 0x86a5dd, STAMP = 0x14264d, TRAY = 0xf08a4b, WALL = 0xf6b184, CLIP = 0x1f4fa8, TOO_BIG = 0xd6322c;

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

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(260, -340, 260);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.addEventListener('change', () => this.draw());
    const key = new THREE.DirectionalLight(0xffffff, 2.1);
    key.position.set(1, -0.7, 1.4);
    this.camera.add(key);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8d9a9c, 1.5), this.camera, ...Object.values(this.groups));
    const host = canvas.parentElement!;
    new ResizeObserver(() => {
      const { clientWidth: w, clientHeight: h } = host;
      if (!w || !h) return;
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.draw();
    }).observe(host);
  }

  private draw() { this.renderer.render(this.scene, this.camera); }

  private geometry(m: MeshData): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(m.positions, 3));
    g.setIndex(new THREE.BufferAttribute(m.index, 1));
    return toCreasedNormals(g, 0.45);
  }

  private mesh(m: MeshData, color: number) {
    return new THREE.Mesh(this.geometry(m), new THREE.MeshStandardMaterial({ color, roughness: 0.8 }));
  }

  show(r: BuildResult, s: Settings) {
    for (const g of Object.values(this.groups)) {
      g.traverse(o => { (o as THREE.Mesh).geometry?.dispose(); });
      g.clear();
    }
    const { object, section, mold, open, trays } = this.groups;

    // Object, with undercuts painted.
    const geo = this.geometry(r.object);
    const paint = new Float32Array(r.undercut.length * 9);
    const colors = [CAST, UNDERCUT, EASED, STAMP].map(c => new THREE.Color(c));
    r.undercut.forEach((u, t) => { for (let k = 0; k < 3; k++) colors[u].toArray(paint, t * 9 + k * 3); });
    geo.setAttribute('color', new THREE.BufferAttribute(paint, 3));
    object.add(new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7 })));
    geo.computeBoundingBox();
    const box = geo.boundingBox!;
    if (r.handle) object.add(this.mesh(r.handle.joined, HANDLE));
    if (s.sides > 1) {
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
      tray.add(this.mesh(a.plate, TRAY));
      for (const c of a.clips) put(c, CLIP, new THREE.Vector3(0, 0, a.height + 15), 0, 0.35);
      for (const w of a.walls) put(w.mesh, WALL, new THREE.Vector3(...w.pull).multiplyScalar(55), 0.35, 0.7);
      put(a.plaster, PLASTER[0], new THREE.Vector3(0, 0, a.height + 15), 0.7, 1);
      const box = new THREE.Box3().setFromObject(tray);
      tray.position.set(edge - box.min.x, -(box.min.y + box.max.y) / 2, 0);
      edge += box.max.x - box.min.x + 110;
      open.add(tray);
    }

    // One print bed per print.
    const prints = r.parts.flatMap(p => [p, ...p.extras]);
    const [bx, by] = s.bed, perRow = prints.length > 5 ? Math.ceil(Math.sqrt(prints.length * 1.6)) : prints.length;
    prints.forEach((p, i) => {
      const x = (i % perRow) * (bx + 40), y = -Math.floor(i / perRow) * (by + 40);
      const tray = this.mesh(p.form, p.fits ? (p.name === 'Clips' ? CLIP : p.name.startsWith('Wall') ? WALL : TRAY) : TOO_BIG);
      tray.position.set(x, y, 0);
      const bed = new THREE.Mesh(new THREE.PlaneGeometry(bx, by), new THREE.MeshBasicMaterial({ color: 0x3b4648 }));
      bed.position.set(x, y, -0.5);
      trays.add(tray, bed);
    });
    this.setView(this.view);
    // Reframe only when the overall arrangement changes, not on every slider step.
    const key = `${r.parts.length} ${prints.length}`;
    if (this.framed !== key) { this.framed = key; this.frame(); }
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
    const sphere = new THREE.Box3().setFromObject(this.groups[this.view]).getBoundingSphere(new THREE.Sphere());
    if (sphere.radius <= 0) return;
    const fov = THREE.MathUtils.degToRad(this.camera.fov) / 2;
    const fit = Math.min(Math.tan(fov), Math.tan(fov) * this.camera.aspect);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    this.controls.target.copy(sphere.center);
    this.camera.position.copy(sphere.center).addScaledVector(dir, (sphere.radius * 1.02) / Math.sin(Math.atan(fit)));
    this.controls.update();
    this.draw();
  }
}
