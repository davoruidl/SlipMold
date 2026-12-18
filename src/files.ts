import { strToU8, zipSync } from 'fflate';
import type { Mesh, Object3D } from 'three';
import type { MeshData } from './types.ts';

// ---------------------------------------------------------------------- import

function flatten(root: Object3D): MeshData {
  const positions: number[] = [], index: number[] = [];
  root.updateMatrixWorld(true);
  root.traverse(o => {
    const mesh = o as Mesh;
    if (!mesh.isMesh) return;
    const g = mesh.geometry.clone().applyMatrix4(mesh.matrixWorld);
    const p = g.getAttribute('position'), base = positions.length / 3;
    for (let i = 0; i < p.count; i++) positions.push(p.getX(i), p.getY(i), p.getZ(i));
    const n = g.index?.count ?? p.count;
    for (let i = 0; i < n; i++) index.push(base + (g.index ? g.index.getX(i) : i));
  });
  return { positions: new Float32Array(positions), index: new Uint32Array(index) };
}

export async function readModel(file: File): Promise<MeshData> {
  const ext = file.name.split('.').pop()?.toLowerCase();
  const buffer = await file.arrayBuffer();
  if (ext === 'stl') {
    const [{ STLLoader }, { Mesh }] = await Promise.all([import('three/addons/loaders/STLLoader.js'), import('three')]);
    return flatten(new Mesh(new STLLoader().parse(buffer)));
  }
  if (ext === '3mf') {
    const { ThreeMFLoader } = await import('three/addons/loaders/3MFLoader.js');
    return flatten(new ThreeMFLoader().parse(buffer));
  }
  if (ext === 'obj') {
    const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js');
    return flatten(new OBJLoader().parse(new TextDecoder().decode(buffer)));
  }
  if (ext === 'step' || ext === 'stp') {
    const [{ default: occt }, { default: url }] = await Promise.all([
      import('occt-import-js'), import('occt-import-js/dist/occt-import-js.wasm?url'),
    ]);
    const kernel = await occt({ locateFile: () => url });
    const result = kernel.ReadStepFile(new Uint8Array(buffer), {
      linearUnit: 'millimeter', linearDeflectionType: 'absolute_value', linearDeflection: 0.05, angularDeflection: 0.15,
    });
    if (!result.success) throw new Error('This STEP file could not be read.');
    const positions: number[] = [], index: number[] = [];
    for (const m of result.meshes) {
      const base = positions.length / 3;
      for (const v of m.attributes.position.array) positions.push(v);
      for (const i of m.index.array) index.push(base + i);
    }
    return { positions: new Float32Array(positions), index: new Uint32Array(index) };
  }
  throw new Error('Choose an STL, 3MF, OBJ or STEP file.');
}

// ---------------------------------------------------------------------- export

const escape = (s: string) => s.replace(/[<>&"]/g, c => `&#${c.charCodeAt(0)};`);

export function to3mf(name: string, { positions, index }: MeshData): Uint8Array {
  const v: string[] = [], t: string[] = [];
  const f = (x: number) => +x.toFixed(5);
  for (let i = 0; i < positions.length; i += 3) v.push(`<vertex x="${f(positions[i])}" y="${f(positions[i + 1])}" z="${f(positions[i + 2])}"/>`);
  for (let i = 0; i < index.length; i += 3) t.push(`<triangle v1="${index[i]}" v2="${index[i + 1]}" v3="${index[i + 2]}"/>`);
  const model = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
<resources><object id="1" type="model" name="${escape(name)}"><mesh>
<vertices>${v.join('\n')}</vertices>
<triangles>${t.join('\n')}</triangles>
</mesh></object></resources>
<build><item objectid="1"/></build>
</model>`;
  return zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
    '3D/3dmodel.model': strToU8(model),
  });
}

export function save(name: string, bytes: Uint8Array) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes as BlobPart]));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

export const zip = (files: Record<string, Uint8Array>) => zipSync(files, { level: 0 });
