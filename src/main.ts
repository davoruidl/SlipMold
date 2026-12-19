import { BEDS, defaultSettings, handleShapes, noHandle, patterns, plain, presets, sections } from './defaults.ts';
import { ProfileEditor } from './editor.ts';
import { readModel, save, to3mf, zip } from './files.ts';
import { build, suggest } from './jobs.ts';
import { swatch } from './pattern.ts';
import { handlePath, smoothProfile } from './profile.ts';
import { defaultStamp, FONTS, readLogo, stampOutline, type StampChoice } from './stamp.ts';
import { SectionEditor } from './section-editor.ts';
import { isShaped, sectionOutline } from './surface.ts';
import type { BuildResult, Imported, PatternKind, Settings, Source, Vessel } from './types.ts';
import { Viewer, type View } from './viewer.ts';

/** Plaster and water for one ml of mix, at 70 parts water to 100 parts plaster. */
const PLASTER_G = 0.926, WATER_G = 0.648;
/** mm3 of overlap that is facet noise rather than a tray that holds on to its plaster. */
const TRAP_LIMIT = 60;

const STORE = 'slipmold';
interface Saved { kind: Source['kind']; vessel: Vessel; settings: Settings; name: string; stamp: StampChoice }
const state: Saved = { kind: 'vessel', vessel: structuredClone(presets.Mug.vessel), settings: { ...defaultSettings }, name: 'mug', stamp: { ...defaultStamp } };
try {
  const old = JSON.parse(localStorage.getItem(STORE) ?? 'null') as Saved | null;
  if (old) Object.assign(state, old, { kind: 'vessel', stamp: { ...defaultStamp, ...old.stamp, logoSize: old.stamp?.logoSize ?? old.stamp?.width ?? defaultStamp.logoSize }, settings: { ...defaultSettings, ...old.settings }, vessel: { ...structuredClone(plain), ...old.vessel, handle: { ...noHandle, ...old.vessel.handle } } });
} catch { /* start fresh */ }
let model: Imported | undefined;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const viewer = new Viewer($<HTMLCanvasElement>('view'));
const editor = new ProfileEditor(() => { refresh(); changed(); });
const sectionEditor = new SectionEditor(() => { editor.set(state.vessel); changed(); });
const drawEditors = () => { editor.set(state.vessel); sectionEditor.set(state.vessel.section); };

// ------------------------------------------------------------------- controls

type Child = Node | string;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...kids);
  return el;
}

const refreshers: (() => void)[] = [];
/** Sliders whose end depends on the last build. */
const limits: (() => void)[] = [];
const refresh = () => refreshers.forEach(f => f());

const ICONS = {
  undo: 'M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3', redo: 'm15 14 5-5-5-5M20 9H10a6 6 0 0 0 0 12h3', open: 'M3 18V6h6l2 2h8v3M3 18l3-7h16l-3 7H3',
  plus: 'M12 5v14M5 12h14', minus: 'M5 12h14', fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5', cut: 'M12 3v18M9 5H5v14h4M15 5h4v14h-4',
  save: 'M12 4v11M7 10l5 5 5-5M5 20h14', left: 'm14 6-6 6 6 6', right: 'm10 6 6 6-6 6', all: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
};
function svg(box: string, inner: string) {
  const holder = document.createElement('div');
  holder.innerHTML = `<svg viewBox="${box}" aria-hidden="true">${inner}</svg>`;
  return holder.firstElementChild as SVGElement;
}
function iconButton(icon: keyof typeof ICONS, label: string, act: () => void) {
  const b = h('button', { type: 'button', className: 'round', title: label, onclick: act }, svg('0 0 24 24', `<path d="${ICONS[icon]}"/>`));
  b.setAttribute('aria-label', label);
  return b;
}

/** Name of a control, with a button that explains it. */
function titled(label: string, hint: string, id: string): [HTMLElement, HTMLElement | ''] {
  const name = h('label', { htmlFor: id }, label);
  if (!hint) return [h('span', { className: 'label' }, name), ''];
  const text = h('p', { className: 'hint', hidden: true }, hint);
  const why = h('button', { type: 'button', className: 'why', textContent: '?' });
  why.setAttribute('aria-label', `About ${label.toLowerCase()}`);
  why.setAttribute('aria-expanded', 'false');
  why.onclick = () => { text.hidden = !text.hidden; why.setAttribute('aria-expanded', `${!text.hidden}`); };
  return [h('span', { className: 'label' }, name, why), text];
}
let ids = 0;

/** Slider and number box bound to one value. `show` hides it when it does not apply. */
function number(label: string, unit: string, min: number, max: number, step: number,
  get: () => number, set: (v: number) => void, hint = '', show: () => boolean = () => true, reach?: () => number) {
  const id = `c${++ids}`;
  const range = h('input', { type: 'range', min: `${min}`, max: `${max}`, step: `${step}` });
  const box = h('input', { type: 'number', id, min: `${min}`, max: `${max}`, step: `${step}` });
  range.setAttribute('aria-label', label);
  const [name, text] = titled(label, hint, id);
  const row = h('div', { className: 'num' }, name, h('span', { className: 'value' }, box, h('small', {}, unit)), range, text);
  const fill = () => range.style.setProperty('--at', `${(100 * (+range.value - min)) / Math.max(+range.max - min, 1e-6)}%`);
  const apply = (raw: string) => {
    const v = parseFloat(raw);
    if (!Number.isFinite(v)) return;
    set(Math.min(Math.max(v, min), max));
    refresh();
    changed();
  };
  range.oninput = () => apply(range.value);
  box.onchange = () => { apply(box.value); refresh(); };
  if (reach) {
    const limit = () => { range.max = `${Math.min(Math.max(reach(), min + step), max)}`; range.value = `${get()}`; fill(); };
    limits.push(limit);
    refreshers.push(limit);
  }
  refreshers.push(() => {
    const v = +get().toFixed(2);
    range.value = `${v}`;
    box.value = `${v}`;
    fill();
    row.hidden = !show();
  });
  return row;
}

function check(label: string, get: () => boolean, set: (v: boolean) => void, hint = '', show: () => boolean = () => true) {
  const id = `c${++ids}`, box = h('input', { type: 'checkbox', id });
  const [name, text] = titled(label, hint, id);
  const row = h('div', { className: 'check' }, name, box, text);
  box.onchange = () => { set(box.checked); refresh(); changed(); };
  refreshers.push(() => { box.checked = get(); row.hidden = !show(); });
  return row;
}

