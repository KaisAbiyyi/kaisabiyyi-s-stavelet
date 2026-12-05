# Keyline — Client-Side Piano Lyric & Note-Span Prototype Specification

## 1. Product Overview
Build **Keyline**, a 100% client-side, zero-backend browser web application for learning and transcribing piano songs alongside lyrics.
Each line of lyrics renders inside its own compact **7-row interactive Canvas sheet (`C` top → `B` bottom)** directly above the lyric text. Users click to place notes (including black keys via border-snapping), drag to reposition, resize horizontally to indicate note sustain, or hold `Ctrl` (`Cmd` on macOS) while resizing to visually stretch the lyric syllable underneath without mutating the raw lyric string.

## 2. Tech Stack (Strict)
- **Runtime/Package Manager:** Bun
- **Framework:** Vite + Svelte 5 (runes mode: `$state`, `$derived`, `$effect`) + TypeScript (`strict: true`)
- **Styling:** Tailwind CSS v4 (for UI shell only) + CSS custom properties
- **Sheet Rendering:** Native HTML5 Canvas 2D with `window.devicePixelRatio` HiDPI scaling (NO DOM elements for individual notes or grid cells)
- **Audio:** Native Web Audio API (zero external audio file dependencies for prototype reliability)
- **Persistence:** `localStorage` auto-save (debounced 400ms) + JSON Export / Import

## 3. Design System — Soft Light Neobrutalism (Minimal Palette)
Strictly follow this restrained palette and geometry. Do NOT introduce extra bright colors, gradients, glassmorphism, or heavy 4px pure-black borders.

### Color Tokens
- `--bg-page: #F6F4EF` (Warm alabaster paper background)
- `--bg-surface: #FFFDF9` (Cream white for sheet cards & panels)
- `--bg-subtle: #EDEAE2` (Soft stone for toolbar, inactive controls, row zebra tint)
- `--ink-primary: #1F1E1C` (Warm charcoal for text, borders, shadows — never `#000000`)
- `--ink-muted: #7C776E` (Secondary text, row labels, dotted stretch leaders)
- `--grid-line: #E2DDD3` (Subtle horizontal row dividers on Canvas)
- `--accent: #D97757` (Muted terracotta — used ONLY for playhead, selected outline, active toggle, and primary CTA)
- `--note-white-rh: #FFFDF9` (Natural key, Right Hand fill; text `#1F1E1C`)
- `--note-white-lh: #E9E4D8` (Natural key, Left Hand fill; text `#1F1E1C`)
- `--note-black-rh: #2B2A27` (Sharp/Flat key, Right Hand fill; text `#FFFDF9`)
- `--note-black-lh: #57534E` (Sharp/Flat key, Left Hand fill; text `#FFFDF9`)

### Soft Neobrutalist Geometry
- **Borders:** `1.5px solid #1F1E1C` on cards, inputs, buttons, and canvas note blocks.
- **Shadows:** Hard offset without blur:
  - Cards / Sheet containers: `3px 3px 0px #1F1E1C`
  - Buttons / Badges / Note blocks: `2px 2px 0px #1F1E1C`
  - Button `:active` state: `transform: translate(2px, 2px); box-shadow: 0px 0px 0px #1F1E1C;`
- **Border Radius:** `10px` on cards/panels, `6px` on buttons/inputs, `4px` on canvas note blocks.
- **Typography:**
  - UI & Lyrics: `'Plus Jakarta Sans', system-ui, sans-serif`
  - Note labels (`C#4`, `A0`), BPM, keyboard hints: `'JetBrains Mono', ui-monospace, monospace`

