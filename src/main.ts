import { BEDS, defaultSettings, handleShapes, noHandle, plain, presets, sections } from './defaults.ts';
import { ProfileEditor } from './editor.ts';
import { readModel, save, to3mf, zip } from './files.ts';
import { build, suggest } from './jobs.ts';
import { defaultStamp, FONTS, readLogo, stampOutline, type StampChoice } from './stamp.ts';
import { SectionEditor } from './section-editor.ts';
import { isShaped } from './surface.ts';
import type { BuildResult, Imported, PartResult, Settings, Source, Vessel } from './types.ts';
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

/** Slider and number box bound to one value. `show` hides it when it does not apply. */
function number(label: string, unit: string, min: number, max: number, step: number,
  get: () => number, set: (v: number) => void, hint = '', show: () => boolean = () => true, reach?: () => number) {
  const range = h('input', { type: 'range', min: `${min}`, max: `${max}`, step: `${step}` });
  const box = h('input', { type: 'number', min: `${min}`, max: `${max}`, step: `${step}` });
  range.setAttribute('aria-label', label);
  const row = h('label', { className: 'num', title: hint }, h('span', {}, label), range, box, h('small', {}, unit));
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
    const limit = () => { range.max = `${Math.min(Math.max(reach(), min + step), max)}`; range.value = `${get()}`; };
    limits.push(limit);
    refreshers.push(limit);
  }
  refreshers.push(() => {
    const v = +get().toFixed(2);
    range.value = `${v}`;
    box.value = `${v}`;
    row.hidden = !show();
  });
  return row;
}