/** Cards with a picture each. */
function cards(label: string, items: { name: string; picture: Node; pick: () => void; on?: () => boolean }[]) {
  const row = h('div', { className: 'cards' }, ...items.map(({ name, picture, pick, on }) => {
    const b = h('button', { type: 'button' }, picture, name);
    b.onclick = () => { pick(); drawEditors(); refresh(); changed(); };
    if (on) refreshers.push(() => b.setAttribute('aria-pressed', `${on()}`));
    return b;
  }));
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', label);
  return row;
}

/** Settings that are rarely needed, with a short summary. */
function more(summary: (() => string) | undefined, ...kids: Child[]) {
  const text = h('small');
  if (summary) refreshers.push(() => { text.textContent = summary(); });
  return h('details', {}, h('summary', {}, 'More options', ...(summary ? [text] : [])), h('div', { className: 'group' }, ...kids));
}

function choice<T extends string | number>(label: string, options: [T, string][], get: () => T, set: (v: T) => void) {
  const buttons = options.map(([v, text]) => {
    const b = h('button', { type: 'button', textContent: text });
    b.onclick = () => { set(v); refresh(); changed(); };
    refreshers.push(() => b.setAttribute('aria-pressed', `${get() === v}`));
    return b;
  });
  const group = h('div', { className: 'seg' }, ...buttons);
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', label);
  return group;
}

const only = (show: () => boolean, ...kids: Child[]) => {
  const box = h('div', { className: 'group' }, ...kids);
  refreshers.push(() => { box.hidden = !show(); });
  return box;
};

const s = () => state.settings;
const v = () => state.vessel;
const isVessel = () => state.kind === 'vessel';
const height = () => v().profile[v().profile.length - 1][1];
const widest = () => 2 * Math.max(...v().profile.map(p => p[0]));
const stretch = (r: number, z: number) => {
  v().profile = v().profile.map(([a, b]) => [a * r, b * z]);
  drawEditors();
};

const file = h('input', { type: 'file', accept: '.stl,.3mf,.obj,.step,.stp', hidden: true });
file.onchange = () => { if (file.files?.[0]) void load(file.files[0]); file.value = ''; };
const openButton = h('button', { type: 'button', className: 'button', textContent: 'Open a model' });
openButton.onclick = () => file.click();
const modelName = h('p', { className: 'hint' });
refreshers.push(() => { modelName.textContent = model ? `${state.name}, sizes read as mm` : 'STL, 3MF, OBJ or STEP. You can also drop a file anywhere.'; });

const stamp = () => state.stamp;
const words = h('textarea', { rows: 2, maxLength: 60, spellcheck: false });
words.setAttribute('aria-label', 'Stamp text');
words.oninput = () => { stamp().text = words.value; changed(); };
refreshers.push(() => { if (document.activeElement !== words) words.value = stamp().text; });
const font = h('select', {}, ...FONTS.map(f => h('option', { textContent: f, value: f })));
font.setAttribute('aria-label', 'Stamp font');
font.onchange = () => { stamp().font = font.value; changed(); };
refreshers.push(() => { font.value = stamp().font; });
const logoFile = h('input', { type: 'file', accept: '.svg,.png,.jpg,.jpeg,.webp', hidden: true });
logoFile.onchange = async () => {
  const f = logoFile.files?.[0];
  logoFile.value = '';
  if (!f) return;
  try {
    stamp().image = await readLogo(f);
    stamp().imageName = f.name;
    refresh();
    changed();
  } catch (e) { fail(e); }
};
const logoButton = h('button', { type: 'button', className: 'button', textContent: 'Choose a logo' });
logoButton.onclick = () => logoFile.click();
const logoName = h('p', { className: 'hint' });
refreshers.push(() => { logoName.textContent = stamp().imageName ?? 'SVG, PNG or JPG. Dark areas become the stamp.'; });
/** Largest size that fits the foot, in the terms of the size slider. Known after a build. */
let fits: number | undefined;
const reach = () => fits ?? 150;
const setSize = (x: number) => { if (stamp().kind === 'logo') stamp().logoSize = x; else stamp().width = x; };
const fillButton = h('button', { type: 'button', className: 'button', textContent: 'Fill the foot' });
fillButton.onclick = () => { if (fits) { setSize(fits); refresh(); changed(); } };
const fitHint = h('p', { className: 'hint' });
const showFit = () => {
  fillButton.disabled = !fits;
  fitHint.hidden = !fits;
  fitHint.textContent = fits ? `Up to ${fits} mm fits this foot.` : '';
};
refreshers.push(showFit);
limits.push(showFit);
const belowButton = h('button', { type: 'button', className: 'button', textContent: 'Look at it from below' });
belowButton.onclick = () => { cutOpen = false; show(); viewer.lookBelow(); };

const outlinePath = (pts: [number, number][], size: number) =>
  `<path d="${pts.map(([x, y], i) => `${i ? 'L' : 'M'}${(x * size).toFixed(1)} ${(-y * size).toFixed(1)}`).join('')}Z"/>`;
/** Side view of a vessel, with its handle. */
function sidePicture(vessel: Vessel, shape?: object) {
  const w = { ...vessel, handle: { ...vessel.handle, ...shape } }, wall = smoothProfile(w.profile), tall = wall[wall.length - 1][1];
  const body = outlinePath([...wall, ...[...wall].reverse().map(([r, z]): [number, number] => [-r, z])], 1);
  const grip = w.handle.on ? handlePath(w, wall) : [];
  const side = (k: number) => grip.map((p): [number, number] => {
    const t = (k * p.size * w.handle.thickness) / 2;
    return [p.x + t * Math.cos(p.angle), p.z + t * Math.sin(p.angle)];
  });
  const size = Math.max(tall, 2 * Math.max(...wall.map(p => p[0]), ...grip.map(p => p.x))) + 8;
  return svg(`${-size / 2} ${-tall / 2 - size / 2} ${size} ${size}`, (grip.length ? outlinePath([...side(1), ...side(-1).reverse()], 1) : '') + body);
}

