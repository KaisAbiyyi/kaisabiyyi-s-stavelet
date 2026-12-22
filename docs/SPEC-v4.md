# Keyline V4: true-pitch grid and Practice mode

Builds on SPEC-v3. Where they conflict, V4 wins. Everything not mentioned here keeps its V3 behaviour.

## 0. Constraints

- The saved and exported song format does not change: no new, renamed or reinterpreted fields on `SongProject`, `SheetLine` or `NoteSpan`. Old files must load and re-export identically.
- `x`, `width`, lyric stretches, lyric dragging, snapping, undo, multi-select, copy/paste and playback keep working as they do now.
- Hand assignment changes only as described in section 3, and difficulty only as described in section 5.3.
- UI text is English. Reuse the tokens and classes in `src/app.css`. No new dependencies.

## 1. True-pitch grid (Stage 1)

Problem: V3 folds every octave into 7 rows with C at the top and B at the bottom, so vertical position does not tell the player which key to press.

### 1.1 Rows
- One row per semitone, 14 px high, like a piano roll. Higher pitch is higher on screen, always.
- Black-key rows have a slightly darker background. The line under each C is stronger.
- The gutter shows a small piano key per row; every C is labelled with its octave (`C4`), and other natural notes are labelled with their letter.
- Notes of the same pitch that overlap in time may split their row into sub-lanes. Different pitches never need sub-lanes or seams.

### 1.2 Hand bands
- Each line has two bands: right hand on top, left hand below, separated by a clear divider and labelled `RH` and `LH`.
- A note is drawn in the band of its `hand`. Each band has its own pitch range, and pitches may appear in both bands.
- Band range: from the lowest to the highest note of that hand, plus 1 semitone on each side, and at least 8 rows. An empty band shows 5 rows starting at C4 (RH) or C3 (LH).
- On every line, active or not, the range also includes the toolbar's active octave (so activating a line never moves its grid): in the RH band for octave 4 and up, otherwise in the LH band. This is how the user reaches pitches that are not visible yet.
- Ranges stay inside MIDI 21..108. While a pointer drag is in progress the ranges are frozen, so the grid never moves under the pointer. When a range grows or shrinks above the pointer after a click or drag, the page scroll compensates so the row under the pointer stays where it was.

### 1.3 Interaction
- Clicking an empty cell adds exactly the pitch of that row. The hand is the band that was clicked. A forced RH or LH in the toolbar still overrides it.
- Vertical dragging changes pitch by the number of rows moved, chromatically, and clamps to 21..108. Multi-selections move by the same semitone delta. Dragging does not change the hand. A drag changes time only after the pointer has moved at least 4 px horizontally, so a vertical drag never snaps an off-grid note sideways.
- The hand toggle (H key and inspector button) moves the note to the other band. Scroll on a note still shifts it by an octave.
- Hover ghost, marquee selection, hit testing and resize handles use the same geometry as painting. Keep a single source of truth for row-to-y and y-to-row in `layout.ts`.
- Remove V3 code that becomes dead (7-row slots, seams), rather than leaving two systems.

## 2. Practice mode (Stage 2)

An `Edit | Practice` switch sits at the start of the toolbar. Practice replaces the sheet stack, the dock and the editing controls; the song data is never modified by it.

### 2.1 Steps
- Pure logic lives in `src/lib/practice.ts`, without DOM or Svelte.
- A step is one onset on a line: notes whose `x` differs by 4 px or less. Steps run left to right, line by line. Lines without notes give no steps.
- Each step has its notes with hands, a chord name if one is known (`note.chord`, else `detectChord` for 3 or more pitch classes) and the lyric word at or before that x.

### 2.2 Arrangement
- `As written` (default) uses the notes unchanged.
- `Simple` changes only steps with a known chord of 3 or more pitch classes: left hand plays the bass note (the slash bass if there is one, otherwise the root) in the range E2..D#3; right hand plays the chord tones in close position between G3 and C5, choosing the inversion with the least movement from the previous right-hand chord. All other steps stay as written.

### 2.3 Screen
- Large chord name (or note names when there is no chord), the line's lyric with the current word highlighted, `Step n of m`, and the next step's name.
- A wide keyboard covering all pitches of the current arrangement, padded to whole octaves and at least 3. It must not change range between steps. Keys to press are filled in the hand colour and show the note name and `L` or `R`, so colour is not the only cue. The next step's keys get a light outline.
- Controls: Previous, Next, Listen (plays the current step), Play section, tempo 25 to 100% of the song BPM, hand filter Both / Right / Left, arrangement, and loop start and end chosen from steps. With a loop set, Next wraps from end to start.
- With a hand filter on, the other hand's keys are hidden and not played. Steps that have no notes for that hand are skipped.
- Play section highlights each step as it sounds, at the chosen tempo, and repeats while the loop is on. Leaving Practice, or changing any setting, stops playback.
- Keys: Right arrow = Next, Left arrow = Previous, Space = play or stop section. Editing shortcuts (undo, copy, paste, select all) do nothing in Practice.
- With no notes in the song, show a short message and a button back to Edit.
- Finger numbers are shown on the keys to press, as described in section 4.
- Usable from 375 px wide; a wide keyboard may scroll horizontally, and the current keys are scrolled into view.

## 3. Hand assignment (Stage 3)

Problem: V3 has two rules. A fixed split at C4 fails on low melodies, and a per-column split ignores the notes before and after, so the same G3 jumps between hands. Both are replaced by one algorithm in `src/lib/ergonomics.ts`.