## 4. Exact File Structure
```text
src/
├── app.css                  # Design tokens + base styles
├── App.svelte               # Main layout: top toolbar, collapsible lyric editor, scrollable sheet stack
├── lib/
│   ├── types.ts             # All TypeScript interfaces
│   ├── music.ts             # MIDI 21..108 clamping, pitch class <-> label, row/border mapping
│   ├── layout.ts            # Lyric character measurement, stretch offsets, overlap sub-lane stacking
│   ├── audio.ts             # Zero-dependency Web Audio polyphonic piano synth + playback scheduler
│   ├── store.svelte.ts      # Svelte 5 rune store, undo stack (max 50), localStorage + JSON I/O
│   └── canvas/
│       ├── renderer.ts      # Pure HiDPI Canvas 2D drawing routines
│       └── controller.ts    # Pointer state machine (hover, create, move, resize, ctrl-resize, wheel)
└── components/
    ├── Toolbar.svelte       # Title, BPM, Play/Stop, Active Octave, Hand (RH/LH), Accidental (#/b), Export/Import
    ├── LyricInput.svelte    # Multiline textarea synced line-by-line with SheetLanes
    └── SheetLane.svelte     # Single lyric line container hosting its HiDPI <canvas>
```

## 5. Data Model (`src/lib/types.ts`)
```ts
export type AccidentalPref = 'sharp' | 'flat';
export type Hand = 'RH' | 'LH';

export interface NoteSpan {
  id: string;
  midi: number;            // Integer strictly clamped to 21 (A0) .. 108 (C8)
  x: number;               // Horizontal start in px (relative to sheet content origin)
  width: number;           // Horizontal duration in px (min 28px)
  accidental: AccidentalPref; // Display preference when midi is a black key
  hand: Hand;              // Visual tint for Left vs Right hand
}

export interface SheetLine {
  id: string;
  text: string;            // Raw immutable lyric string for this line (never inject fake spaces)
  /**
   * Non-destructive lyric stretch gaps created by Ctrl+Resize.
   * Key = character index (0..text.length-1). Value = extra gap in px AFTER that character.
   */
  stretches: Record<number, number>;
  notes: NoteSpan[];
}

export interface SongProject {
  id: string;
  title: string;
  bpm: number;             // Default 90 (pxPerBeat = 80, so playback speed = (bpm / 60) * 80 px/sec)
  lines: SheetLine[];
}
```

## 6. Core Domain Math (Implement Exactly)

### 6.1 7-Row Grid & Magnetic Border Snapping (`src/lib/music.ts`)
- Vertical row order (Top to Bottom):
  - Row `0`: `C` (pitchClass `0`)
  - Border `0|1`: `C# / Db` (pitchClass `1`)
  - Row `1`: `D` (pitchClass `2`)
  - Border `1|2`: `D# / Eb` (pitchClass `3`)
  - Row `2`: `E` (pitchClass `4`)
  - Border `2|3`: **INVALID (no black key between E and F)**
  - Row `3`: `F` (pitchClass `5`)
  - Border `3|4`: `F# / Gb` (pitchClass `6`)
  - Row `4`: `G` (pitchClass `7`)
  - Border `4|5`: `G# / Ab` (pitchClass `8`)
  - Row `5`: `A` (pitchClass `9`)
  - Border `5|6`: `A# / Bb` (pitchClass `10`)
  - Row `6`: `B` (pitchClass `11`)
- Constants:
  - `ROW_HEIGHT = 28` (total 7-row grid height = `196px`)
  - `SNAP_RATIO = 0.22` (22% magnetic zone near valid borders)
  - `SHARP_AFTER_ROWS = new Set([0, 1, 3, 4, 5])`
  - `NATURAL_PC = [0, 2, 4, 5, 7, 9, 11]`
- Function `yToPitchSlot(localY: number)`:
  1. Clamp `localY` to `[0, 7 * ROW_HEIGHT - 0.01]`.
  2. `rawRow = Math.floor(localY / ROW_HEIGHT)`, `frac = (localY % ROW_HEIGHT) / ROW_HEIGHT`.
  3. If `frac >= 1 - SNAP_RATIO && SHARP_AFTER_ROWS.has(rawRow)`:
     return `{ pitchClass: NATURAL_PC[rawRow] + 1, isBlack: true, centerY: (rawRow + 1) * ROW_HEIGHT, slotKey: rawRow + 0.5 }`.
  4. Else if `frac <= SNAP_RATIO && SHARP_AFTER_ROWS.has(rawRow - 1)`:
     return `{ pitchClass: NATURAL_PC[rawRow - 1] + 1, isBlack: true, centerY: rawRow * ROW_HEIGHT, slotKey: rawRow - 0.5 }`.
  5. Else:
     return `{ pitchClass: NATURAL_PC[rawRow], isBlack: false, centerY: (rawRow + 0.5) * ROW_HEIGHT, slotKey: rawRow }`.