const presetRow = cards('Starting shape', Object.entries(presets).map(([name, p]) => ({
  name, picture: sidePicture(p.vessel),
  pick: () => {
    state.vessel = structuredClone(p.vessel);
    Object.assign(state.settings, { splitAngle: 0, offsetX: 0, offsetY: 0, spout: 'rim' }, p.settings);
    state.name = name.toLowerCase();
  },
})));

const outlineRow = cards('Outline from above', ['Round', ...Object.keys(sections)].map(name => ({
  name,
  picture: svg('-25 -25 50 50', name === 'Round' ? '<circle r="22"/>' : outlinePath(sectionOutline({ ...plain.section, ...sections[name] }), 22)),
  pick: () => { Object.assign(v().section, name === 'Round' ? { on: false } : { on: true, ...structuredClone(sections[name]) }); },
  on: () => (name === 'Round' ? !v().section.on
    : v().section.on && v().section.repeat === sections[name].repeat && JSON.stringify(v().section.points) === JSON.stringify(sections[name].points)),
})));

const handleRow = cards('Handle shape', Object.entries(handleShapes).map(([name, shape]) => ({
  name, picture: sidePicture(presets.Mug.vessel, shape),
  pick: () => { Object.assign(v().handle, shape); },
  on: () => Object.entries(shape).every(([k, x]) => v().handle[k as keyof typeof shape] === x),
})));

const patternRow = cards('Pattern', Object.entries(patterns).map(([kind, { name, ...look }]) => ({
  name, picture: swatch(kind as PatternKind, 92, [110, 143, 208]),
  pick: () => {
    // Keeps the cells in proportion on tall and wide vessels.
    const rows = Math.min(Math.max(Math.round((look.rows ?? 1) * (height() / widest()) * 0.8), 1), 30);
    Object.assign(v().pattern, look, { kind }, look.rows ? { rows } : {});
    // A patterned wall cannot slide straight up out of a one-piece mold.
    if (kind !== 'none' && s().sides === 1) { s().sides = 3; s().bottom = v().footDepth > 0; }
  },
  on: () => v().pattern.kind === kind,
})));

const suggestButton = h('button', { type: 'button', className: 'button', textContent: 'Find the simplest split' });
suggestButton.onclick = async () => {
  const src = source();
  if (!src) return;
  busy('Trying splits');
  try {
    const found = await suggest(src, await settings());
    if (!found) return;
    const { undercutPercent: _, ...layout } = found;
    Object.assign(state.settings, layout);
    refresh();
    changed();
  } catch (e) { fail(e); }
};

const rotate = (axis: 0 | 1 | 2) => number(`Turn ${'XYZ'[axis]}`, '°', -180, 180, 5,
  () => model?.rotate[axis] ?? 0, x => { if (model) model.rotate[axis] = x; });

const bed = h('select');
bed.setAttribute('aria-label', 'Printer');
bed.append(...Object.keys(BEDS).map(k => h('option', { textContent: k, value: k })));
bed.onchange = () => { s().bed = BEDS[bed.value]; changed(); };
refreshers.push(() => { bed.value = Object.keys(BEDS).find(k => BEDS[k].join() === s().bed.join()) ?? Object.keys(BEDS)[0]; });

const pattern = () => v().pattern;
/** For settings the drawings show. */
const edited = <T>(set: (x: T) => void) => (x: T) => { set(x); drawEditors(); };
const twisting = () => more(() => (v().twist.from || v().twist.to < 1 ? `${Math.round(v().twist.from * 100)} to ${Math.round(v().twist.to * 100)}% of the height` : 'Twists over the whole height'),
  number('Twist starts at', '%', 0, 95, 5, () => v().twist.from * 100, edited(x => { v().twist.from = x / 100; v().twist.to = Math.max(v().twist.to, x / 100 + 0.05); }), 'Height where the twist begins. Shared by the outline, the pattern and the ribs.'),
  number('Twist ends at', '%', 5, 100, 5, () => v().twist.to * 100, edited(x => { v().twist.to = x / 100; v().twist.from = Math.min(v().twist.from, x / 100 - 0.05); }), 'Height where the twist stops'),
  check('Start and stop gently', () => v().twist.smooth, edited(x => { v().twist.smooth = x; })));

type Step = 'shape' | 'mold' | 'trays' | 'make';
interface Tab { title: string; show?: () => boolean; kids: Child[] }
const files = h('div', { className: 'files' }), plasterTable = h('div'), sizes = h('dl');

