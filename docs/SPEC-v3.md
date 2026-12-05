# Stavelet — V3 Specification: UI/UX Overhaul, Floating Inserter Dock, Musical Grid Snapping, Ergonomic Hand & Difficulty Analyzer, Stretch-Delete Fix, and Upgraded Guitar Tab → Piano

This specification upgrades `docs/SPEC.md` and `docs/SPEC-v2.md` on `KaisAbiyyi/kaisabiyyi-s-stavelet`. Preserve all existing features, Soft Light Neobrutalism palette/geometry (`src/app.css`), and strict TypeScript compliance (`npm run check` and `npm run build` must pass with zero errors).

---

## 1. Summary of V3 Upgrades

1. **Bug Fix — Deleting a Stretched Note Restores Lyric Spacing (`src/lib/types.ts`, `src/lib/layout.ts`, `src/lib/canvas/controller.ts`, `src/lib/store.svelte.ts`):**
   - Store `stretchAnchor?: number` on `NoteSpan` so each stretched note remembers the exact character index it stretched.
   - When a note is deleted (via `Delete`/`Backspace` or the UI delete button), if it owned a stretch in `line.stretches` that no other note shares, remove that stretch entry and shift downstream notes left by `-removedStretchPx` so the lyric immediately snaps back to its normal spacing.
   - Also fix shrinking via `Ctrl+Resize` so it always targets `note.stretchAnchor` (or an existing stretched character under the note) rather than getting stuck on downstream characters.
2. **Musical Rhythmic Stepping & Barlines (`src/lib/music.ts`, `src/lib/layout.ts`, `src/lib/canvas/renderer.ts`, `src/lib/canvas/controller.ts`):**
   - Quantize horizontal note placement (`note.x`) and resizing (`note.width`) to musical subdivisions relative to `PX_PER_BEAT = 80` (Quarter = `80px`, Eighth = `40px`, Sixteenth = `20px` default, Triplet = `80 / 3 px`, or `Free = 1px`; holding `Alt` while dragging/resizing temporarily bypasses snapping).
   - Draw subtle vertical measure barlines (4/4 time, every `320px` = Bar 1, Bar 2...) and beat lines (`80px`) on the Canvas grid so rhythm is visually clear.
3. **Automatic Hand Assignment (`RH`/`LH`), Distinct Hand Colors, & Biomechanical Difficulty / Impossibility Detector (`src/lib/ergonomics.ts`, `src/app.css`, `src/lib/canvas/renderer.ts`):**
   - Automatically assign `RH` vs `LH` for single notes and simultaneous chords based on human hand span (`<= 12` semitones comfortable, `13–15` hard stretch, `> 15` semitones or `> 5` notes/hand or `> 10` total simultaneous notes = **IMPOSSIBLE**).
   - Visually separate `RH` (warm ivory `#FFFDF9` / deep espresso `#262522` with terracotta `R` badge) from `LH` (soft mist-slate `#DCE6EC` / deep slate-navy `#2C3E4C` with slate `L` badge).
   - Display a live **Difficulty Pill** above simultaneous chords (`EASY`, `MED`, `HARD` in amber, and **`! IMPOSSIBLE`** in bold red `#DC2626` with a red dashed alert frame and tooltip explanation).
4. **Upgraded Guitar Tab → Piano (`src/lib/guitar.ts`, `src/components/TabConverter.svelte`):**
   - Replace `S1`–`S6` labels everywhere (tuning bar, quick picker, fretboard rows) with the **actual open-string note names** in tuning order (e.g., `E4`, `B3`, `G3`, `D3`, `A2`, `E2` top-to-bottom on fretboard).
   - Add a **Quick String + Fret Picker** (click string pill + fret `0–24` stepper/grid → instant preview & 1-click insert) alongside the text parser.
   - Expand the interactive fretboard from `0..15` to **`0..24` frets** with standard inlay markers (`3, 5, 7, 9, 12, 15, 17, 19, 21, 24`).
   - Run `autoAssignHands()` automatically on notes inserted from Guitar Tab.