function check(label: string, get: () => boolean, set: (v: boolean) => void, hint = '', show: () => boolean = () => true) {
  const box = h('input', { type: 'checkbox' });
  const row = h('label', { className: 'check', title: hint }, box, label);
  box.onchange = () => { set(box.checked); refresh(); changed(); };
  refreshers.push(() => { box.checked = get(); row.hidden = !show(); });
  return row;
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

const section = (title: string, ...kids: Child[]) => h('section', {}, h('h2', {}, title), ...kids);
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
const openButton = h('button', { type: 'button', className: 'wide', textContent: 'Open a model' });
openButton.onclick = () => file.click();
const modelName = h('p', { className: 'hint' });
refreshers.push(() => { modelName.textContent = model ? `${state.name}, sizes read as mm` : 'STL, 3MF, OBJ or STEP. You can also drop a file on the 3D view.'; });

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
const logoButton = h('button', { type: 'button', className: 'wide', textContent: 'Choose a logo' });
logoButton.onclick = () => logoFile.click();
const logoName = h('p', { className: 'hint' });
refreshers.push(() => { logoName.textContent = stamp().imageName ?? 'SVG, PNG or JPG. Dark areas become the stamp.'; });
/** Largest size that fits the foot, in the terms of the size slider. Known after a build. */
let fits: number | undefined;
const reach = () => fits ?? 150;
const setSize = (x: number) => { if (stamp().kind === 'logo') stamp().logoSize = x; else stamp().width = x; };
const fillButton = h('button', { type: 'button', className: 'wide', textContent: 'Fill the foot' });
fillButton.onclick = () => { if (fits) { setSize(fits); refresh(); changed(); } };
const fitHint = h('p', { className: 'hint' });
const showFit = () => {
  fillButton.disabled = !fits;
  fitHint.hidden = !fits;
  fitHint.textContent = fits ? `Up to ${fits} mm fits this foot.` : '';
};
refreshers.push(showFit);
limits.push(showFit);
const belowButton = h('button', { type: 'button', className: 'wide', textContent: 'Look at it from below' });
belowButton.onclick = () => { show('object'); viewer.lookBelow(); };

const presetRow = h('div', { className: 'presets' }, ...Object.entries(presets).map(([name, p]) => {
  const b = h('button', { type: 'button', textContent: name });
  b.onclick = () => {
    state.vessel = structuredClone(p.vessel);
    Object.assign(state.settings, { splitAngle: 0, offsetX: 0, offsetY: 0, spout: 'rim' }, p.settings);
    state.name = name.toLowerCase();
    drawEditors();
    refresh();
    changed();
  };
  return b;
}));

const outlineRow = h('div', { className: 'presets' }, ...['Round', ...Object.keys(sections)].map(name => {
  const b = h('button', { type: 'button', textContent: name });
  b.onclick = () => {
    Object.assign(v().section, name === 'Round' ? { on: false } : { on: true, ...structuredClone(sections[name]) });
    drawEditors();
    refresh();
    changed();
  };
  return b;
}));

const handleRow = h('div', { className: 'presets' }, ...Object.entries(handleShapes).map(([name, shape]) => {
  const b = h('button', { type: 'button', textContent: name });
  b.onclick = () => { Object.assign(v().handle, shape); drawEditors(); refresh(); changed(); };
  refreshers.push(() => b.setAttribute('aria-pressed', `${Object.entries(shape).every(([k, x]) => v().handle[k as keyof typeof shape] === x)}`));
  return b;
}));

const suggestButton = h('button', { type: 'button', className: 'wide', textContent: 'Find the simplest split' });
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

$('controls').append(
  section('Shape',
    choice('Shape source', [['vessel', 'Design a vessel'], ['mesh', 'Import a model']], () => state.kind, k => { state.kind = k; }),
    only(isVessel,
      presetRow, editor.el,
      h('p', { className: 'hint' }, 'Drag points to shape the outside. Double-click to add or remove a point.'),
      number('Height', 'mm', 15, 250, 1, height, x => stretch(1, x / height())),
      number('Widest', 'mm', 20, 250, 1, widest, x => stretch(x / widest(), 1), 'Widest diameter, measured at the farthest corners, without the handle'),
      number('Foot recess', 'mm', 0, 10, 0.5, () => v().footDepth, x => { v().footDepth = x; drawEditors(); }, 'Hollow under the foot. With side pieces this needs a bottom piece.'),
      check('Keep the floor inside flat', () => v().flatInside, x => { v().flatInside = x; drawEditors(); }, 'Makes the foot ring narrow enough to fill with solid clay, so the recess does not show inside', () => v().footDepth > 0 && !s().core),
      number('Foot ring', 'mm', 2, 20, 0.5, () => v().footRing, x => { v().footRing = x; drawEditors(); }, '', () => v().footDepth > 0 && (s().core || !v().flatInside)),
      h('h3', {}, 'Outline from above'),
      outlineRow,
      only(() => v().section.on,
        sectionEditor.el,
        h('p', { className: 'hint' }, 'Drag the large points. Double-click to add or remove one. The grey circle is the side profile.'),
        number('Repeats', '', 1, 12, 1, () => v().section.repeat, x => { v().section.repeat = Math.round(x); drawEditors(); }, 'Number of corners, when there is one point'),
        number('Rounding', '%', 0, 100, 1, () => v().section.rounding * 100, x => { v().section.rounding = x / 100; drawEditors(); }, 'Corner rounding'),
        number('Twist', '°', -360, 360, 5, () => v().section.twist, x => { v().section.twist = x; drawEditors(); }, 'Turn of the outline from foot to rim'),
        number('At the foot', '%', 0, 100, 5, () => v().section.foot * 100, x => { v().section.foot = x / 100; drawEditors(); }, 'How strong the outline is at the foot. 0 is round.'),
        number('At the rim', '%', 0, 100, 5, () => v().section.rim * 100, x => { v().section.rim = x / 100; drawEditors(); }, 'How strong the outline is at the rim. 0 is round.')),
      check('Ribs', () => v().ribs.on, x => { v().ribs.on = x; drawEditors(); }, 'Grooves running up the outside, on any outline'),
      only(() => v().ribs.on,
        number('Count', '', 3, 30, 1, () => v().ribs.count, x => { v().ribs.count = Math.round(x); drawEditors(); }),
        number('Depth', 'mm', 0.5, 15, 0.5, () => v().ribs.depth, x => { v().ribs.depth = x; drawEditors(); }, 'Groove depth at the widest point. Shallower where the vessel is narrow.'),
        number('Crispness', '%', 0, 100, 5, () => v().ribs.sharpness * 100, x => { v().ribs.sharpness = x / 100; drawEditors(); }, 'From soft waves to crisp edges'),
        number('Rib twist', '°', -360, 360, 5, () => v().ribs.twist, x => { v().ribs.twist = x; drawEditors(); }, 'Turn of the ribs from foot to rim, separate from the outline. Zero gives straight flutes.')),
      only(() => isShaped(v()),
        h('h3', {}, 'Where it twists'),
        number('Starts at', '%', 0, 95, 5, () => v().twist.from * 100, x => { v().twist.from = x / 100; v().twist.to = Math.max(v().twist.to, x / 100 + 0.05); drawEditors(); }, 'Height where the twist begins'),
        number('Ends at', '%', 5, 100, 5, () => v().twist.to * 100, x => { v().twist.to = x / 100; v().twist.from = Math.min(v().twist.from, x / 100 - 0.05); drawEditors(); }, 'Height where the twist stops'),
        check('Start and stop gently', () => v().twist.smooth, x => { v().twist.smooth = x; drawEditors(); })),
      check('Handle', () => v().handle.on, x => { v().handle.on = x; drawEditors(); }),
      only(() => v().handle.on,
        handleRow,
        h('p', { className: 'hint' }, 'Drag the blue points in the side view to move the ends or pull the handle out.'),
        check('Cast in its own mold', () => v().handle.separate, x => { v().handle.separate = x; }, 'A solid handle you join to the body with slip. Cast on the body, it drains hollow.'),
        number('Position', '%', 20, 80, 1, () => v().handle.mid * 100, x => { v().handle.mid = x / 100; drawEditors(); }),
        number('Span', 'mm', 20, 150, 1, () => v().handle.span, x => { v().handle.span = x; drawEditors(); }),
        number('Reach', 'mm', 12, 60, 1, () => v().handle.reach, x => { v().handle.reach = x; drawEditors(); }),
        number('Fullest at', '%', -100, 100, 5, () => v().handle.high * 100, x => { v().handle.high = x / 100; drawEditors(); }, 'Where it stands out most: high like an ear, in the middle, or low'),
        number('Squareness', '%', 0, 100, 5, () => v().handle.square * 100, x => { v().handle.square = x / 100; drawEditors(); }, 'From a round loop to square corners'),
        number('Width', 'mm', 5, 40, 0.5, () => v().handle.width, x => { v().handle.width = x; }, 'Across, as seen from the front'),
        number('Thickness', 'mm', 4, 20, 0.5, () => v().handle.thickness, x => { v().handle.thickness = x; drawEditors(); }),
        number('Flat sides', '%', 0, 100, 5, () => v().handle.edges * 100, x => { v().handle.edges = x / 100; }, 'Cross-section, from oval to a flat strap with rounded edges'),
        number('Lower end', '%', 50, 150, 5, () => v().handle.lower * 100, x => { v().handle.lower = x / 100; drawEditors(); }, 'Size of the lower end compared to the upper one'),
        number('Wide ends', '%', 0, 100, 5, () => v().handle.flare * 100, x => { v().handle.flare = x / 100; drawEditors(); }, 'Thickens the handle where it joins the body, for a stronger joint'))),
    only(() => !isVessel(),
      openButton, file, modelName,
      only(() => !!model,
        number('Scale', '%', 5, 400, 1, () => (model?.scale ?? 1) * 100, x => { if (model) model.scale = x / 100; }),
        rotate(0), rotate(1), rotate(2),
        h('p', { className: 'hint' }, 'The side facing up becomes the pouring hole. Turn figures upside down so they fill through the base.'),
        check('Fill the hollow inside', () => s().fillInterior, x => { s().fillInterior = x; }, 'Slip only needs the outer shape. The wall forms on the plaster.'),
        number('Rim trim', 'mm', 0, 40, 0.5, () => s().rimTrim, x => { s().rimTrim = x; }, 'Cuts the top level, for models with an uneven rim'))),
    number('Shrinkage', '%', 0, 25, 0.5, () => s().shrinkage, x => { s().shrinkage = x; }, 'Total shrinkage of your slip from wet to fired. The mold is enlarged to compensate.')),

  section('Inside',
    choice('Inside', [['drain', 'Drain cast'], ['core', 'Plaster core']], () => (s().core ? 'core' : 'drain'), x => { s().core = x === 'core'; }),
    only(() => !s().core, h('p', { className: 'hint' }, 'You pour the slip out once a wall has formed. The inside follows the outside.')),
    only(() => s().core, h('p', { className: 'hint' }, 'A round core shapes the inside and the walls fill solid. Lift it out as soon as the clay holds its shape, before shrinkage grips it.')),
    number('Clay wall', 'mm', 2, 15, 0.5, () => s().clayWall, x => { s().clayWall = x; }, 'Wall thickness. With a core this is the thinnest spot. See the Clay section view.'),
    only(() => s().core,
      number('Floor', 'mm', 2, 25, 0.5, () => s().coreFloor, x => { s().coreFloor = x; }, 'Clay under the core'),
      number('Corner', 'mm', 0, 40, 1, () => s().coreCorner, x => { s().coreCorner = x; }, 'Rounding between the floor inside and the wall'),
      number('Taper', '°', 1, 15, 0.5, () => s().coreDraft, x => { s().coreDraft = x; }, 'Slant of the inside wall. More makes the core easier to lift out.'))),

  section('Stamp under the foot',
    check('Add a stamp', () => stamp().on, x => { stamp().on = x; }),
    only(() => stamp().on,
      choice('Stamp type', [['text', 'Text'], ['logo', 'Logo']], () => stamp().kind, x => { stamp().kind = x; }),
      only(() => stamp().kind === 'text', words, font, check('Bold', () => stamp().bold, x => { stamp().bold = x; })),
      only(() => stamp().kind === 'logo', logoButton, logoFile, logoName, check('Swap dark and light', () => stamp().invert, x => { stamp().invert = x; })),
      number('Text width', 'mm', 5, 150, 1, () => stamp().width, x => { stamp().width = x; }, 'Width after firing', () => stamp().kind === 'text', reach),
      number('Logo size', 'mm', 5, 150, 1, () => stamp().logoSize, x => { stamp().logoSize = x; }, 'Longest side after firing', () => stamp().kind === 'logo', reach),
      fitHint, fillButton,
      choice('Stamp style', [['in', 'Pressed in'], ['out', 'Raised']], () => (stamp().raised ? 'out' : 'in'), x => { stamp().raised = x === 'out'; }),
      number('Depth', 'mm', 0.4, 3, 0.1, () => stamp().depth, x => { stamp().depth = x; }, 'Around 1 mm stays readable under glaze'),
      number('Turn', '°', -180, 180, 5, () => stamp().turn, x => { stamp().turn = x; }),
      belowButton,
      only(() => s().sides > 1, h('p', { className: 'hint' }, 'A stamp needs a separate bottom piece, so the mold has one.')))),

  section('Plaster mold',
    suggestButton,
    choice('Pieces', [[1, 'Drop-out'], [2, '2 sides'], [3, '3'], [4, '4']] as [Settings['sides'], string][], () => s().sides, x => { s().sides = x; }),
    only(() => s().sides > 1,
      check('Fill what locks beside the seams', () => v().ease, x => { v().ease = x; }, 'Fills in corners and grooves only where they would lock in the plaster', () => isVessel() && isShaped(v())),
      check('Separate bottom piece', () => s().bottom, x => { s().bottom = x; }, 'Needed for a recessed foot', () => !stamp().on),
      number('Split angle', '°', 0, 180, 1, () => s().splitAngle, x => { s().splitAngle = x; }),
      number('Shift X', 'mm', -60, 60, 0.5, () => s().offsetX, x => { s().offsetX = x; }, 'Moves the split off centre', () => !isVessel()),
      number('Shift Y', 'mm', -60, 60, 0.5, () => s().offsetY, x => { s().offsetY = x; }, 'Moves the split off centre', () => !isVessel())),
    number('Plaster wall', 'mm', 12, 50, 1, () => s().plaster, x => { s().plaster = x; }, 'Thinnest plaster around the cast. 20 to 30 mm absorbs well.'),
    only(() => !s().core, choice('Pouring hole', [['rim', 'Hole follows rim'], ['round', 'Round hole']], () => s().spout, x => { s().spout = x; })),
    number('Hole width', 'mm', 10, 120, 1, () => s().spoutDiameter, x => { s().spoutDiameter = x; }, '', () => s().spout === 'round' && !s().core),
    number('Hole height', 'mm', 5, 50, 1, () => s().spoutHeight, x => { s().spoutHeight = x; }, 'Extra height that tops up the slip level. Trimmed off the cast.')),

  section('Printed trays',
    bed,
    choice('Tray type', [['open', 'Comes apart'], ['one', 'One piece']], () => (s().takeApart ? 'open' : 'one'), x => { s().takeApart = x === 'open'; }),
    h('p', { className: 'hint' }, 'A tray that comes apart has a face plate, two wall halves and two clips. Slide the clips up, pull the walls off and lift the plaster out, then use it again.'),
    h('details', {}, h('summary', {}, 'Fine tuning'),
      number('Tray wall', 'mm', 1.2, 6, 0.4, () => s().wall, x => { s().wall = x; }, 'Thicker walls bulge less under wet plaster. On a one-piece tray, thinner walls flex more, which helps the plaster out.'),
      number('Clip gap', 'mm', 0, 0.5, 0.05, () => s().clipGap, x => { s().clipGap = x; }, 'Raise it if the clips stop too high, lower it if they slide down without gripping', () => s().takeApart),
      number('Tray base', 'mm', 1.2, 8, 0.4, () => s().base, x => { s().base = x; }),
      number('Draft', '°', 0, 8, 0.5, () => s().draft, x => { s().draft = x; }, 'Slant of the tray walls so the plaster block slides out', () => !s().takeApart || s().core),
      number('Hole flare', '°', 2, 30, 1, () => s().spoutFlare, x => { s().spoutFlare = x; }),
      number('Key radius', 'mm', 3, 10, 0.5, () => s().keyRadius, x => { s().keyRadius = x; }, '', () => s().sides > 1),
      number('Key gap', 'mm', 0, 0.6, 0.05, () => s().keyClearance, x => { s().keyClearance = x; }, 'Clearance around the alignment keys', () => s().sides > 1))),
);

// --------------------------------------------------------------------- views

const views: [View, string][] = [['object', 'Cast'], ['section', 'Clay section'], ['mold', 'Plaster mold'], ['open', 'Open a tray'], ['trays', 'Prints']];
let current: View = 'mold';
function show(next: View) {
  current = next;
  viewer.setView(next);
  $('explode').hidden = next !== 'mold' && next !== 'open';
  $('explode').querySelector('span')!.textContent = next === 'open' ? 'Open tray' : 'Open mold';
  views.forEach(([k], i) => $('views').children[i].setAttribute('aria-pressed', `${k === next}`));
}
$('views').className = 'seg';
$('views').append(...views.map(([k, text]) => {
  const b = h('button', { type: 'button', textContent: text });
  b.onclick = () => show(k);
  return b;
}));
refreshers.push(() => {
  ($('views').children[views.findIndex(([k]) => k === 'open')] as HTMLElement).hidden = !s().takeApart;
  if (!s().takeApart && current === 'open') show('trays');
});
const explode = $('explode').querySelector('input')!;
explode.oninput = () => viewer.setExplode(+explode.value);

const stage = $('stage');
stage.ondragover = e => e.preventDefault();
stage.ondrop = e => {
  e.preventDefault();
  const f = e.dataTransfer?.files[0];
  if (f) void load(f);
};

// ------------------------------------------------------------------ building

function source(): Source | undefined {
  if (isVessel()) return { kind: 'vessel', vessel: v() };
  return model && { kind: 'mesh', mesh: model };
}

const busy = (text: string) => { $('busy').textContent = text; };
const notes = (...lines: { bad?: boolean; text: string }[]) =>
  $('notes').replaceChildren(...lines.map(l => h('p', { className: l.bad ? 'bad' : 'good', textContent: l.text })));

function fail(e: unknown) {
  busy('');
  stage.classList.add('stale');
  $('results').replaceChildren();
  notes({ bad: true, text: e instanceof Error ? e.message : String(e) });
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

let timer = 0;
function changed() {
  try { localStorage.setItem(STORE, JSON.stringify(state)); } catch { /* storage full or blocked: carry on without remembering */ }
  clearTimeout(timer);
  timer = window.setTimeout(rebuild, 200);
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
  if (!src) { busy(''); notes({ text: 'Open a model to start.' }); $('results').replaceChildren(); stage.classList.add('stale'); return; }
  busy('Building');
  // Downloads must never hand out a tray that no longer matches the settings.
  $('results').querySelectorAll('button').forEach(b => { b.disabled = true; });
  try {
    const all = await settings();
    if (mine !== round) return;
    const r = await build(src, all);
    if (!r) return; // replaced by a newer edit
    const unit = all.stamp && stamp().kind === 'logo' ? longSide(all.stamp.outline) : 1;
    fits = r.stampFit && Math.floor(r.stampFit * unit);
    reduced = r.stampWidth && r.stampWidth * unit;
    limits.forEach(f => f());
    busy('');
    stage.classList.remove('stale');
    viewer.show(r, s());
    viewer.setExplode(+explode.value);
    if (isVessel() && v().flatInside && r.footRing) { v().footRing = r.footRing; editor.set(v()); }
    report(r);
  } catch (e) { fail(e); }
}

const mm = (d: number[]) => d.map(x => x.toFixed(0)).join(' × ');
const slug = () => state.name.replace(/[^\w-]+/g, '-') || 'mold';

function report(r: BuildResult) {
  const lines: { bad?: boolean; text: string }[] = [];
  if (r.undercutPercent < 0.3) lines.push({ text: 'No undercuts. The cast releases from every piece.' });
  else lines.push({ bad: true, text: `${r.undercutPercent.toFixed(1)}% of the surface is undercut and will lock in the plaster. It is red in the Cast view. Change the split or the shape.` });
  const stuck = r.parts.filter(p => p.trapped > TRAP_LIMIT).map(p => p.name);
  if (stuck.length) lines.push({ bad: true, text: `These trays will not release their plaster: ${stuck.join(', ')}.` });
  if (r.easedMm > 0.4) lines.push({ text: `The surface beside the seams is filled by up to ${r.easedMm.toFixed(1)} mm so the cast releases, shown in yellow in the Cast view.${s().sides < 4 ? ' More sides keep more of the shape.' : ''}` });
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
  const big = r.parts.flatMap(p => [...(p.fits ? [] : [p.name]), ...p.extras.filter(x => !x.fits).map(x => `${p.name} ${x.name.toLowerCase()}`)]);
  if (big.length) lines.push({ bad: true, text: `Too big for the print bed: ${big.join(', ')}. Try more sides, a thinner plaster wall or a smaller object.` });
  if (!isVessel() && s().fillInterior) lines.push({ text: r.filledMl ? `Filled a ${r.filledMl.toFixed(0)} ml hollow inside.` : 'No hollow inside found. If the model is hollow, raise the rim trim until the rim is level.' });
  notes(...lines, ...r.warnings.map(text => ({ bad: true, text })));

  const file = (text: string) => text.toLowerCase().replace(/ /g, '-');
  /** Every file to print for one piece. */
  const prints = (p: PartResult): Record<string, Uint8Array> => Object.fromEntries([
    [p.assembly ? 'plate' : 'tray', p.form] as const, ...p.extras.map(x => [x.name, x.form] as const),
  ].map(([what, form]) => [`${slug()}-${file(p.name)}-${file(what)}.3mf`, to3mf(`${state.name} ${p.name} ${what}`, form)]));
  const contents = (p: PartResult) => (!p.assembly ? 'One-piece tray'
    : p.sharesWith ? `Plate, walls from ${p.sharesWith}` : 'Plate, 2 walls, 2 clips');
  const rows = r.parts.map(p => {
    const b = h('button', { type: 'button', textContent: p.extras.length ? 'Save files' : 'Save 3MF' });
    b.setAttribute('aria-label', `Save the prints for ${p.name}`);
    b.onclick = () => {
      const files = prints(p), names = Object.keys(files);
      if (names.length > 1) save(`${slug()}-${file(p.name)}.zip`, zip(files)); else save(names[0], files[names[0]]);
    };
    // 5% spare, because some always stays in the bucket.
    return h('tr', {}, h('th', { scope: 'row' }, p.name), h('td', {}, contents(p)), h('td', { className: p.fits ? '' : 'bad' }, `${mm(p.size)} mm`),
      h('td', {}, `${(p.plasterMl * PLASTER_G * 1.05).toFixed(0)} g`), h('td', {}, `${(p.plasterMl * WATER_G * 1.05).toFixed(0)} g`), h('td', {}, b));
  });
  const all = h('button', { type: 'button', className: 'primary', textContent: 'Save all trays' });
  all.onclick = () => save(`${slug()}-trays.zip`, zip(Object.assign({}, ...r.parts.map(prints))));
  $('results').replaceChildren(
    h('table', {}, h('thead', {}, h('tr', {}, ...['Piece', 'Prints', s().takeApart ? 'Plate size' : 'Tray size', 'Plaster', 'Water', ''].map(t => h('th', { textContent: t })))), h('tbody', {}, ...rows)),
    h('div', { className: 'totals' },
      h('p', {}, `Fired size ${mm(r.firedSize)} mm`), h('p', {}, `Size in the mold ${mm(r.moldSize)} mm`),
      h('p', {}, `Slip to fill it ${r.slipMl.toFixed(0)} ml`), all));
}

drawEditors();
refresh();
show('mold');
void rebuild();
