# Stavelet / Keyline — V2 Specification: Dynamic Expanding Rows & Guitar Tab → Piano Converter

This specification extends `docs/SPEC.md` on the existing codebase (`src/lib/*`, `src/lib/canvas/*`, `src/components/*`). Preserve all existing features, Soft Light Neobrutalism design tokens (`src/app.css`), and strict TypeScript compliance (`npm run check` and `npm run build` must pass with zero errors).

---

## PART A — Dynamic Auto-Expanding Rows

### A.1 Goal
When multiple notes overlap horizontally in the same natural row (e.g., `G3`, `G4`, `G5`) or on the same black-key border (e.g., `G#3`, `G#4`), **never shrink note block height**. Every note block MUST keep a fixed height of `24px` so its monospace label (`G4`, `G#3`) always stays legible. Instead, the row (or black-key border seam) expands vertically, pushing lower rows, the lyric strip, and the canvas height downward.

### A.2 Vertical Layout Constants & Math (`src/lib/layout.ts`)
Keep `ROW_COUNT = 7`, `ROW_HEIGHT = 28` (base single-lane row height), `SHARP_AFTER_ROWS = new Set([0, 1, 3, 4, 5])`, `NATURAL_PC = [0, 2, 4, 5, 7, 9, 11]`.
Introduce these exact vertical constants in `src/lib/layout.ts`:
- `NOTE_BLOCK_HEIGHT = 24`
- `SUB_LANE_GAP = 3`
- `SUB_LANE_STEP = NOTE_BLOCK_HEIGHT + SUB_LANE_GAP` (`27`)
- `ROW_PAD_Y = 2` (2px top + 2px bottom padding)
- `SNAP_PX = 6` (fixed pixel magnetic snap radius around valid black-key borders — replaces proportional `SNAP_RATIO` so tall expanded rows do not produce oversized sharp snap zones)

### A.3 Types (`src/lib/types.ts`)
Add these interfaces:
```ts
export interface RowBand {
  /** Natural row index 0..6 (C..B). */
  row: number;
  /** Top Y of this natural row in CSS px. */
  top: number;
  /** Dynamic height of this natural row: lanes * 27 + 1 (28px for 1 lane, 55px for 2, 82px for 3). */
  height: number;
  /** Max simultaneous stacked natural notes in this row (min 1). */
  lanes: number;
  /**
   * Extra vertical seam inserted AFTER this row when >= 2 black-key notes overlap
   * on border `row + 0.5`. Always 0 when blackLanes <= 1 or row is not in SHARP_AFTER_ROWS.
   */
  seamAfterHeight: number;
  /** Max simultaneous stacked black-key notes on border `row + 0.5` (0 if none). */
  blackLanesAfter: number;
  /**
   * Vertical centre of border `row + 0.5` (the seam midpoint):
   * `top + height + seamAfterHeight / 2`. Undefined/unused for row 6.
   */
  borderAfterY: number;
}

export interface VerticalLayout {
  rows: RowBand[]; // Always length 7 (indices 0..6)
  gridHeight: number;
  lyricStripY: number; // Equals gridHeight
  canvasHeight: number; // gridHeight + LYRIC_STRIP_HEIGHT
}
```

### A.4 `computeVerticalLayout(subLanes)` (`src/lib/layout.ts`)
Implement `computeVerticalLayout(subLanes: ReadonlyMap<string, SubLaneAssignment>): VerticalLayout`:
1. Initialize `natLanes = [1, 1, 1, 1, 1, 1, 1]` and `blackLanes = [0, 0, 0, 0, 0, 0, 0]`.
2. For each assignment `{ slotKey, subLaneCount }` in `subLanes.values()`:
   - If `Number.isInteger(slotKey)`:
     `natLanes[slotKey] = Math.max(natLanes[slotKey], subLaneCount)`.
   - Else (black-key border `r + 0.5`):
     `const r = Math.floor(slotKey);`
     `blackLanes[r] = Math.max(blackLanes[r], subLaneCount)`.