5. **Beginner-Friendly UI/UX Layout Overhaul + Floating Studio Inserter Dock (`src/App.svelte`, `src/components/Toolbar.svelte`, `src/components/StudioDock.svelte`, `src/components/PianoInserter.svelte`, `src/components/SheetLane.svelte`):**
   - Move all inserters/editors out of the vertical document flow into a **fixed floating right-hand Studio Dock (`StudioDock.svelte`)** with 3 clean tabs: **`🎹 Piano`**, **`🎸 Guitar Tab`**, and **`📝 Lyrics`**, plus a collapse/expand toggle so the sheet lanes always occupy prime screen real estate without clipping or excessive scrolling.
   - Reorganize the top `Toolbar.svelte` into a clean, responsive 2-zone header (never clipping `Import` on desktop viewports) with Rhythmic Snap selector (`1/4`, `1/8`, `1/16`, `Triplet`, `Free`), Play/Stop, BPM, Active Octave, Hand (`Auto`, `RH`, `LH`), Accidental (`#`/`b`), Undo, and Export/Import.
   - Add per-lane quick controls (`▶ Line` playback, selected-note inspector bar with note name, hand toggle, duration label, and `Delete` button, plus `+ Add Line` at the bottom of the sheet stack).

---

## 2. Exact File Structure (V3)

```text
src/
├── app.css                        # Updated tokens: distinct RH/LH colors, difficulty colors, floating dock layout
├── App.svelte                     # Main workspace + fixed floating StudioDock + global shortcuts
├── lib/
│   ├── types.ts                   # NoteSpan.stretchAnchor, SnapDivision, DifficultyLevel, ChordAssessment
│   ├── music.ts                   # MIDI helpers, rhythmic snap quantization (snapX, snapWidth, formatBeatDuration)
│   ├── layout.ts                  # VerticalLayout, fixed stretch-anchor lookup, stretch cleanup math
│   ├── ergonomics.ts              # NEW: autoAssignHands() & analyzeLinePlayability() (Easy/Med/Hard/Impossible)
│   ├── guitar.ts                  # Updated: 0..24 frets, note-name string labels, auto-hand integration
│   ├── audio.ts                   # Single-line or full-song playback support
│   ├── store.svelte.ts            # Snap division state, dock tab state, deleteNote with stretch cleanup, playLine
│   └── canvas/
│       ├── renderer.ts            # Measure/beat gridlines, distinct RH/LH badges, difficulty/!Impossible callouts
│       └── controller.ts          # Rhythmic snap (Alt bypass), stretchAnchor tracking, selection state sync
└── components/
    ├── Toolbar.svelte             # Clean non-clipping header: Title, BPM, Play, Snap Step, Hand, #/b, Undo/Export/Import
    ├── StudioDock.svelte          # NEW: Floating fixed right-side card (Piano | Guitar Tab | Lyrics tabs + minimize)
    ├── PianoInserter.svelte       # NEW: Interactive 3-octave visual piano keyboard (C3..B5) + chord builder + live highlight
    ├── TabConverter.svelte        # Updated: Quick String+Fret Picker, 0..24 Fretboard with note labels, Paste ASCII Tab
    ├── LyricInput.svelte          # Hosted inside StudioDock Lyrics tab
    └── SheetLane.svelte           # Updated: Line Play button, Reset Stretch button, Selected Note mini-bar
```

---

## 3. Data Model Updates (`src/lib/types.ts`)

Add/update these types in `src/lib/types.ts`:

```ts
export type SnapDivision = '1/1' | '1/2' | '1/4' | '1/3' | 'free';
export type HandAssignMode = 'auto' | 'RH' | 'LH';
export type DifficultyLevel = 'easy' | 'medium' | 'hard' | 'impossible';

export interface NoteSpan {
  id: string;
  midi: number;               // 21 (A0) .. 108 (C8)
  x: number;                  // Horizontal start in px (>= CONTENT_X)
  width: number;              // Horizontal duration in px (>= 20px)
  accidental: AccidentalPref;
  hand: Hand;
  /**
   * Character index in SheetLine.text whose stretch gap was created/owned by this note
   * via Ctrl+Resize. Used to shrink or remove the stretch cleanly when resizing back or deleting.
   */
  stretchAnchor?: number;
}

export interface ChordAssessment {
  id: string;
  /** Horizontal span of this simultaneous note cluster. */
  x: number;
  rightX: number;
  noteIds: string[];
  level: DifficultyLevel;
  lhCount: number;
  rhCount: number;
  lhSpanSemitones: number;
  rhSpanSemitones: number;
  /** Short badge label: 'EASY' | 'MED' | 'HARD' | '! IMPOSSIBLE' */
  badge: string;
  /** Human-readable explanation shown on hover/inspect. */
  reason: string;
}
```

---

## 4. Bug Fix: Stretch-Delete & Shrink Anchor (`src/lib/layout.ts`, `src/lib/canvas/controller.ts`, `src/lib/store.svelte.ts`)

### 4.1 Reliable Anchor Selection on `Ctrl+Resize`
In `src/lib/layout.ts`, add `resolveStretchAnchor(line: SheetLine, note: NoteSpan, charLayout: readonly CharLayout[]): number`:
1. If `note.stretchAnchor !== undefined && note.stretchAnchor >= 0 && note.stretchAnchor < line.text.length`:
   return `note.stretchAnchor`.
2. Check if any character `i` whose left edge `charLayout[i].x` lies inside `[note.x - 2, note.x + note.width + 2]` already has `(line.stretches[i] ?? 0) > 0`. If found, return the last such `i`.
3. Otherwise fallback to `findAnchorCharIndex(charLayout, note.x + note.width)`.
4. In `SheetController.snapshotStretch(...)`, call `resolveStretchAnchor(...)`, set `note.stretchAnchor = anchorIndex`, and record `initialStretch = line.stretches[anchorIndex] ?? 0`.

### 4.2 Automatic Stretch Cleanup on Note Deletion
In `src/lib/layout.ts`, implement `removeNoteWithStretchCleanup(line: SheetLine, noteId: string, measure: TextMeasurer): boolean`:
1. Find `index = line.notes.findIndex((n) => n.id === noteId)`. If `< 0`, return `false`.
2. Let `target = line.notes[index]`. Compute `charLayout = buildCharLayout(line, measure)` before removing.
3. Remove `target` from `line.notes` (`line.notes.splice(index, 1)`).
4. Determine which `anchorIdx` (if any) should be cleaned up:
   - Candidate `anchorIdx`: `target.stretchAnchor` if valid, OR the last character `i` in `charLayout` with `(line.stretches[i] ?? 0) > 0` where `charLayout[i].x >= target.x - 2 && charLayout[i].x <= target.x + target.width + 2`.
   - Check if any remaining note in `line.notes` still has `n.stretchAnchor === anchorIdx`.
   - If `anchorIdx !== undefined && anchorIdx >= 0 && !stillClaimed`:
     - `const removedPx = line.stretches[anchorIdx] ?? 0;`
     - `delete line.stretches[anchorIdx];`
     - If `removedPx > 0`:
       - `const cutoffX = charLayout[anchorIdx].x + charLayout[anchorIdx].width;`
       - For every remaining note `n` in `line.notes` where `n.x >= cutoffX - 2`:
         `n.x = Math.max(CONTENT_X, n.x - removedPx);`
5. Return `true`.

Also expose `store.deleteNote(lineId: string, noteId: string)` and `store.resetLineStretches(lineId: string)` in `src/lib/store.svelte.ts`, wrapped in `beginEdit()` / `endEdit(true)` so `Ctrl+Z` restores both the note and its lyric stretch!