const steps: Record<Step, { title: string; tabs: Record<string, Tab> }> = {
  shape: { title: 'Shape', tabs: {
    outline: { title: 'Outline', kids: [
      choice('Shape source', [['vessel', 'Design a vessel'], ['mesh', 'Import a model']], () => state.kind, k => { state.kind = k; }),
      only(isVessel,
        editor.el,
        h('p', { className: 'hint' }, 'Drag points to shape the outside. Double-click to add or remove a point.'),
        number('Height', 'mm', 15, 250, 1, height, x => stretch(1, x / height())),
        number('Widest', 'mm', 20, 250, 1, widest, x => stretch(x / widest(), 1), 'Widest diameter, measured at the farthest corners, without the handle'),
        h('h3', {}, 'Start from'), presetRow),
      only(() => !isVessel(),
        openButton, file, modelName,
        only(() => !!model,
          number('Scale', '%', 5, 400, 1, () => (model?.scale ?? 1) * 100, x => { if (model) model.scale = x / 100; }),
          rotate(0), rotate(1), rotate(2),
          h('p', { className: 'hint' }, 'The side facing up becomes the pouring hole. Turn figures upside down so they fill through the base.'),
          check('Fill the hollow inside', () => s().fillInterior, x => { s().fillInterior = x; }, 'Slip only needs the outer shape. The wall forms on the plaster.'),
          number('Rim trim', 'mm', 0, 40, 0.5, () => s().rimTrim, x => { s().rimTrim = x; }, 'Cuts the top level, for models with an uneven rim'))),
    ] },
    above: { title: 'From above', show: isVessel, kids: [
      outlineRow,
      only(() => v().section.on,
        sectionEditor.el,
        h('p', { className: 'hint' }, 'Drag the large points. Double-click to add or remove one. The grey circle is the side profile.'),
        number('Repeats', '', 1, 12, 1, () => v().section.repeat, edited(x => { v().section.repeat = Math.round(x); }), 'Number of corners, when there is one point'),
        number('Rounding', '%', 0, 100, 1, () => v().section.rounding * 100, edited(x => { v().section.rounding = x / 100; }), 'Corner rounding'),
        number('Twist', '°', -360, 360, 5, () => v().section.twist, edited(x => { v().section.twist = x; }), 'Turn of the outline from foot to rim'),
        number('At the foot', '%', 0, 100, 5, () => v().section.foot * 100, edited(x => { v().section.foot = x / 100; }), 'How strong the outline is at the foot. 0 is round.'),
        number('At the rim', '%', 0, 100, 5, () => v().section.rim * 100, edited(x => { v().section.rim = x / 100; }), 'How strong the outline is at the rim. 0 is round.'),
        twisting()),
    ] },
    pattern: { title: 'Pattern', show: isVessel, kids: [
      patternRow,
      only(() => pattern().kind !== 'none',
        number('Depth', 'mm', 0.5, 6, 0.1, () => pattern().depth, edited(x => { pattern().depth = x; }), 'Depth of the grooves at the widest point, after firing. Glaze softens anything under 1 mm.'),
        number('Sharpness', '%', 0, 100, 5, () => pattern().sharpness * 100, edited(x => { pattern().sharpness = x / 100; }), 'From soft swells to crisp edges'),
        more(() => `${pattern().kind === 'rings' ? '' : `${pattern().repeats} repeats, `}${pattern().rows} rows`,
          number('Repeats', '', 3, 40, 1, () => pattern().repeats, edited(x => { pattern().repeats = Math.round(x); }), 'How often the pattern repeats around', () => pattern().kind !== 'rings'),
          number('Rows', '', 1, 30, 1, () => pattern().rows, edited(x => { pattern().rows = Math.round(x); }), 'How often it repeats from foot to rim'),
          number('Twist', '°', -360, 360, 5, () => pattern().twist, edited(x => { pattern().twist = x; }), 'Turn of the pattern from foot to rim', () => pattern().kind !== 'rings'),
          number('Plain at the foot', 'mm', 0, 60, 1, () => pattern().foot, edited(x => { pattern().foot = x; }), 'Height of the smooth band at the foot'),
          number('Plain at the rim', 'mm', 0, 60, 1, () => pattern().rim, edited(x => { pattern().rim = x; }), 'Height of the smooth band at the rim, which is nicer to drink from')),
        only(() => s().sides < 4, h('p', { className: 'hint' }, 'Beside the seams a pattern gets shallower, so it can pull out of the plaster. Four side pieces keep the most of it.'))),
      check('Ribs', () => v().ribs.on, edited(x => { v().ribs.on = x; }), 'Grooves running up the outside, on any outline and under any pattern'),
      only(() => v().ribs.on,
        number('Count', '', 3, 30, 1, () => v().ribs.count, edited(x => { v().ribs.count = Math.round(x); })),
        number('Rib depth', 'mm', 0.5, 15, 0.5, () => v().ribs.depth, edited(x => { v().ribs.depth = x; }), 'Groove depth at the widest point. Shallower where the vessel is narrow.'),
        number('Crispness', '%', 0, 100, 5, () => v().ribs.sharpness * 100, edited(x => { v().ribs.sharpness = x / 100; }), 'From soft waves to crisp edges'),
        number('Rib twist', '°', -360, 360, 5, () => v().ribs.twist, edited(x => { v().ribs.twist = x; }), 'Turn of the ribs from foot to rim, separate from the outline. Zero gives straight flutes.'),
        twisting()),
    ] },
    handle: { title: 'Handle', show: isVessel, kids: [
      check('Handle', () => v().handle.on, edited(x => { v().handle.on = x; })),
      only(() => v().handle.on,
        handleRow,
        h('p', { className: 'hint' }, 'You can also drag the blue points in the Outline tab.'),
        number('Position', '%', 20, 80, 1, () => v().handle.mid * 100, edited(x => { v().handle.mid = x / 100; }), 'Height of its middle'),
        number('Span', 'mm', 20, 150, 1, () => v().handle.span, edited(x => { v().handle.span = x; }), 'Distance between its two ends'),
        number('Reach', 'mm', 12, 60, 1, () => v().handle.reach, edited(x => { v().handle.reach = x; }), 'How far it stands out'),
        number('Width', 'mm', 5, 40, 0.5, () => v().handle.width, x => { v().handle.width = x; }, 'Across, as seen from the front'),
        number('Thickness', 'mm', 4, 20, 0.5, () => v().handle.thickness, edited(x => { v().handle.thickness = x; })),
        check('Cast in its own mold', () => v().handle.separate, x => { v().handle.separate = x; }, 'A solid handle you join to the body with slip. Cast on the body, it drains hollow.'),
        more(undefined,
          number('Fullest at', '%', -100, 100, 5, () => v().handle.high * 100, edited(x => { v().handle.high = x / 100; }), 'Where it stands out most: high like an ear, in the middle, or low'),
          number('Squareness', '%', 0, 100, 5, () => v().handle.square * 100, edited(x => { v().handle.square = x / 100; }), 'From a round loop to square corners'),
          number('Flat sides', '%', 0, 100, 5, () => v().handle.edges * 100, x => { v().handle.edges = x / 100; }, 'Cross-section, from oval to a flat strap with rounded edges'),
          number('Lower end', '%', 50, 150, 5, () => v().handle.lower * 100, edited(x => { v().handle.lower = x / 100; }), 'Size of the lower end compared to the upper one'),
          number('Wide ends', '%', 0, 100, 5, () => v().handle.flare * 100, edited(x => { v().handle.flare = x / 100; }), 'Thickens the handle where it joins the body, for a stronger joint'))),
    ] },
    foot: { title: 'Foot', kids: [
      only(isVessel,
        number('Foot recess', 'mm', 0, 10, 0.5, () => v().footDepth, edited(x => { v().footDepth = x; }), 'Hollow under the foot. With side pieces this needs a bottom piece.'),
        check('Keep the floor inside flat', () => v().flatInside, edited(x => { v().flatInside = x; }), 'Makes the foot ring narrow enough to fill with solid clay, so the recess does not show inside', () => v().footDepth > 0 && !s().core),
        number('Foot ring', 'mm', 2, 20, 0.5, () => v().footRing, edited(x => { v().footRing = x; }), '', () => v().footDepth > 0 && (s().core || !v().flatInside))),
      check('Stamp', () => stamp().on, x => { stamp().on = x; }, 'Text or a logo under the foot'),
      only(() => stamp().on,
        choice('Stamp type', [['text', 'Text'], ['logo', 'Logo']], () => stamp().kind, x => { stamp().kind = x; }),
        only(() => stamp().kind === 'text', words, font, check('Bold', () => stamp().bold, x => { stamp().bold = x; })),
        only(() => stamp().kind === 'logo', logoButton, logoFile, logoName, check('Swap dark and light', () => stamp().invert, x => { stamp().invert = x; })),
        number('Text width', 'mm', 5, 150, 1, () => stamp().width, x => { stamp().width = x; }, 'Width after firing', () => stamp().kind === 'text', reach),
        number('Logo size', 'mm', 5, 150, 1, () => stamp().logoSize, x => { stamp().logoSize = x; }, 'Longest side after firing', () => stamp().kind === 'logo', reach),
        fitHint, fillButton,
        choice('Stamp style', [['in', 'Pressed in'], ['out', 'Raised']], () => (stamp().raised ? 'out' : 'in'), x => { stamp().raised = x === 'out'; }),
        number('Stamp depth', 'mm', 0.4, 3, 0.1, () => stamp().depth, x => { stamp().depth = x; }, 'Around 1 mm stays readable under glaze'),
        number('Turn', '°', -180, 180, 5, () => stamp().turn, x => { stamp().turn = x; }),
        belowButton,
        only(() => s().sides > 1, h('p', { className: 'hint' }, 'A stamp needs a separate bottom piece, so the mold has one.'))),
    ] },
    clay: { title: 'Clay', kids: [
      number('Shrinkage', '%', 0, 25, 0.5, () => s().shrinkage, x => { s().shrinkage = x; }, 'Total shrinkage of your slip from wet to fired. The mold is enlarged to compensate.'),
      choice('Inside', [['drain', 'Drain cast'], ['core', 'Plaster core']], () => (s().core ? 'core' : 'drain'), x => { s().core = x === 'core'; }),
      only(() => !s().core, h('p', { className: 'hint' }, 'You pour the slip out once a wall has formed. The inside follows the outside.')),
      only(() => s().core, h('p', { className: 'hint' }, 'A round core shapes the inside and the walls fill solid. Lift it out as soon as the clay holds its shape, before shrinkage grips it.')),
      number('Clay wall', 'mm', 2, 15, 0.5, () => s().clayWall, x => { s().clayWall = x; }, 'Wall thickness. With a core this is the thinnest spot.'),
      only(() => s().core,
        number('Floor', 'mm', 2, 25, 0.5, () => s().coreFloor, x => { s().coreFloor = x; }, 'Clay under the core'),
        number('Corner', 'mm', 0, 40, 1, () => s().coreCorner, x => { s().coreCorner = x; }, 'Rounding between the floor inside and the wall'),
        number('Taper', '°', 1, 15, 0.5, () => s().coreDraft, x => { s().coreDraft = x; }, 'Slant of the inside wall. More makes the core easier to lift out.')),
    ] },
  } },
  mold: { title: 'Plaster mold', tabs: {
    split: { title: 'Pieces', kids: [
      choice('Pieces', [[1, 'One piece'], [2, '2 sides'], [3, '3'], [4, '4']] as [Settings['sides'], string][], () => s().sides, x => { s().sides = x; }),
      suggestButton,
      number('Plaster wall', 'mm', 12, 50, 1, () => s().plaster, x => { s().plaster = x; }, 'Thinnest plaster around the cast. 20 to 30 mm absorbs well.'),
      only(() => s().sides > 1,
        check('Separate bottom piece', () => s().bottom, x => { s().bottom = x; }, 'Needed for a recessed foot', () => !stamp().on),
        check('Fill what locks beside the seams', () => v().ease, x => { v().ease = x; }, 'Fills in corners and grooves only where they would lock in the plaster', () => isVessel() && isShaped(v())),
        number('Split angle', '°', 0, 180, 1, () => s().splitAngle, x => { s().splitAngle = x; }, 'Turns the seams around the cast'),
        number('Shift X', 'mm', -60, 60, 0.5, () => s().offsetX, x => { s().offsetX = x; }, 'Moves the split off centre', () => !isVessel()),
        number('Shift Y', 'mm', -60, 60, 0.5, () => s().offsetY, x => { s().offsetY = x; }, 'Moves the split off centre', () => !isVessel())),
    ] },
    pour: { title: 'Pouring hole', kids: [
      only(() => !s().core, choice('Pouring hole', [['rim', 'Follows the rim'], ['round', 'Round hole']], () => s().spout, x => { s().spout = x; })),
      number('Hole width', 'mm', 10, 120, 1, () => s().spoutDiameter, x => { s().spoutDiameter = x; }, '', () => s().spout === 'round' && !s().core),
      number('Hole height', 'mm', 5, 50, 1, () => s().spoutHeight, x => { s().spoutHeight = x; }, 'Extra height that tops up the slip level. Trimmed off the cast.'),
      number('Hole flare', '°', 2, 30, 1, () => s().spoutFlare, x => { s().spoutFlare = x; }, 'How much it widens towards the top'),
    ] },
    keys: { title: 'Keys', show: () => s().sides > 1, kids: [
      h('p', { className: 'hint' }, 'Domes and dimples line the plaster pieces up.'),
      number('Key radius', 'mm', 3, 10, 0.5, () => s().keyRadius, x => { s().keyRadius = x; }),
      number('Key gap', 'mm', 0, 0.6, 0.05, () => s().keyClearance, x => { s().keyClearance = x; }, 'Clearance around the alignment keys'),
    ] },
  } },
  trays: { title: 'Printed trays', tabs: {
    type: { title: 'Trays', kids: [
      h('h3', {}, 'Printer'), bed,
      h('h3', {}, 'Tray type'),
      choice('Tray type', [['open', 'Comes apart'], ['one', 'One piece']], () => (s().takeApart ? 'open' : 'one'), x => { s().takeApart = x === 'open'; }),
      only(() => s().takeApart, h('p', { className: 'hint' }, 'Slide the clips up, pull the walls off and lift the plaster out. Then use the tray again.')),
      only(() => !s().takeApart, h('p', { className: 'hint' }, 'Fewer prints, but you have to flex the tray to get the plaster out.')),
      h('p', { className: 'hint' }, 'Anything larger than the bed is split into pieces with connectors.'),
    ] },
    fit: { title: 'Fit', kids: [
      number('Tray wall', 'mm', 1.2, 6, 0.4, () => s().wall, x => { s().wall = x; }, 'Thicker walls bulge less under wet plaster. On a one-piece tray, thinner walls flex more, which helps the plaster out.'),
      number('Clip gap', 'mm', 0, 0.5, 0.05, () => s().clipGap, x => { s().clipGap = x; }, 'Raise it if the clips stop too high, lower it if they slide down without gripping', () => s().takeApart),
      number('Tray base', 'mm', 1.2, 8, 0.4, () => s().base, x => { s().base = x; }),
      number('Draft', '°', 0, 8, 0.5, () => s().draft, x => { s().draft = x; }, 'Slant of the tray walls so the plaster block slides out', () => !s().takeApart || s().core),
    ] },
  } },
  make: { title: 'Make', tabs: {
    files: { title: 'Print files', kids: [files] },
    plaster: { title: 'Plaster', kids: [plasterTable, h('p', { className: 'hint' }, '70 parts water to 100 parts plaster, with 5% spare because some always stays in the bucket.')] },
    sizes: { title: 'Sizes', kids: [sizes] },
  } },
};