3. Accumulate `y = 0` for `row = 0..6`:
   - `lanes = natLanes[row]`
   - `height = lanes * SUB_LANE_STEP + 1` *(for `lanes = 1`, `height = 28`, identical to V1)*
   - `bLanes = SHARP_AFTER_ROWS.has(row) ? blackLanes[row] : 0`
   - `seamAfterHeight = bLanes >= 2 ? (bLanes - 1) * SUB_LANE_STEP : 0`
   - `borderAfterY = y + height + seamAfterHeight / 2`
   - Push `{ row, top: y, height, lanes, seamAfterHeight, blackLanesAfter: bLanes, borderAfterY }`
   - Advance `y += height + seamAfterHeight`
4. Return `{ rows, gridHeight: y, lyricStripY: y, canvasHeight: y + LYRIC_STRIP_HEIGHT }`.

### A.5 Block Positioning & Hit-Testing with `VerticalLayout`
Implement in `src/lib/layout.ts`:
- `slotBlockY(slotKey: number, subLane: number, vLayout: VerticalLayout): { y: number; h: number }`:
  - Always returns `h: NOTE_BLOCK_HEIGHT` (`24`).
  - If `Number.isInteger(slotKey)` (natural row `r`):
    - Clamp `lane = Math.min(subLane, Math.max(0, vLayout.rows[r].lanes - 1))` (keeps dragged notes inside frozen rows during drag).
    - `y = vLayout.rows[r].top + ROW_PAD_Y + lane * SUB_LANE_STEP`.
  - Else (black-key border `r + 0.5`, `r = Math.floor(slotKey)`):
    - `band = vLayout.rows[r]`
    - `count = Math.max(1, band.blackLanesAfter)`
    - `lane = Math.min(subLane, count - 1)`
    - `stackHeight = count * NOTE_BLOCK_HEIGHT + (count - 1) * SUB_LANE_GAP`
    - `stackTop = band.borderAfterY - stackHeight / 2`
    - `y = stackTop + lane * SUB_LANE_STEP`
- `yToPitchSlotInLayout(localY: number, vLayout: VerticalLayout): PitchSlot`:
  1. Clamp `y` to `[0, vLayout.gridHeight - 0.01]`.
  2. First check valid black-key borders (`r` in `SHARP_AFTER_ROWS`):
     - The magnetic zone for border `r + 0.5` spans `[band.top + band.height - SNAP_PX, band.top + band.height + band.seamAfterHeight + SNAP_PX]`.
     - If `y` falls inside this range, return `{ pitchClass: NATURAL_PC[r] + 1, isBlack: true, centerY: band.borderAfterY, slotKey: r + 0.5 }`.
  3. Otherwise find the natural row `r` whose `[band.top, band.top + band.height + band.seamAfterHeight)` contains `y` (fallback to row `6`), and return `{ pitchClass: NATURAL_PC[r], isBlack: false, centerY: band.top + band.height / 2, slotKey: r }`.

### A.6 Renderer Updates (`src/lib/canvas/renderer.ts`)
- Add `vLayout: VerticalLayout` to `SheetRenderModel`.
- Update `GhostPreview` to include `slotKey: number` so `drawGhost` computes `{ y, h } = slotBlockY(g.slotKey, 0, model.vLayout)` (always 24px tall, positioned accurately on expanded rows or seams).
- Update `noteBlockRect(note, sub, vLayout)` to use `slotBlockY(slotKeyForMidi(note.midi), sub?.subLane ?? 0, vLayout)`.
- Update all drawing routines to use `model.vLayout`:
  - `drawSheet`: clear and fill `model.vLayout.canvasHeight`.
  - `drawRowZebra`: for each `band` in `vLayout.rows`, if `band.row % 2 === 1`, fill `(0, band.top, width, band.height)`.
  - `drawGridLines`: for `row = 0..5`, draw horizontal line at `band.borderAfterY + 0.5`. If `band.seamAfterHeight > 0`, also fill a subtle seam band (`bgSubtle` at 50% opacity or subtle dashed guide) across `[band.top + band.height, band.top + band.height + band.seamAfterHeight]` so expanded sharp seams stay visually clear.
  - `drawGutter`: vertical separator from `0` to `vLayout.gridHeight`; draw `ROW_NAMES[row]` centered at `band.top + band.height / 2`; draw black-key ticks for `SHARP_AFTER_ROWS` at `band.borderAfterY + 0.5`.
  - `drawDivider`: draw at `vLayout.lyricStripY - DIVIDER_HEIGHT / 2`.
  - `drawLyricStrip`: center text at `vLayout.lyricStripY + LYRIC_STRIP_HEIGHT / 2`.
  - `drawPlayhead`: height = `vLayout.canvasHeight`.
  - `drawStretchBadge`: clamp Y against `vLayout.canvasHeight`.