---

## 5. Musical Rhythmic Stepping & Barlines (`src/lib/music.ts`, `src/lib/canvas/renderer.ts`, `src/lib/canvas/controller.ts`)

### 5.1 Subdivision Quantization (`src/lib/music.ts`)
Using `PX_PER_BEAT = 80` (1 beat = quarter note = `80px`, 4/4 bar = `4 * 80 = 320px`):
- `snapStepPx(division: SnapDivision): number`:
  - `'1/1'` → `80` (1 beat / quarter note)
  - `'1/2'` → `40` (1/2 beat / eighth note)
  - `'1/4'` → `20` (1/4 beat / sixteenth note — **default**)
  - `'1/3'` → `80 / 3` (`26.6667px` — triplet eighth)
  - `'free'` → `1`
- `snapX(rawX: number, division: SnapDivision, bypass = false): number`:
  - If `bypass || division === 'free'`, return `Math.max(CONTENT_X, Math.round(rawX))`.
  - `const step = snapStepPx(division);`
  - `const rel = Math.max(0, rawX - CONTENT_X);`
  - Return `CONTENT_X + Math.round(rel / step) * step`.
- `snapWidth(rawWidth: number, division: SnapDivision, bypass = false): number`:
  - `const minW = 20;` (1/16th note minimum width)
  - If `bypass || division === 'free'`, return `Math.max(minW, Math.round(rawWidth))`.
  - `const step = snapStepPx(division);`
  - Return `Math.max(minW, Math.round(rawWidth / step) * step)`.
- `formatBeatDuration(widthPx: number): string`:
  - `const beats = widthPx / 80;`
  - Returns clean musical fraction/beat label (e.g., `0.25 beat (1/16)`, `0.5 beat (1/8)`, `1 beat (1/4)`, `2 beats (1/2)`, `4 beats (Whole)`, or `${beats.toFixed(2)} beats`).

### 5.2 Canvas Beat & Measure Gridlines (`src/lib/canvas/renderer.ts`)
Draw vertical rhythmic lines inside the 7-row grid (`x >= CONTENT_X`, `y = 0..vLayout.gridHeight`) BEFORE drawing notes:
- Every subdivision step (`stepPx >= 20`): faint `1px` line (`rgba(31, 30, 28, 0.05)`).
- Every 1 beat (`80px`): subtle `1px` line (`rgba(31, 30, 28, 0.12)`).
- Every 4 beats / 1 measure (`320px`): stronger `1.5px` line (`rgba(31, 30, 28, 0.24)`) with a tiny monospace measure number (`M1`, `M2`, `M3`...) at `y = 8` in `--ink-muted`.
- Note creation width defaults to `40` (`1/2 beat` / eighth note) or `snapStepPx(activeSnap)` if larger.
- Holding `Alt` during move or resize temporarily passes `bypass = true` for free fine-tuning.

---

## 6. Automatic Hand Assignment & Ergonomic Difficulty Engine (`src/lib/ergonomics.ts`)

Create `src/lib/ergonomics.ts` (pure TypeScript, zero DOM):

### 6.1 Simultaneous Cluster Grouping
Two notes `a` and `b` belong to the same simultaneous onset/overlap cluster if their horizontal intervals overlap (`a.x < b.x + b.width - 4 && b.x < a.x + a.width - 4`). Group overlapping notes into connected clusters sorted by `x`.

