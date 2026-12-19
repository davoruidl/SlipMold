# SlipMold

Design a vessel or import a model, and get printable trays for pouring its plaster slip casting mold.
Everything runs locally in the browser. Trays are sized for the Prusa CORE One (250 × 220 × 270 mm).

```powershell
npm install
npm start
```

Every push to `main` publishes the app to GitHub Pages (`.github/workflows/pages.yml`). Set **Settings → Pages → Source** to **GitHub Actions** once.

The app has four steps: **Shape** the piece, split the plaster **Mold**, set up the printed **Trays**, then **Make** it with the print files, plaster amounts and sizes. Undo with Ctrl+Z.

## From tray to cast

1. **Shape.** Design a vessel or open an STL, 3MF, OBJ or STEP file. Only the outside matters, because the clay wall forms on the plaster.
   A vessel has two profiles: the side view and the outline from above. Outlines can be cornered, and both they and the ribs can twist. What would lock beside a seam is filled just enough to release (yellow in the Shape step). Four sides keep the most of the shape.
   A recess under the foot also shapes the floor inside, because the clay follows the plaster. "Keep the floor inside flat" makes the foot ring narrow enough to fill with solid clay. The Clay tab shows the piece cut open, so you can check it.
2. **Shrinkage.** Enter your slip's total wet-to-fired shrinkage. Fire a test bar if you do not know it.
3. **Inside.** With drain casting you pour the slip out and the inside follows the outside. With a plaster core the inside is round, the walls fill solid, and you set the floor, corner and taper. Cores suit open shapes such as mugs and bowls. Handles get their own mold by default, so they come out solid.
4. **Split.** "Find the simplest split" picks the fewest pieces that release. Red areas in the Shape step would lock in the plaster.
5. **Print.** Open the 3MF files in PrusaSlicer and print them as oriented, without supports. PETG suits this better than PLA, since setting plaster warms up. Use thin layers where the cast surface matters, and sand it: every layer line transfers.
6. **Pour.** Coat the trays with mold soap or another release agent. Mix the plaster and water listed under **Make → Plaster** (70 parts water to 100 parts plaster, 5% spare included) and fill each tray to the brim.
   Trays that come apart are closed first: set both walls around the plate so they grip the ridge on its edge, then push a clip down over each seam until it holds. The wider end of the groove goes down. Smear the seams with petroleum jelly or soft clay, because wet plaster finds every gap.
7. **Release.** When the plaster has set and cooled, push the clips up, pull the two walls off sideways and lift the block off the plate. Clean the plate, and the tray is ready for the next pour. One-piece trays have to be flexed while you pull the block straight out. Dry the pieces fully before casting.
8. **Cast.** Strap the pieces together with the pouring hole up and fill with slip. For drain casting, wait for the wall to build and pour out the rest. With a core, pour through the gaps beside its arms, keep topping up, and lift the core out as soon as the clay holds its shape: clay shrinks onto a core and cracks if it stays in. Trim the extra collar off at the rim.
9. **Join the handle.** Pour the handle mold through one end until slip rises in the other. When both parts are leather hard, trim the handle ends to the wall, score, and join with slip.

### Pattern

Pick one of nine patterns (Diamond, Honeycomb, Scales, Hobnail, Hammered, Weave, Zigzag, Waves, Rings) and set its depth and sharpness. **More options** has repeats, rows, twist and the plain bands at the foot and rim. A pattern works on any outline and together with ribs.

Patterns need at least two side pieces, so picking one turns a one-piece mold into three. Near the seams the grooves get shallower so that they can pull out of the plaster. With drain casting the inside follows a deep pattern softly.

### Handle

Pick a starting shape (Loop, Ear, Drop, Square, Strap, Slim), then drag the blue points in the Outline tab or use the sliders. You can set where it is fullest, how square it is, its cross-section, a smaller or larger lower end, and wide ends for a stronger joint.

### Stamp

Add text or a logo under the foot, pressed in or raised. The size slider sets the fired width of text or the longest side of a logo, and ends at what fits the foot. **Fill the foot** picks that size. Side pieces cannot shape it, so a split mold gets a bottom piece. Strokes thinner than about 0.7 mm may not print. With drain casting a deep stamp can show faintly in the floor inside; a core avoids that.

### Trays that come apart

Trays have a face plate, two wall halves and two clips by default, so nothing has to be forced and they can be used many times. The Trays step shows the order. Trays with the same outline and height share one set of walls: pour them one after the other, or print the set twice. The tray for a core stays in one piece, because the core is tapered. If the clips stop too high, raise **Clip gap** under Trays → Fit; if they slide down without gripping, lower it.

### Prints larger than the bed

Anything that does not fit the selected printer is split, with no setting to change:

- **Plates** are cut into a grid. Push the pins into the holes of one piece, slide the pieces together, then press the bow-tie keys into the pockets underneath. This joint stays closed for good, so a drop of glue helps. Smear the line on the face with soft clay or wax, or it shows on the cast.
- **Walls** get extra seams, each with its own rail and clip. They sit away from the cuts in the plate.
- **One-piece and core trays** get rails and clips where a cut runs through a wall, plus keys and pins.
- **Anything too tall** is stacked. The lower wall has a collar that the upper one drops into.

Pins and keys are in the file called Joiners. If they are too tight, sand them lightly; they have 0.12 mm of room on each side.

## Limits

- Parting faces are flat. Models that need a curved parting line will show undercuts.
- Side pieces meet on one vertical axis, up to four of them plus a bottom.
- Imported models must be watertight.

## Code

- `src/kernel.ts` builds the geometry with [Manifold](https://github.com/elalish/manifold): cavity, undercut check, plaster pieces, trays.
- `src/surface.ts` makes cornered, ribbed and twisted bodies and fills them for release.
- `src/pattern.ts` has the surface patterns.
- `src/stamp.ts` traces text and logos into outlines.
- `src/jobs.ts` and `src/worker.ts` run it off the main thread.
- `src/main.ts`, `src/editor.ts`, `src/section-editor.ts`, `src/viewer.ts` are the interface. `src/files.ts` reads and writes model files.
- `npm test` checks that every tray is one solid, that the plaster lifts out of it, and that the assembled mold opens without collisions.