### 3.1 Algorithm
- Pure and deterministic: a list of notes (pitch, x, optional fixed hand) in, a hand per note out. Input order and ids do not affect the result.
- Notes are grouped into onsets (x within 4 px). Hands are chosen for the whole passage at once, by dynamic programming or beam search over the onsets, not one onset at a time.
- Only onset times count. Note widths do not mean "still held": tab notes get an artificial width.
- Within one onset the hands never cross: every LH note is below every RH note, unless fixed hands force otherwise.
- Costs to balance, in rough order of weight:
  1. Playability: more than 5 notes or more than 15 semitones in one hand is avoided whenever a split allows it; spans over 12 cost extra.
  2. Continuity: a hand prefers to stay near where it last played. Jumps cost more when there is less time for them. A repeated note or figure stays in the same hand.
  3. Roles: the top line tends to the right hand, and bass and accompaniment to the left, wherever they sit. A compact accompaniment chord stays in one hand when the other hand has the melody.
  4. Register: a soft preference only, used mainly when nothing else decides. A lone line around or above C4 is right hand; a lone line well below C3 is left hand.
- Must stay fast: 1000 notes in well under 100 ms.
- No special cases for particular songs, keys or fixtures.

### 3.2 Where it runs
- Converted guitar tabs (both converter modes) in Auto: over the whole inserted passage.
- Piano keyboard inserts in Auto: only the new note is decided, with the notes already on the line as fixed context.
- Clicking the grid is unchanged: the clicked band decides.
- `Auto Hands` button on each line header, shown when the line has notes: reassigns the line as one undo step. When two or more notes of that line are selected, only those change and the others are fixed context.
- Existing notes are never reassigned implicitly, not on load, edit, import or in Practice. That is what protects manual corrections, since the file format has no field for them.
- Remove `handForMidi` and the per-column code once nothing uses them.

## 4. Finger numbers (Stage 4)

Fingers are numbered 1 (thumb) to 5 (little finger) in both hands. They are suggestions for a beginner, computed on the fly, never saved, exported or shown in Edit.

### 4.1 Algorithm
- New pure module `src/lib/fingering.ts`: `assignFingers(onsets: { midis: number[]; x: number }[], hand: Hand): (number[] | null)[]`. `midis` ascend; the result has one finger per midi, or null when that onset cannot be fingered. Deterministic. Each hand is computed on its own.
- Fingers are chosen for the whole passage at once (dynamic programming over the onsets), not one onset at a time.
- Hard rules: within an onset every key has its own finger, and fingers follow the pitch order (RH ascending, LH descending). More than 5 different keys, or a span over 15 semitones, in one hand gives null for that onset only; the rest of the passage still gets fingers.
- Costs to balance, in rough order of weight:
  1. Comfort: the distance between two fingers fits a normal hand. Neighbouring fingers are close, 1 to 5 reaches an octave comfortably. Applies within an onset and between consecutive ones.
  2. Stay in position: notes that fit under five fingers are played without moving. A repeated key keeps its finger. One finger does not slide to a different key unless the hand jumps anyway.
  3. Crossing: in stepwise lines longer than five notes the thumb passes under 2, 3 or 4, or those pass over the thumb. No other crossings.
  4. Black keys: avoid 1, and more weakly 5, on black keys in single lines. In chords this matters much less.
  5. Weak fingers: a slight preference for 1, 2, 3 over 4 and 5 when nothing else decides.
- A large leap, or a long rest, is a change of position: the hand may land on any finger at little cost.
- Common chord shapes get their usual fingering: root position triad RH 1 3 5, LH 5 3 1; first inversion RH 1 2 5, LH 5 3 1; second inversion RH 1 3 5, LH 5 2 1; octave 1 5.
- No special cases for particular songs or keys. 1000 onsets take well under 100 ms.

### 4.2 Display
- Computed on the current arrangement for the whole song. The hand filter, the loop and the current step do not change a note's finger.
- Each key to press shows its finger number as the most prominent label, with the note name and `L` or `R` still readable, also at 375 px and on black keys. The keyboard's accessible label includes the fingers.
- A key both hands press shows both, so it is clear which finger belongs to which hand. A note without a finger shows no number.
- The next step's outlined keys show no numbers.

## 5. Edit screen (Stage 5)

### 5.1 Toolbar
- Always visible, in this order: `Edit | Practice`, song title, Play, BPM, Snap, Hand, Octave, Undo, `Tab → Piano`, `More`.
- The title field needs no visible label, but keeps an accessible name. Snap and Hand become compact dropdowns with the same options, labels and explanations as before.
- `More` opens a small menu with Accidental (`#` or `b`), Export and Import. It closes on Escape, on a click outside and after Export or Import; Escape returns focus to the button. Everything in it works by keyboard.
- One row from 1200 px, at most two rows from 640 px, no horizontal overflow from 375 px. The studio dock still sits below the toolbar.
- Keyboard shortcuts keep working after a dropdown has been used: once a value is chosen the dropdown gives up focus.
- Nothing is removed, and the Practice toolbar does not change.

### 5.2 Line height
- Rows and ranges are smaller, as given in section 1. Note names and hand badges stay readable, and hit areas match what is drawn.

### 5.3 Difficulty labels
- Problem: V3 treats notes whose blocks overlap as pressed together, so an arpeggio with default widths is labelled HARD or IMPOSSIBLE.
- Notes count as pressed together only when they start together (x within 4 px of the first note), the same onset rule as sections 2 and 3. Widths no longer matter. The levels, thresholds and texts do not change.
- This applies to the pills above the grid, the tooltip and the label in the line header. Pills of chords close together must not cover each other: when there is no room, the harder one is drawn. The tooltip describes the chord whose notes start at or last before the pointer.