### 6.2 `autoAssignHands(notes: readonly NoteSpan[]): Hand[]`
Given a simultaneous cluster sorted by `midi` ascending (`n = notes.length`):
- If `n === 0`, return `[]`.
- If `n === 1`: return `[notes[0].midi < 60 ? 'LH' : 'RH']`.
- For `n >= 2`: test every split index `s` from `0` to `n` where `notes[0..s-1]` are assigned `'LH'` and `notes[s..n-1]` are assigned `'RH'`:
  - `lhNotes = notes.slice(0, s)`, `rhNotes = notes.slice(s)`.
  - `lhSpan = lhNotes.length > 1 ? lhNotes[lhNotes.length - 1].midi - lhNotes[0].midi : 0`.
  - `rhSpan = rhNotes.length > 1 ? rhNotes[rhNotes.length - 1].midi - rhNotes[0].midi : 0`.
  - Compute penalty cost:
    - If `lhNotes.length > 5` or `rhNotes.length > 5`: `+10000` (impossible finger count).
    - If `lhSpan > 15` or `rhSpan > 15`: `+5000 + (Math.max(lhSpan, rhSpan) - 15) * 400` (impossible hand stretch `> minor 10th`).
    - If `lhSpan > 12`: `+(lhSpan - 12) * 80` (wide octave+ reach).
    - If `rhSpan > 12`: `+(rhSpan - 12) * 80`.
    - Register penalty: for each note in `lhNotes` with `midi >= 64` (`E4+`), `+(midi - 63) * 18`; for each note in `rhNotes` with `midi < 55` (`< G3`), `+(55 - midi) * 18`.
  - Choose split `s` with lowest cost and return the resulting `'LH' | 'RH'` array.
- Expose `applyAutoHands(notes: NoteSpan[]): void` which groups a note list into simultaneous clusters and updates `note.hand` in place.

### 6.3 `analyzeLinePlayability(notes: readonly NoteSpan[]): ChordAssessment[]`
Evaluate every cluster of `>= 1` note (emit badges for clusters with `>= 2` notes, or single notes outside `21..108`):
- Compute `lhNotes`, `rhNotes`, `lhCount`, `rhCount`, `lhSpanSemitones`, `rhSpanSemitones`, `total = cluster.length`.
- Classification rules:
  1. **`'impossible'` (`badge: '! IMPOSSIBLE'`)** if ANY of:
     - `total > 10` (`"Lebih dari 10 nada bersamaan — melebihi 10 jari manusia"`),
     - `lhCount > 5 || rhCount > 5` (`"Satu tangan butuh lebih dari 5 jari sekaligus"`),
     - `lhSpanSemitones > 15 || rhSpanSemitones > 15` (`"Jangkauan satu tangan > 15 semitone (lebih dari 10th) — mustahil ditekan bersamaan"`).
  2. **`'hard'` (`badge: 'HARD'`)** if ANY of:
     - `total >= 7`,
     - `lhCount >= 4 || rhCount >= 4`,
     - `lhSpanSemitones >= 13 || rhSpanSemitones >= 13` (`9th–10th wide stretch`).
  3. **`'medium'` (`badge: 'MED'`)** if ANY of:
     - `total >= 4`,
     - `lhSpanSemitones >= 9 || rhSpanSemitones >= 9` (`6th–Octave reach`).
  4. **`'easy'` (`badge: 'EASY'`)** otherwise (for 2–3 note easy intervals).

### 6.4 Distinct Visual Styling for `RH` vs `LH` + Difficulty Callouts
Update `src/app.css` and `src/lib/canvas/renderer.ts`:
- **Distinct Hand Colors (`src/app.css`):**
  - `--note-white-rh: #FFFDF9` (Warm Ivory, border `#1F1E1C`)
  - `--note-black-rh: #262522` (Deep Espresso Charcoal)
  - `--rh-badge: #D97757` (Terracotta tag `R` on right-hand notes)
  - `--note-white-lh: #DCE8F2` (Soft Ice-Slate Blue, clearly distinct from ivory!)
  - `--note-black-lh: #243B53` (Deep Slate Navy, clearly distinct from espresso charcoal!)
  - `--lh-badge: #336699` (Cobalt-Slate tag `L` on left-hand notes)