### A.7 Controller Anti-Jitter Freeze (`src/lib/canvas/controller.ts`)
- Track `private cssHeight = CANVAS_HEIGHT` and `private frozenVLayout: VerticalLayout | null = null`.
- In `computeLayout(line)`:
  - Compute `subLanes = assignSubLanes(line.notes)`.
  - `vLayout = this.frozenVLayout ?? computeVerticalLayout(subLanes)`.
- In `draw()`:
  - Update `this.cssHeight = layout.vLayout.canvasHeight`.
  - Call `fitCanvas(this.canvas, layout.canvasWidth, layout.vLayout.canvasHeight)`.
- In `localPoint(e)`:
  - Use `this.cssHeight` instead of static `CANVAS_HEIGHT`.
- In `handlePointerDown`, `handlePointerMove`, `hitTest`, `ghostFor`, `cursorFor`:
  - Replace all hardcoded `GRID_HEIGHT` checks with `layout.vLayout.gridHeight` and all `yToPitchSlot(p.y)` calls with `yToPitchSlotInLayout(p.y, layout.vLayout)`.
- **Freeze during move gesture:**
  - When starting a `'move'` gesture (dragging an existing note OR dragging a freshly created note), set `this.frozenVLayout = layout.vLayout`.
  - In `endGesture()`, set `this.frozenVLayout = null`. The subsequent `this.draw()` in `handlePointerUp` recalculates the real `VerticalLayout` and snaps all rows cleanly without mid-drag flicker.

---

## PART B — Guitar Tab → Piano Converter

### B.1 Pure Guitar Module (`src/lib/guitar.ts`)
Zero DOM or Svelte imports. Uses `clampMidi`, `midiLabel`, `pitchClassFromMidi` from `./music` and `CONTENT_X`, `DEFAULT_NOTE_WIDTH` from `./layout`.

#### B.1.1 Concert Pitch Formula
- String numbering follows standard musician convention:
  - `stringNumber = 6` is the lowest/thickest string (bottom line in ASCII tab).
  - `stringNumber = 1` is the highest/thinnest string (top line in ASCII tab).
- Tuning arrays store 6 MIDI values **Low-to-High (`[S6, S5, S4, S3, S2, S1]`)**:
  - `openMidiForString(tuning, stringNumber) = tuning[6 - stringNumber]`
- Conversion formula (concert pitch, clamped strictly to piano `21..108`):
  ```ts
  midi = clampMidi(openMidiForString(tuning, stringNumber) + capo + fret + octaveShift * 12)
  ```
- Recommended hand rule: `midi < 60 ? 'LH' : 'RH'` (below Middle C `C4` = Left Hand, `C4` and above = Right Hand).