// --------------------------------------------------------------------- steps

const order = Object.keys(steps) as Step[];
const stepNames: Record<Step, string> = { shape: 'Shape', mold: 'Mold', trays: 'Trays', make: 'Make' };
let step: Step = 'shape';
/** Tab last used in each step. */
const open = Object.fromEntries(order.map(k => [k, Object.keys(steps[k].tabs)[0]])) as Record<Step, string>;
/** Shows the clay cut through the middle. */
let cutOpen = false;

const view = (): View => (step === 'shape' ? (cutOpen ? 'section' : 'object') : step === 'mold' ? 'mold' : step === 'trays' && s().takeApart ? 'open' : 'trays');
const explode = $('explode').querySelector('input')!;
const spread = () => { viewer.setExplode(+explode.value); explode.style.setProperty('--at', `${+explode.value / 2}%`); };
explode.oninput = spread;

function show() {
  const now = view();
  viewer.setView(now);
  $('explode').hidden = now !== 'mold' && now !== 'open';
  cutButton.hidden = step !== 'shape';
  cutButton.setAttribute('aria-pressed', `${cutOpen}`);
  drawPager();
}

function goTo(next: Step, tab = open[next]) {
  if (next === 'shape') cutOpen = tab === 'clay';
  step = next;
  open[next] = tab;
  if (next !== 'make') { picked = -1; viewer.focusPrint(-1); }
  $('title').textContent = steps[next].title;
  [...$('steps').children].forEach((b, i) => { if (order[i] === next) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current'); });
  const after = order[order.indexOf(next) + 1];
  $('next').textContent = after ? `Continue to ${stepNames[after].toLowerCase()}` : 'Download all files';
  drawFiles();
  drawTabs();
  $('pages').scrollTop = 0;
  show();
}

const pages = new Map<string, HTMLElement>();
for (const k of order) for (const [id, { kids }] of Object.entries(steps[k].tabs)) {
  const page = h('div', { className: 'page', id: `page-${k}-${id}` }, ...kids);
  page.setAttribute('role', 'tabpanel');
  page.setAttribute('aria-labelledby', `tab-${k}-${id}`);
  pages.set(`${k}-${id}`, page);
  $('pages').append(page);
}
function drawTabs() {
  const shown = Object.entries(steps[step].tabs).filter(([, t]) => !t.show || t.show());
  if (!shown.some(([id]) => id === open[step])) open[step] = shown[0][0];
  const had = $('tabs').contains(document.activeElement);
  $('tabs').replaceChildren(...shown.map(([id, { title }]) => {
    const b = h('button', { type: 'button', id: `tab-${step}-${id}`, textContent: title, onclick: () => goTo(step, id) });
    const on = id === open[step];
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', `${on}`);
    b.setAttribute('aria-controls', `page-${step}-${id}`);
    b.tabIndex = on ? 0 : -1;
    return b;
  }));
  const active = $(`tab-${step}-${open[step]}`);
  active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (had) active.focus();
  pages.forEach((page, key) => { page.hidden = key !== `${step}-${open[step]}`; });
}
$('tabs').onkeydown = e => {
  const all = [...$('tabs').children] as HTMLElement[], i = all.indexOf(document.activeElement as HTMLElement);
  const to = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : undefined;
  if (to !== undefined && i >= 0) { e.preventDefault(); all[(to + all.length) % all.length].click(); }
};
refreshers.push(() => { drawTabs(); show(); });

$('steps').append(...order.map(k => h('button', { type: 'button', textContent: stepNames[k], onclick: () => goTo(k) })));
$('next').onclick = () => { const after = order[order.indexOf(step) + 1]; if (after) goTo(after); else downloadAll?.(); };

const cutButton = iconButton('cut', 'Cut open', () => { cutOpen = !cutOpen; show(); });
$('tools').append(iconButton('plus', 'Zoom in', () => viewer.zoom(0.8)), iconButton('minus', 'Zoom out', () => viewer.zoom(1.25)),
  iconButton('fit', 'Fit to view', () => viewer.frame()), cutButton);

const nameBox = $<HTMLInputElement>('name');
nameBox.oninput = () => { state.name = nameBox.value; remember(); };
refreshers.push(() => { if (document.activeElement !== nameBox) nameBox.value = state.name; });
$('file').append(iconButton('open', 'Open a model', () => file.click()));

document.body.ondragover = e => e.preventDefault();
document.body.ondrop = e => {
  e.preventDefault();
  const f = e.dataTransfer?.files[0];
  if (f) void load(f);
};

/** Tells the 3D view what the panel and the bar cover. */
function layout() {
  const p = $('panel').getBoundingClientRect(), sheet = p.width > innerWidth * 0.8;
  viewer.setInset(sheet ? { left: 0, bottom: innerHeight - p.top, top: 58 } : { left: p.right, bottom: 0, top: 66 });
}
addEventListener('resize', layout);

// ---------------------------------------------------------------- undo, redo

const past: string[] = [];
let here = -1;
const undoButton = iconButton('undo', 'Undo', () => travel(-1)), redoButton = iconButton('redo', 'Redo', () => travel(1));
$('history').append(undoButton, redoButton);
function mark() {
  const now = JSON.stringify(state);
  if (past[here] !== now) {
    past.splice(here + 1, Infinity, now);
    if (past.length > 100) past.shift();
    here = past.length - 1;
  }
  undoButton.disabled = here <= 0;
  redoButton.disabled = here >= past.length - 1;
}
function travel(by: number) {
  mark(); // an edit made a moment ago may not be on the list yet
  if (!past[here + by]) return;
  here += by;
  Object.assign(state, JSON.parse(past[here]));
  drawEditors();
  refresh();
  changed();
  mark();
}
document.addEventListener('keydown', e => {
  if (!(e.ctrlKey || e.metaKey) || (e.target as Element).matches('textarea, input:not([type=range], [type=checkbox])')) return;
  const key = e.key.toLowerCase();
  if (key !== 'z' && key !== 'y') return;
  e.preventDefault();
  travel(key === 'y' || e.shiftKey ? 1 : -1);
});

// ------------------------------------------------------------------ building

function source(): Source | undefined {
  if (isVessel()) return { kind: 'vessel', vessel: v() };
  return model && { kind: 'mesh', mesh: model };
}

const stage = $('stage'), statusButton = $<HTMLButtonElement>('status');
let remarks: { bad?: boolean; text: string }[] = [];
/** Problems are always listed, the rest on request. */
let expanded = false;
function drawNotes() {
  $('notes').replaceChildren(...remarks.filter(l => expanded || l.bad).map(l => h('p', { className: l.bad ? 'bad' : '', textContent: l.text })));
  statusButton.setAttribute('aria-expanded', `${expanded}`);
}
statusButton.onclick = () => { expanded = !expanded; drawNotes(); };
function busy(text: string) {
  statusButton.className = '';
  statusButton.textContent = text;
}
function notes(...all: typeof remarks) {
  remarks = all;
  const bad = all.filter(l => l.bad).length;
  statusButton.className = bad ? 'bad' : 'good';
  statusButton.textContent = bad ? `${bad} problem${bad > 1 ? 's' : ''}` : '✓ Releases';
  drawNotes();
}

function clearFiles() {
  prints = [];
  downloadAll = undefined;
  drawFiles();
  drawPager();
  plasterTable.replaceChildren();
  sizes.replaceChildren();
}
function fail(e: unknown) {
  stage.classList.add('stale');
  notes({ bad: true, text: e instanceof Error ? e.message : String(e) });
  clearFiles();
}

async function load(f: File) {
  busy('Reading the file');
  try {
    const mesh = await readModel(f);
    model = { mesh, scale: 1, rotate: [0, 0, 0] };
    state.kind = 'mesh';
    state.name = f.name.replace(/\.[^.]+$/, '');
    Object.assign(state.settings, { offsetX: 0, offsetY: 0, splitAngle: 0, rimTrim: 0 });
    refresh();
    changed();
  } catch (e) { fail(e); }
}

function remember() {
  try { localStorage.setItem(STORE, JSON.stringify(state)); } catch { /* storage full or blocked: carry on without remembering */ }
}
let timer = 0, settled = 0;
function changed() {
  remember();
  // Downloads must never hand out a tray that no longer matches the settings.
  downloadAll = undefined;
  drawFiles();
  clearTimeout(timer);
  timer = window.setTimeout(rebuild, 200);
  clearTimeout(settled);
  settled = window.setTimeout(mark, 400);
}

/** Longest side of an outline whose width is 1. */
const longSide = (outline: [number, number][][]) => 2 * Math.max(0.5, ...outline.map(l => Math.max(...l.map(p => p[1]))));

/** Settings plus the traced stamp. */
async function settings(): Promise<Settings> {
  const { on, kind, width, logoSize, depth, raised, turn } = stamp();
  if (!on) return s();
  const outline = await stampOutline(stamp());
  return { ...s(), stamp: { outline, width: kind === 'logo' ? logoSize / longSide(outline) : width, depth, raised, turn } };
}

let round = 0;
/** Size the stamp was cut down to, in the terms of the size slider. */
let reduced: number | undefined;
async function rebuild() {
  const mine = ++round;
  const src = source();
  if (!src) { notes({ text: 'Open a model to start.' }); busy('No model'); clearFiles(); stage.classList.add('stale'); return; }
  busy('Building');
  drawFiles();
  try {
    const all = await settings();
    if (mine !== round) return;
    const r = await build(src, all);
    if (!r) return; // replaced by a newer edit
    const unit = all.stamp && stamp().kind === 'logo' ? longSide(all.stamp.outline) : 1;
    fits = r.stampFit && Math.floor(r.stampFit * unit);
    reduced = r.stampWidth && r.stampWidth * unit;
    limits.forEach(f => f());
    stage.classList.remove('stale');
    viewer.show(r, s(), isVessel() ? v() : undefined);
    spread();
    if (isVessel() && v().flatInside && r.footRing) { v().footRing = r.footRing; editor.set(v()); }
    report(r);
  } catch (e) { fail(e); }
}

const mm = (d: number[]) => d.map(x => x.toFixed(0)).join(' × ');
/** One file to print. */
interface PrintFile { part: string; name: string; size: string; fits: boolean; file: string; data: () => Uint8Array }
/** In the order the 3D view has them. */
let prints: PrintFile[] = [];
/** Missing while the files do not match the settings. */
let downloadAll: (() => void) | undefined;
/** Print shown on its own, -1 for all. */
let picked = -1;
function pick(i: number) { picked = i; viewer.focusPrint(i); drawFiles(); drawPager(); }

function drawFiles() {
  const ready = !!downloadAll;
  if (!prints.length) {
    const busy = statusButton.textContent === 'Building';
    files.replaceChildren(h('p', { className: 'hint' }, busy ? 'Working out the prints. Detailed shapes take a few seconds.'
      : isVessel() || model ? 'There are no prints, because the mold could not be built. The message above says why.' : 'Open a model in the Shape step to get its prints.'));
  } else files.replaceChildren(...[...new Set(prints.map(p => p.part))].flatMap(part => [
    h('h3', {}, part),
    ...prints.flatMap((p, i) => {
      if (p.part !== part) return [];
      const down = iconButton('save', `Save ${p.part} ${p.name}`, () => save(p.file, p.data()));
      down.disabled = !ready;
      const choose = h('button', { type: 'button', onclick: () => pick(picked === i ? -1 : i) }, p.name, h('small', {}, p.size + (p.fits ? '' : ', too big')));
      choose.setAttribute('aria-pressed', `${picked === i}`);
      return [h('div', { className: `file${picked === i ? ' on' : ''}${p.fits ? '' : ' bad'}` }, choose, down)];
    }),
  ]));
  $<HTMLButtonElement>('next').disabled = step === 'make' && !ready;
}
const pagerText = h('span');
$('pager').append(iconButton('left', 'Previous print', () => pick((Math.max(picked, 0) + prints.length - 1) % prints.length)), pagerText,
  iconButton('right', 'Next print', () => pick((picked + 1) % prints.length)), iconButton('all', 'Show all prints', () => pick(-1)));
function drawPager() {
  $('pager').hidden = step !== 'make' || prints.length < 2;
  const p = prints[picked];
  pagerText.textContent = p ? `${picked + 1} of ${prints.length}: ${p.part} ${p.name.toLowerCase()}` : `${prints.length} prints`;
}

const slug = () => state.name.replace(/[^\w-]+/g, '-') || 'mold';

function report(r: BuildResult) {
  const lines: { bad?: boolean; text: string }[] = [];
  if (r.undercutPercent < 0.3) lines.push({ text: 'No undercuts. The cast releases from every piece.' });
  else lines.push({ bad: true, text: `${r.undercutPercent.toFixed(1)}% of the surface is undercut and will lock in the plaster. It is red in the Shape step. ${s().sides === 1 ? 'Use two or more side pieces' : 'Change the split or the shape'}.` });
  const stuck = r.parts.filter(p => p.trapped > TRAP_LIMIT).map(p => p.name);
  if (stuck.length) lines.push({ bad: true, text: `These trays will not release their plaster: ${stuck.join(', ')}.` });
  if (r.easedMm > 0.4) lines.push({ text: `The surface beside the seams is filled by up to ${r.easedMm.toFixed(1)} mm so the cast releases, shown in yellow in the Shape step.${s().sides < 4 ? ' More sides keep more of the shape.' : ''}` });
  if (r.thickest && r.thickest > Math.max(2.5 * s().clayWall, s().clayWall + 8)) {
    lines.push({ bad: true, text: `The clay is up to ${r.thickest.toFixed(0)} mm thick around the core, because a round core has to lift straight out. Thick spots dry slowly and crack. Drain casting suits this shape better.` });
  }
  const { bump, solid } = r.section;
  if (solid) lines.push({ bad: true, text: 'The clay wall is so thick that the piece fills solid. Reduce it.' });
  else if (bump > 0.5) {
    lines.push({ bad: true, text: `The foot recess shows as a ${bump.toFixed(1)} mm bump in the floor inside. ${isVessel()
      ? (v().flatInside ? 'Make the wall above the foot steeper, the recess shallower or the clay wall thicker.' : 'Turn on "Keep the floor inside flat".')
      : 'A narrower foot ring in the model or a thicker clay wall hides it.'}` });
  }
  if (reduced) lines.push({ text: `The stamp was reduced to ${Math.floor(reduced)} mm to fit the foot.` });
  const cut = r.parts.filter(p => p.pieces.length || p.extras.filter(x => x.name.startsWith('Wall')).length > 2);
  if (cut.length) lines.push({ text: `Larger than the print bed, so split into pieces that join: ${cut.map(p => p.name).join(', ')}. The cast gets a fine line where a plate is joined.` });
  const big = r.parts.flatMap(p => [...(p.fits && p.pieces.every(x => x.fits) ? [] : [p.name]), ...p.extras.filter(x => !x.fits).map(x => `${p.name} ${x.name.toLowerCase()}`)]);
  if (big.length) lines.push({ bad: true, text: `Too big for the print bed, even in pieces: ${big.join(', ')}. Try more sides, a thinner plaster wall or a smaller object.` });
  if (!isVessel() && s().fillInterior) lines.push({ text: r.filledMl ? `Filled a ${r.filledMl.toFixed(0)} ml hollow inside.` : 'No hollow inside found. If the model is hollow, raise the rim trim until the rim is level.' });
  notes(...lines, ...r.warnings.map(text => ({ bad: true, text })));

  const dashed = (text: string) => text.toLowerCase().replace(/ /g, '-');
  prints = r.parts.flatMap(p => {
    const first = { ...p, name: `${p.assembly ? 'Plate' : 'Tray'}${p.pieces.length ? ' 1' : ''}` };
    return [first, ...p.pieces, ...p.extras].map(x => ({
      part: p.sharesWith ? `${p.name}, with the walls and clips of ${p.sharesWith}` : p.name, name: x.name, size: `${mm(x.size)} mm`, fits: x.fits,
      file: `${slug()}-${dashed(p.name)}-${dashed(x.name)}.3mf`, data: () => to3mf(`${state.name} ${p.name} ${x.name}`, x.form),
    }));
  });
  const all = prints;
  downloadAll = () => save(`${slug()}-trays.zip`, zip(Object.fromEntries(all.map(p => [p.file, p.data()]))));
  if (picked >= prints.length) picked = -1;
  drawFiles();
  drawPager();

  const grams = (volume: number, per: number) => `${(volume * per * 1.05).toFixed(0)} g`;
  const total = { name: 'Together', plasterMl: r.parts.reduce((a, p) => a + p.plasterMl, 0) };
  plasterTable.replaceChildren(h('table', {},
    h('thead', {}, h('tr', {}, ...['Piece', 'Plaster', 'Water'].map(x => h('th', { scope: 'col' }, x)))),
    h('tbody', {}, ...[...r.parts, total].map(p => h('tr', {}, h('th', { scope: 'row' }, p.name), h('td', {}, grams(p.plasterMl, PLASTER_G)), h('td', {}, grams(p.plasterMl, WATER_G)))))));
  const facts = [['Fired size', `${mm(r.firedSize)} mm`], ['Size in the mold', `${mm(r.moldSize)} mm`], ['Slip to fill it', `${r.slipMl.toFixed(0)} ml`], ['Files to print', `${prints.length}`]];
  sizes.replaceChildren(...facts.flatMap(([k, x]) => [h('dt', {}, k), h('dd', {}, x)]));
}

drawEditors();
refresh();
goTo('shape');
layout();
mark();
void rebuild();