- On each Canvas note block (when `rect.w >= 34`), render a tiny rounded `R` or `L` pill on the right side of the block (`--rh-badge` for RH, `--lh-badge` for LH) alongside the pitch label (`D#4`, `A4`), so both fill color and hand tag make RH vs LH unmistakable.
- **Difficulty & `! IMPOSSIBLE` Callout on Canvas:**
  - Add a `22px` top status strip (`HEADER_BAND_H = 22`) above row `C` inside the Canvas (or render badges cleanly along the top edge of `gridHeight`) so difficulty badges never cover notes!
  - Draw a pill at `cluster.x`:
    - `EASY`: `#E6F4EA` fill, `#1E6F3D` text/border (`EASY`)
    - `MED`: `#E8F0FE` fill, `#1E40AF` text/border (`MED`)
    - `HARD`: `#FEF3C7` fill, `#B45309` text/border (`HARD`)
    - `IMPOSSIBLE`: **`#DC2626` solid red fill, `#FFFFFF` bold text (`! IMPOSSIBLE`)** + draw a `2px` dashed `#DC2626` warning box around all notes in that impossible cluster!

---

## 7. Upgraded Guitar Tab → Piano (`src/lib/guitar.ts` & `src/components/TabConverter.svelte`)

### 7.1 Direct Note-Name Labels (No `S1`–`S6` Jargon)
- In `src/lib/guitar.ts`, add helper `tuningNoteLabels(tuning, accidental)`:
  - Given `tuning = [40, 45, 50, 55, 59, 64]`, returns `['E2', 'A2', 'D3', 'G3', 'B3', 'E4']` (Low-to-High) and reversed `['E4', 'B3', 'G3', 'D3', 'A2', 'E2']` (High-to-Low, matching visual guitar tab order from top string to bottom string).
- In `TabConverter.svelte`:
  - **Tuning Bar:** Show the 6 string tuners directly as `E2`, `A2`, `D3`, `G3`, `B3`, `E4` with `−` / `+` buttons (remove `S6:` .. `S1:` prefixes).
  - **Fretboard Left Column:** Show `E4`, `B3`, `G3`, `D3`, `A2`, `E2` directly in tuning order from top string (thinnest) to bottom string (thickest) instead of `S1`–`S6`.

### 7.2 Quick String + Fret Picker (Zero-Typing Insert)
In `TabConverter.svelte` Quick Mode, add an interactive **Quick Picker Row** right above the text box:
- **String Selector Pills:** 6 neobrutalist buttons labeled with the current tuning's note names (`E4`, `B3`, `G3`, `D3`, `A2`, `E2` — default selected: Low `E2` / index 0).
- **Fret Selector (`0` to `24`):** Compact `-` / `+` stepper + numeric input (`min=0 max=24`) + quick-jump buttons for common frets (`0, 3, 5, 7, 8, 12`).
- **Live Result Card:** Immediately displays the resulting piano note (e.g., `E2 + Fret 8` → **`C3`** · `LH`), plays `playNote(midi)` on change, and has a primary **`+ Insert`** button.
- Keep the freeform text input (`E8, A5 D7 G7...`) right below it for fast chord/riff typing.

### 7.3 Full 0–24 Fretboard & Auto-Hand Assignment
- Expand `FRETS` in `TabConverter.svelte` from `0..15` to **`0..24`** (`Array.from({ length: 25 }, (_, i) => i)`).
- Render inlay dots below fret columns `3, 5, 7, 9, 15, 17, 19, 21` (single dot) and `12, 24` (double dot `••`).
- Whenever notes are inserted from Quick Mode or Paste ASCII Tab and `handMode === 'auto'`, run `applyAutoHands(notes)` so chords automatically split cleanly between `LH` and `RH`.

---

## 8. Beginner-Friendly Layout Overhaul & Floating Studio Dock