#### B.1.2 Tuning Presets (`GUITAR_TUNINGS`)
Define exact preset list (all MIDI numbers verified, Low-to-High `[S6..S1]`):
```ts
export interface GuitarTuning {
  id: string;
  name: string;
  /** Open string MIDI values from String 6 (lowest) to String 1 (highest). */
  strings: readonly [number, number, number, number, number, number];
}

export const GUITAR_TUNINGS: readonly GuitarTuning[] = [
  { id: 'standard',   name: 'Standard (E A D G B E)',       strings: [40, 45, 50, 55, 59, 64] },
  { id: 'drop-d',     name: 'Drop D (D A D G B E)',         strings: [38, 45, 50, 55, 59, 64] },
  { id: 'eb-std',     name: 'Eb Standard (Half-Step Down)', strings: [39, 44, 49, 54, 58, 63] },
  { id: 'd-std',      name: 'D Standard (Full-Step Down)',  strings: [38, 43, 48, 53, 57, 62] },
  { id: 'drop-c',     name: 'Drop C (C G C F A D)',         strings: [36, 43, 48, 53, 57, 62] },
  { id: 'drop-b',     name: 'Drop B (B F# B E G# C#)',      strings: [35, 42, 47, 52, 56, 61] },
  { id: 'dadgad',     name: 'DADGAD',                       strings: [38, 45, 50, 55, 57, 62] },
  { id: 'open-g',     name: 'Open G (D G D G B D)',         strings: [38, 43, 50, 55, 59, 62] },
];
```
Also support **Custom Tuning** in the UI: an editable 6-element tuple initialized from the selected preset, where each string can be stepped ±1 semitone (clamped to `24..84`).

#### B.1.3 Quick Shorthand Parser (`parseQuickNotation`)
Input string examples: `"E8"`, `"e8"`, `"E 8"`, `"6:8"`, `"s1:12"`, `"A5 D7 G7"`, `"E0 A2 D2 G1 B0 e0"`.
- Normalize spaced single pairs: if the entire trimmed string matches `/^([A-Ga-g][#b]?)\s+(\d{1,2})$/`, treat it as one token (`"E 8"` → `"E8"`). Otherwise split on whitespace/commas.
- Supported token formats:
  1. Numeric string index: `/^[sS]?([1-6])[:\-](\d{1,2})$/` → exact `stringNumber` (`1..6`) and `fret` (`0..24`).
  2. Note-name string: `/^([A-Ga-g])([#b]?)(\d{1,2})$/`:
     - Resolve pitch class of `$1 + $2` (case-insensitive for pitch class).
     - Find all `stringNumber` (`6..1`) in `tuning` whose `pitchClassFromMidi(openMidi)` matches.
     - **Case disambiguation when multiple strings share the same pitch class** (e.g. Low `E` string 6 and High `e` string 1, or two `D` strings in Drop D):
       - If `$1` is **lowercase** (`'e'`), pick the **highest-pitched** matching string (smallest `stringNumber`, e.g. String 1) as `primary`, and list all other matching strings in `alternatives`.
       - If `$1` is **uppercase** (`'E'`), pick the **lowest-pitched** matching string (largest `stringNumber`, e.g. String 6) as `primary`, and list all other matching strings in `alternatives`.
- Return:
```ts
export interface QuickMatch {
  token: string;
  stringNumber: number; // 1..6
  fret: number;
  midi: number;
  hand: Hand;
  alternatives: Array<{ stringNumber: number; fret: number; midi: number; hand: Hand }>;
}
export interface QuickParseResult {
  matches: QuickMatch[];
  invalidTokens: string[];
}
```
Verify key example (Standard tuning, capo 0, octaveShift 0):
- `"E8"` → `primary`: String 6, fret 8, MIDI `48` (`C3`, `LH`); `alternatives`: `[{ stringNumber: 1, fret: 8, midi: 72, hand: 'RH' }]` (`C5`).
- `"e8"` → `primary`: String 1, fret 8, MIDI `72` (`C5`, `RH`); `alternatives`: `[{ stringNumber: 6, fret: 8, midi: 48, hand: 'LH' }]` (`C3`).