### 6.2 Piano Range Clamping (`A0` to `C8`)
- MIDI formula: `midi = (octave + 1) * 12 + pitchClass`.
- `octaveFromMidi(midi) = Math.floor(midi / 12) - 1`, `pitchClassFromMidi(midi) = midi % 12`.
- Valid octave bounds per `pitchClass`:
  - `pitchClass === 0` (`C`): `min = 1`, `max = 8` (`C1`..`C8`)
  - `pitchClass >= 9` (`A, A#, B`): `min = 0`, `max = 7` (`A0`..`B7`)
  - `pitchClass 1..8` (`C#..G#`): `min = 1`, `max = 7` (`C#1`..`G#7`)
- Always enforce `21 <= midi <= 108`.
- When shifting octave (`+1` or `-1` via mouse wheel or keyboard), clamp to `[min, max]` for that pitchClass.

### 6.3 Non-Destructive Lyric Layout & `Ctrl`-Resize (`src/lib/layout.ts`)
- Each canvas has:
  - Left gutter `GUTTER_W = 36` (displays row labels `C`..`B`).
  - Content origin `CONTENT_X = GUTTER_W + 16`.
  - Below the 7-row grid (`y = 0..196`), draw a `1.5px` divider line, then a `44px` Lyric Strip (`y = 196..240`).
- Measure each character `i` of `line.text` using `ctx.measureText(ch).width` with font `500 16px 'Plus Jakarta Sans', sans-serif`.
- Character position array:
  ```ts
  // charLayout[i] = { char, x, width, stretchAfter }
  // x_0 = CONTENT_X
  // x_{i+1} = x_i + width_i + (line.stretches[i] ?? 0)
  ```
- When `stretchAfter > 6`, draw subtle centered dots (`·`) spaced every `10px` in `--ink-muted` between `x_i + width_i` and `x_{i+1}` so the stretched syllable is visually legible (e.g., `a lin · · · e   without`).
- **Two Resize Modes (dragging right handle within 8px of `note.x + note.width`):**
  1. **Normal Resize (`!e.ctrlKey && !e.metaKey`):** Only updates `note.width = Math.max(28, startWidth + dx)`. Lyrics and other notes do not move.
  2. **Stretch Resize (`e.ctrlKey || e.metaKey`):**
     - On drag start, find `anchorCharIndex`: the last character `i` whose `charLayout[i].x <= startNoteRight` (fallback to `line.text.length - 1` if empty/past end).
     - Record `initialStretch = line.stretches[anchorCharIndex] ?? 0` and snapshot `downstreamNoteIds`: all other notes on this line with `n.x >= startNoteRight - 2`.
     - On move by `dx`:
       - `nextStretch = Math.max(0, initialStretch + dx)`
       - `appliedDelta = nextStretch - initialStretch`
       - Set `note.width = Math.max(28, startWidth + appliedDelta)`
       - Set `line.stretches[anchorCharIndex] = nextStretch` (delete key if `nextStretch <= 0.5`)
       - For every note in `downstreamNoteIds`, set `n.x = nInitialX + appliedDelta` so subsequent notes stay aligned with their lyric words.
- Canvas total width dynamically expands to `Math.max(containerWidth, maxContentRight + 160)` with horizontal scroll inside the lane card when lyrics are long or stretched.

### 6.4 Overlap Sub-Lane Stacking
- If two or more notes occupy the same `slotKey` (e.g., `C3` and `C5` both on row `0`) AND their X ranges overlap (`a.x < b.x + b.width && b.x < a.x + a.width`):
  - Assign greedy `subLane` index (`0, 1, ...`) and `subLaneCount` for that overlapping cluster.
  - Split the block height cleanly (`blockH = (ROW_HEIGHT - 4) / subLaneCount`, stacked vertically inside the row) so both notes remain visible and clickable.