### 8.1 Floating Fixed Studio Dock (`src/components/StudioDock.svelte`)
Replace the stacked inline `<LyricInput />` and `<TabConverter />` blocks with a **fixed floating right-hand card**:
- Desktop (`>= 1024px`):
  - `position: fixed; top: 68px; right: 20px; width: 400px; max-height: calc(100vh - 88px); z-index: 25;`
  - Uses `.card` Soft Light Neobrutalism styling (`#FFFDF9`, `1.5px solid #1F1E1C`, `3px 3px 0px #1F1E1C`, `10px` radius) with internal scrolling (`overflow-y: auto`) so the main sheet stack on the left (`margin-right: 432px` when dock is open, full centered `max-width: 1120px` when minimized) is **immediately visible from the very top of the screen**!
  - Top Dock Header has 3 segmented tabs + a Minimize (`_`) button:
    1. **`🎹 Piano`** (`PianoInserter.svelte`)
    2. **`🎸 Guitar Tab`** (`TabConverter.svelte`)
    3. **`📝 Lyrics`** (`LyricInput.svelte`)
  - When minimized, collapses into a compact floating pill button at `bottom: 48px; right: 20px` (`Open Studio Dock`).
- Mobile / Tablet (`< 1024px`):
  - Docks cleanly at the bottom (`position: fixed; left: 12px; right: 12px; bottom: 12px; max-height: 52vh; z-index: 25`).

### 8.2 Interactive Visual Piano Keyboard (`src/components/PianoInserter.svelte`)
Inside the **`🎹 Piano`** tab of `StudioDock.svelte`:
- Render a tactile, clickable **2-octave visual piano (`C3` to `B4`, plus octave shift `C1–B2` / `C3–B4` / `C5–B6`)** using pure SVG or crisp neobrutalist HTML buttons:
  - 14 white keys per 2-octave span with `1.5px solid #1F1E1C` borders, subtle bottom shadow, and note labels (`C3`, `D3`...).
  - 10 raised black keys (`C#3`, `D#3`, `F#3`, `G#3`, `A#3`...) in `#262522` positioned accurately over the white-key seams.
  - Clicking a key plays `playNote(midi)` AND either:
    - **Direct Insert Mode (default ON):** Immediately inserts that note onto the active sheet line at the next rhythmic step (or stacks as a chord if **"Chord Stack"** toggle is active!).
    - **Audition Only Mode:** Just plays the piano sound so beginners can test melodies before placing notes.
  - Also highlight keys in real time when the user selects a note on the sheet or during song playback!

### 8.3 Clean, Non-Clipping Toolbar & Sheet Lane Controls
- **`Toolbar.svelte`:**
  - Organize into two balanced rows or compact flex groups with `flex-wrap: wrap` and compact padding so **no button (`Import`, `Export`, `Undo`) ever overflows or clips** on 1280px–1920px screens.
  - Controls:
    - Song Title input (`width: 210px`)
    - BPM input (`width: 68px`)
    - **`▶ Play` / `■ Stop`** primary terracotta CTA
    - **Snap Step** segmented control: `1/4` | `1/8` | `1/16` | `1/3` | `Free`
    - **Octave** `− 4 +`
    - **Default Hand** `Auto` | `RH` | `LH`
    - **Accidental** `#` | `b`
    - **Undo** | **Export** | **Import**
- **`SheetLane.svelte`:**
  - Lane Header (`LINE 01`):
    - Left: `LINE 01` + truncated lyric preview pill + note count + difficulty summary badge (if `HARD` or `! IMPOSSIBLE` exists on that line).
    - Right:
      - **`▶ Line`** button (plays only this single line via `startPlayback([line], ...)`).
      - **`Reset Stretch`** button (shown whenever `Object.keys(line.stretches).length > 0`).
      - **`Delete Note`** button in `--accent` / red tint (shown whenever a note in this lane is selected, displaying e.g. `Delete D#4 · 0.5 beat`).
  - Bottom of `.sheet-stack` in `App.svelte`: add a clean neobrutalist **`+ Add New Line`** button so users don't even have to open the Lyrics tab just to add another bar/line!