#### B.1.4 ASCII Tab Block Parser (`parseAsciiTab`)
Parses standard 6-line ASCII guitar tablature blocks (e.g., copied from Ultimate Guitar / Songsterr text tabs).
```ts
export interface TabParseOptions {
  tuning: readonly [number, number, number, number, number, number];
  capo: number;          // 0..12
  octaveShift: number;   // -1 | 0 | 1
  pxPerCol: number;      // Default 16 (range 8..32)
  noteWidth: number;     // Default DEFAULT_NOTE_WIDTH (56)
  handMode: 'auto' | 'RH' | 'LH';
  accidental: AccidentalPref;
}

export interface ParsedTabNote {
  midi: number;
  x: number;             // Relative to CONTENT_X (i.e. already includes CONTENT_X offset)
  width: number;
  hand: Hand;
  accidental: AccidentalPref;
  stringNumber: number;
  fret: number;
  col: number;
}
```
Exact parsing algorithm:
1. Split input into lines. Identify "tab lines": lines containing at least 4 `-` characters (or matching `/^\s*(?:[A-Ga-g][#b]?\s*)?\|.*[-0-9]/`).
2. Group contiguous tab lines into blocks of **6 lines** (if a user pastes multiple stacked 6-line stanzas separated by blank lines, parse each 6-line block sequentially with a `3`-column gap between blocks).
3. For each 6-line block:
   - Line `0` (top) = `stringNumber = 1` (highest string) down to Line `5` (bottom) = `stringNumber = 6` (lowest string).
   - Strip optional leading string label + bar (`/^\s*[A-Ga-g][#b]?\s*\|/` or `/^\s*\|/`), keeping all remaining characters indexed by column `col = 0..len-1`.
   - Scan each line left-to-right with index `col`:
     - If `line[col]` is a digit `0-9`:
       - Check if `line[col + 1]` is also a digit AND the two-digit number `parseInt(line.slice(col, col + 2), 10) <= 24`:
         - If yes, consume **both** characters as one fret (`fret = twoDigit`, placed at starting `col`, advance `col += 2`).
         - Else consume 1 digit (`fret = oneDigit`, advance `col += 1`).
       - Compute `midi` via `fretToMidi`, `hand` via `handMode`, and push `{ midi, col, stringNumber, fret, ... }`.
     - Otherwise ignore non-digit characters (`-`, `|`, `h`, `p`, `/`, `\`, `~`, `x`, `b`, spaces) and advance `col += 1`.
4. Normalize X coordinates:
   - Let `minCol` be the minimum `col` across all parsed notes (0 if empty).
   - For each note: `x = CONTENT_X + (note.col - minCol) * options.pxPerCol`.
   - Sort output by `x` ascending, then `midi` ascending.
5. Return `{ notes: ParsedTabNote[], blockCount: number, warning: string | null }`. If lines were entered but no complete 6-line block was found, set a helpful `warning` message (e.g., `"Paste a 6-line guitar tab block (e, B, G, D, A, E)."`).

---

### B.2 Store Integration (`src/lib/store.svelte.ts`)
Add to `SongStore`:
- `converterOpen = $state(false);`
- `toggleConverter(): void { this.converterOpen = !this.converterOpen; }`
- `insertNotes(specs: Array<Omit<NoteSpan, 'id'>>, mode: 'append' | 'newLine', labelText?: string): void`:
  - If `specs.length === 0`, return.
  - **Mode `'append'`:**
    - Target line = `this.findLine(this.activeLineId ?? '') ?? this.song.lines[0]`.
    - Compute insertion offset `baseX`: if target line has existing notes, `max(n.x + n.width) + 20`; else `CONTENT_X`.
    - Normalize `specs` relative to their own `minX = Math.min(...specs.map(s => s.x))` so every inserted note lands at `x = baseX + (s.x - minX)`.
    - Wrap mutation in `this.beginEdit()` → push new `NoteSpan` items (with `newId('n-')`, clamped MIDI/width) → `this.endEdit(true)` so `Ctrl+Z` cleanly undoes the entire batch in one step.
  - **Mode `'newLine'`:**
    - Create a new `SheetLine` with `id: newId('line-')`, `text: labelText ?? 'Guitar tab'`, `stretches: {}`, and `notes` starting at `CONTENT_X + (s.x - minX)`.
    - Append to `this.song.lines`, set `this.activeLineId = newLine.id`, call `this.markDirty()`.

---

### B.3 UI Specification (`src/components/TabConverter.svelte`, `Toolbar.svelte`, `App.svelte`)
Strictly adhere to the Soft Light Neobrutalism palette and geometry from `src/app.css` (`#F6F4EF`, `#FFFDF9`, `#EDEAE2`, `#1F1E1C`, `#D97757`, `1.5px` borders, `2px`/`3px` hard shadows, `Plus Jakarta Sans` + `JetBrains Mono`).

#### Toolbar & App Integration
- In `Toolbar.svelte`: add a toggle button **`Tab → Piano`** (`class="btn"`, active style using `--accent` fill + `--bg-surface` text when `store.converterOpen` is true, `aria-pressed={store.converterOpen}`).
- In `App.svelte`: render `{#if store.converterOpen}<TabConverter />{/if}` inside `.workspace` right below `<LyricInput />`.

#### `TabConverter.svelte` Layout (Card container `.card`)
1. **Header Bar:**
   - Title `"Guitar Tab → Piano"` + segmented mode switcher: **`Quick / Fretboard`** | **`Paste ASCII Tab`** + Close (`×`) button.
2. **Shared Tuning Strip (compact row, subtle background `--bg-subtle`):**
   - **Tuning `<select>`** (all 8 presets + `"Custom"`).
   - **6-String Mini Tuning Editor** (compact monospace chips `S6: E2` .. `S1: E4` with tiny `−`/`+` step buttons; adjusting any string switches preset to `"Custom"`).
   - **Capo** (`0–12` stepper) + **Octave Shift** (`-1` | `0` | `+1` segmented) + **Hand** (`Auto` | `RH` | `LH` segmented).
3. **Tab 1 — Quick Lookup & Mini Fretboard:**
   - **Quick Input Row:** Monospace `<input>` (`placeholder="Try: E8, e8, 6:8, A5 D7 G7, or E0 A2 D2 G1 B0 e0"`).
   - **Result Strip (live as user types or clicks fretboard):**
     - Displays each resolved note as a bold neobrutalist badge (styled like white/black note blocks) showing **`C3`** + sub-label `S6·f8 · LH` (clicking any badge plays `playNote(midi)`).
     - If an entry has `alternatives` (e.g. typing `E8` also matches High `e8`), display a subtle clickable chip: `Also High e (S1·f8) → C5` that swaps/previews it.
     - Action buttons: **`▶ Play`** (plays all matched notes together as a chord or quick arpeggio) and **`+ Insert to Active Line`** (inserts them at the same X if chord, or staggered `48px` if user toggles "Arpeggio" / default chord).
   - **Interactive Mini Fretboard:**
     - Clean horizontal scrollable 6-string grid (top row = String 1 High `e`, bottom row = String 6 Low `E`; columns = Fret `0` through `15`, with fret marker dots at `3, 5, 7, 9, 12, 15`).
     - Clicking any cell plays `playNote(midi)`, highlights the cell in `--accent`, and populates the Result Strip so the user can immediately see the piano key (`C3`, `F#4`, etc.) and insert it into the active sheet line.
4. **Tab 2 — Paste ASCII Tab:**
   - Monospace `<textarea>` pre-filled with a helpful placeholder example (6-line tab).
   - Compact controls: **Spacing (`px/col`)** range/number (`8..32`, default `16`).
   - Live parse summary pill (e.g., `"12 notes · 1 block detected"`, or warning notice if malformed).
   - Action buttons:
     - **`▶ Preview`** (uses `startPlayback` on a temporary single-line `SheetLine` to audition the parsed tab before importing; switches to `■ Stop` while playing).
     - **`+ Append to Active Line`** (calls `store.insertNotes(notes, 'append')`).
     - **`+ Insert as New Line`** (calls `store.insertNotes(notes, 'newLine', 'Guitar tab')`).