## 7. Canvas Interactions & Shortcuts (`src/lib/canvas/controller.ts`)
- **Hover:** Show translucent ghost preview of where a click will place a note (snapping magnetically to natural row OR sharp border) with its prospective label (e.g., `F#4`). Cursor changes to `ew-resize` over right 8px edge, `grab` over note body, `crosshair` over empty grid.
- **Click empty grid:** Create a new note (`width = 56px`, `midi` from `yToPitchSlot` + `activeOctave`, `hand = activeHand`, `accidental = activeAccidental`), select it, and trigger instant audio preview.
- **Drag note body:** Move freely in X (min `CONTENT_X`) and snap in Y to rows/borders (changing pitchClass while preserving octave, clamped to `A0..C8`). Trigger audio preview only when `midi` changes.
- **Drag right edge (8px hit zone):** Normal resize or `Ctrl`-stretch resize (show a small pill badge `"STRETCH LYRIC"` near cursor while `Ctrl` is held).
- **Mouse Wheel over a note:** Increment/decrement octave by ±1 (clamped `A0..C8`), prevent page scroll, trigger audio preview.
- **Click existing note:** Select it + play its pitch.
- **Keyboard shortcuts (when not focused in `<textarea>` / `<input>`):**
  - `Delete` / `Backspace`: Delete selected note.
  - `ArrowUp` / `ArrowDown`: Shift selected note octave ±1.
  - `A`: Toggle selected black-key note label between `#` and `b`.
  - `H`: Toggle selected note between `RH` and `LH`.
  - `Ctrl+Z` / `Cmd+Z`: Undo last edit.
  - `Space`: Toggle playback from start of active/first line.

## 8. Audio Engine (`src/lib/audio.ts`)
- Use a single lazily-created `AudioContext` (resumed on first pointer/key gesture).
- `playNote(midi: number, durationSec = 0.45)`:
  - Convert MIDI to frequency: `freq = 440 * Math.pow(2, (midi - 69) / 12)`.
  - Synthesize a warm, non-harsh piano-like tone using two oscillators (`triangle` at `freq` + quiet `sine` at `freq * 2` gain `0.18`), routed through a `BiquadFilterNode` (`lowpass`, starting at `Math.min(4200, freq * 6)` ramping down to `freq * 1.8`), and a `GainNode` ADSR envelope (attack `8ms`, decay to `0.25` over `250ms`, gentle release `180ms`, master gain `0.25` to prevent clipping on chords).
- **Playback Scheduler:**
  - Uses `requestAnimationFrame` + `audioContext.currentTime` lookahead.
  - Advances a `2px` `--accent` (`#D97757`) vertical playhead line across each `SheetLine` sequentially.
  - Triggers each note once when the playhead crosses `note.x`, using `durationSec = note.width / ((bpm / 60) * 80)`.

## 9. Lyric Sync Behavior (`LyricInput.svelte`)
- Provide a toggleable Lyric Editor panel (default open on first visit, pre-populated with a short 2-line demo song + 5 sample notes so the user immediately sees natural keys, black keys, and a stretched lyric in action).
- Splitting by `\n` syncs lines 1-to-1 with `song.lines` by index, preserving existing `notes` and `stretches` on lines whose index still exists.

## 10. Visual Polish Checklist
- Every black-key note sits centered **on the horizontal grid border** between its two adjacent natural rows, immediately evoking a compact piano layout.
- Left gutter shows `C D E F G A B` in monospace, with subtle small dark tick marks on the 5 valid black-key borders (`C|D`, `D|E`, `F|G`, `G|A`, `A|B`) so users can visually see where sharps/flats snap before hovering.
- Clear compact legend in the footer or toolbar showing: `Click: Add` · `Drag Edge: Resize` · `Ctrl + Edge: Stretch Lyric` · `Scroll on Note: Octave` · `A: #/b` · `H: Hand`.