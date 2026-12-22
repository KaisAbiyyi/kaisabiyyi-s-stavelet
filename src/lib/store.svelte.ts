// Keyline — Svelte 5 rune store: song state, undo, persistence, JSON import/export, demo song, playback (SPEC.md §5, §9; SPEC-v3 §4.2, §8).

import {
  CONTENT_X,
  DEFAULT_NOTE_WIDTH,
  DOWNSTREAM_TOLERANCE,
  LEAD_GAP_KEY,
  MIN_NOTE_WIDTH,
  alignSegmentsToTargets,
  buildCharLayout,
  createLyricMeasurer,
  melodyOnsets,
  remapStretches,
  removeNoteWithStretchCleanup,
} from './layout';
import type { TextMeasurer } from './layout';
import { clamp, clampMidi, snapWidth, snapX } from './music';
import { assignHands } from './ergonomics';
import { resumeAudio, startPlayback } from './audio';
import type { LaneHost } from './canvas/controller';
import type {
  AccidentalPref,
  Hand,
  HandAssignMode,
  NoteSpan,
  PlaybackHandle,
  SheetLine,
  SnapDivision,
  SongProject,
} from './types';

// ---- Constants --------------------------------------------------------------

export const SONG_STORAGE_KEY = 'keyline.song.v1';
export const UI_STORAGE_KEY = 'keyline.ui.v1';
export const UNDO_LIMIT = 50;
export const PERSIST_DELAY_MS = 400;

export const BPM_MIN = 30;
export const BPM_MAX = 300;
export const DEFAULT_BPM = 90;

export const OCTAVE_MIN = 0;
export const OCTAVE_MAX = 8;
export const DEFAULT_OCTAVE = 4;

/** Gap in px between a note placed from the piano and the note before it. */
const PIANO_PLACE_GAP_PX = 20;

/** A copied note: its midi and style, and its x relative to the leftmost copied note. */
interface ClipboardNote {
  dx: number;
  midi: number;
  width: number;
  accidental: AccidentalPref;
  hand: Hand;
  chord?: string;
}

/** App-wide note clipboard (Ctrl+C / Ctrl+V). It keeps copies across lines. */
let noteClipboard: ClipboardNote[] = [];

/** Tabs of the floating studio dock (SPEC-v3 §8.1). */
export type DockTab = 'piano' | 'guitar' | 'lyrics';

/** Playback position reported to the sheet lanes. lineIndex is an index into store.lines. */
export interface PlayheadState {
  lineIndex: number;
  playheadX: number;
}

/** Per-line state captured for undo. Lyric text is not part of undo (the textarea keeps its own history). */
interface LineState {
  notes: NoteSpan[];
  stretches: Record<number, number>;
}

type UndoSnapshot = Record<string, LineState>;

/** One undo step: the line state before the change, and the line the change created, if any. */
interface UndoEntry {
  states: UndoSnapshot;
  addedLineId?: string;
}

// ---- Small helpers ----------------------------------------------------------

function newId(prefix: string): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function clampBpm(value: number): number {
  return Math.round(clamp(value, BPM_MIN, BPM_MAX));
}

function clampOctave(value: number): number {
  return Math.round(clamp(value, OCTAVE_MIN, OCTAVE_MAX));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

// ---- Validation of imported / stored songs ----------------------------------

function parseNote(raw: unknown): NoteSpan | null {
  if (!isRecord(raw)) return null;
  const { id, midi, x, width, accidental, hand, chord } = raw;
  if (typeof id !== 'string' || !isFiniteNumber(midi) || !isFiniteNumber(x) || !isFiniteNumber(width)) return null;
  const note: NoteSpan = {
    id,
    midi: clampMidi(midi),
    x: Math.max(CONTENT_X, x),
    width: Math.max(MIN_NOTE_WIDTH, width),
    accidental: accidental === 'flat' ? 'flat' : 'sharp',
    hand: hand === 'LH' ? 'LH' : 'RH',
  };
  if (typeof chord === 'string' && chord !== '') note.chord = chord;
  return note;
}

/** True when two stretch maps hold the same gaps (to 0.01px), whatever their key order. */
function sameStretches(a: Readonly<Record<number, number>>, b: Readonly<Record<number, number>>): boolean {
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every((k) => {
    const other = b[Number(k)];
    return other !== undefined && Math.abs(other - a[Number(k)]) < 0.01;
  });
}

function parseLine(raw: unknown): SheetLine | null {
  if (!isRecord(raw)) return null;
  const { id, text, stretches, notes } = raw;
  if (typeof id !== 'string' || typeof text !== 'string') return null;

  const cleanStretches: Record<number, number> = {};
  if (isRecord(stretches)) {
    for (const [key, value] of Object.entries(stretches)) {
      const index = Number(key);
      const validIndex = index === LEAD_GAP_KEY ? text.length > 0 : Number.isInteger(index) && index >= 0 && index < text.length;
      if (validIndex && isFiniteNumber(value) && value > 0) {
        cleanStretches[index] = value;
      }
    }
  }

  const cleanNotes = Array.isArray(notes)
    ? notes.map(parseNote).filter((n): n is NoteSpan => n !== null)
    : [];

  return { id, text, stretches: cleanStretches, notes: cleanNotes };
}

/** Returns a valid SongProject or null. Out-of-range values are clamped, unknown fields are dropped. */
export function parseSong(raw: unknown): SongProject | null {
  if (!isRecord(raw)) return null;
  const { id, title, bpm, lines } = raw;
  if (typeof id !== 'string' || typeof title !== 'string' || !Array.isArray(lines)) return null;

  const parsedLines = lines.map(parseLine).filter((l): l is SheetLine => l !== null);
  if (parsedLines.length === 0) return null;

  return {
    id,
    title,
    bpm: isFiniteNumber(bpm) ? clampBpm(bpm) : DEFAULT_BPM,
    lines: parsedLines,
  };
}

// ---- Demo song (§9) ---------------------------------------------------------

/**
 * Two lyric lines and five sample notes: natural keys, black keys, and a stretched
 * lyric. Note x positions come from the same character measurement the sheet uses,
 * so each note sits over its syllable.
 */
export function createDemoSong(): SongProject {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) throw new Error('Keyline: 2D canvas context is unavailable');
  const measure = createLyricMeasurer(ctx);

  interface DemoNote {
    midi: number;
    charIndex: number;
    width?: number;
    accidental?: AccidentalPref;
    hand?: Hand;
  }

  const buildLine = (
    id: string,
    text: string,
    stretches: Record<number, number>,
    notes: DemoNote[],
  ): SheetLine => {
    const shell: SheetLine = { id, text, stretches, notes: [] };
    const layout = buildCharLayout(shell, measure);
    shell.notes = notes.map((n, i) => ({
      id: `${id}-n${i + 1}`,
      midi: n.midi,
      x: layout[n.charIndex].x,
      width: n.width ?? DEFAULT_NOTE_WIDTH,
      accidental: n.accidental ?? 'sharp',
      hand: n.hand ?? 'RH',
    }));
    return shell;
  };

  return {
    id: 'demo',
    title: 'Twinkle, Twinkle (demo)',
    bpm: DEFAULT_BPM,
    lines: [
      buildLine('demo-line-1', 'Twinkle, twinkle', { 6: 40 }, [
        // C4 natural, RH, on "T"
        { midi: 60, charIndex: 0 },
        // A#4 black key, RH, on "n"
        { midi: 70, charIndex: 3, accidental: 'sharp' },
        // G3 natural, LH, on "e"; the note is widened to cover the 40px stretch after it
        { midi: 55, charIndex: 6, width: DEFAULT_NOTE_WIDTH + 40, hand: 'LH' },
      ]),
      buildLine('demo-line-2', 'little star', {}, [
        // F#4 black key, RH, on "l"
        { midi: 66, charIndex: 0, accidental: 'sharp' },
        // E3 natural, LH, on "s"
        { midi: 52, charIndex: 7, hand: 'LH' },
      ]),
    ],
  };
}

// ---- Persistence of UI preferences ------------------------------------------

interface UiPrefs {
  lyricsOpen: boolean;
  dockOpen: boolean;
  dockTab: DockTab;
}

/** Reads the UI preferences. Missing or corrupt values fall back to the first-visit defaults. */
function loadUiPrefs(): UiPrefs {
  const prefs: UiPrefs = { lyricsOpen: true, dockOpen: true, dockTab: 'piano' };
  try {
    const raw = localStorage.getItem(UI_STORAGE_KEY);
    if (!raw) return prefs;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return prefs;
    if (typeof parsed.lyricsOpen === 'boolean') prefs.lyricsOpen = parsed.lyricsOpen;
    if (typeof parsed.dockOpen === 'boolean') prefs.dockOpen = parsed.dockOpen;
    const tab = parsed.dockTab;
    if (tab === 'piano' || tab === 'guitar' || tab === 'lyrics') prefs.dockTab = tab;
  } catch {
    // Corrupt or unavailable storage: keep the defaults.
  }
  return prefs;
}

function loadInitialSong(): SongProject {
  try {
    const raw = localStorage.getItem(SONG_STORAGE_KEY);
    if (raw) {
      const parsed = parseSong(JSON.parse(raw));
      if (parsed) return parsed;
    }
  } catch {
    // Corrupt storage: start from the demo song.
  }
  return createDemoSong();
}

const initialUi = loadUiPrefs();

// ---- Store ------------------------------------------------------------------

class SongStore {
  song = $state<SongProject>(loadInitialSong());
  /** Increments on every change so sheet lanes can repaint after edits made outside them. */
  revision = $state(0);
  undoCount = $state(0);
  activeOctave = $state(DEFAULT_OCTAVE);
  /** Hand for new notes. Auto assigns by pitch (SPEC-v3 §6.2); RH and LH fix it (SPEC-v3 §8.3). */
  handMode = $state<HandAssignMode>('auto');
  /** Notes selected on one sheet line. The lane inspector and the piano follow the selection (SPEC-v3 §8.2, §8.3). */
  selectedLineId = $state<string | null>(null);
  selectedNoteIds = $state<string[]>([]);
  /** The last selected note: the one the piano highlights and the inspector edits. */
  selectedNoteId = $state<string | null>(null);
  /** Sheet x of the last press on a lane grid, where a paste lands. Null until the first press. */
  private pasteX: number | null = null;
  activeAccidental = $state<AccidentalPref>('sharp');
  /** Rhythmic snap for move, resize and placement (SPEC-v3 §5.1). Default 1/4 = 20px sixteenth grid. */
  snapDivision = $state<SnapDivision>('1/4');
  activeLineId = $state<string | null>(null);
  playing = $state(false);
  playhead = $state<PlayheadState | null>(null);
  lyricsOpen = $state(initialUi.lyricsOpen);
  /** Floating studio dock (SPEC-v3 §8.1): open or minimized, and the visible tab. */
  dockOpen = $state(initialUi.dockOpen);
  dockTab = $state<DockTab>(initialUi.dockTab);
  notice = $state<string | null>(null);

  private undoStack: UndoEntry[] = [];
  private pending: UndoSnapshot | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private measurer: TextMeasurer | null = null;
  private playbackHandle: PlaybackHandle | null = null;
  /** Identifies the current playback, so a stopped playback's late callbacks cannot touch a newer one. */
  private playToken = 0;

  constructor() {
    this.activeLineId = this.song.lines[0]?.id ?? null;
  }

  // ---- Reads ----------------------------------------------------------------

  get lines(): SheetLine[] {
    return this.song.lines;
  }

  get lyricsText(): string {
    return this.song.lines.map((l) => l.text).join('\n');
  }

  get activeLineIndex(): number {
    if (this.activeLineId === null) return 0;
    return Math.max(0, this.indexOfLine(this.activeLineId));
  }

  get canUndo(): boolean {
    return this.undoCount > 0;
  }

  indexOfLine(id: string): number {
    return this.song.lines.findIndex((l) => l.id === id);
  }

  findLine(id: string): SheetLine | undefined {
    return this.song.lines.find((l) => l.id === id);
  }

  // ---- Sheet lane host ------------------------------------------------------

  /**
   * Builds the controller host for one lane. getLine returns the live line by id, so the
   * lane keeps working after lyric edits reorder or replace the array. A lane whose line
   * has been removed gets a detached stand-in, so its last gesture cannot throw.
   */
  lineHost(lineId: string, containerWidth: () => number): LaneHost {
    const detached: SheetLine = { id: lineId, text: '', stretches: {}, notes: [] };
    return {
      getLine: () => this.findLine(lineId) ?? detached,
      getContainerWidth: containerWidth,
      getActiveOctave: () => this.activeOctave,
      getForcedHand: () => (this.handMode === 'auto' ? null : this.handMode),
      getActiveAccidental: () => this.activeAccidental,
      getSnapDivision: () => this.snapDivision,
      beginEdit: () => this.beginEdit(),
      endEdit: (changed) => this.endEdit(changed),
      onChange: () => this.markDirty(),
      getSelectedIds: () => (this.selectedLineId === lineId ? this.selectedNoteIds : []),
      setSelectedIds: (ids) => this.setSelectedNotes(lineId, ids),
      onPointerX: (x) => {
        this.pasteX = x;
      },
    };
  }

  // ---- Song edits -----------------------------------------------------------

  setTitle(title: string): void {
    this.song.title = title;
    this.markDirty();
  }

  setBpm(value: number): void {
    if (!Number.isFinite(value)) return;
    this.song.bpm = clampBpm(value);
    this.markDirty();
  }

  /**
   * Lyric editor sync: one line per "\n"-separated row. Lines keep their id, notes and
   * stretches when their index still exists (§9). Stretches past the new text are dropped.
   */
  setLyrics(text: string): void {
    const rows = text.split(/\r?\n/);
    const previous = this.song.lines;
    const lines: SheetLine[] = rows.map((rowText, index) => {
      const existing = previous[index];
      if (!existing) {
        return { id: newId('line-'), text: rowText, stretches: {}, notes: [] };
      }
      // Stretches follow their words through the edit (SPEC-v3 §4.1); unchanged text keeps them as they are.
      if (existing.text !== rowText) {
        existing.stretches = remapStretches(existing.text, existing.stretches, rowText);
        existing.text = rowText;
      }
      return existing;
    });
    this.song.lines = lines;
    if (this.activeLineId === null || this.indexOfLine(this.activeLineId) < 0) {
      this.activeLineId = lines[0].id;
    }
    this.markDirty();
  }

  setActiveLine(id: string): void {
    if (this.indexOfLine(id) >= 0) this.activeLineId = id;
  }

  /**
   * Appends a lyric line (empty unless `text` is given) and makes it active. One undo step:
   * Ctrl+Z removes the line again.
   */
  addLine(text = ''): SheetLine {
    const line: SheetLine = { id: newId('line-'), text, stretches: {}, notes: [] };
    this.beginEdit();
    this.song.lines.push(line);
    this.activeLineId = line.id;
    this.endEdit(true, line.id);
    return line;
  }

  /**
   * Deletes one note and cleans up its lyric stretch (SPEC-v3 §4.2). One undo step.
   * Returns false when the line or the note does not exist.
   */
  deleteNote(lineId: string, noteId: string): boolean {
    const line = this.findLine(lineId);
    if (!line) return false;
    this.beginEdit();
    const removed = removeNoteWithStretchCleanup(line, noteId, this.measureText());
    this.endEdit(removed);
    return removed;
  }

  /**
   * Clears every lyric stretch on a line. A gap a note pushed open with Ctrl+Resize also moves the
   * notes after it back by its width, so they line up with the lyric again; gaps made by dragging
   * or aligning the lyric moved no notes, so they only close. Notes lose their stretch ownership.
   * One undo step. Returns false when the line has no stretches.
   */
  resetLineStretches(lineId: string): boolean {
    const line = this.findLine(lineId);
    if (!line) return false;
    // Largest index first. A gap's position depends only on the gaps before it, so working from
    // the end keeps the earlier gaps' positions valid while each one is removed.
    const anchors = Object.keys(line.stretches).map(Number).sort((a, b) => b - a);
    if (anchors.length === 0) return false;

    this.beginEdit();
    const measure = this.measureText();
    const owned = new Set(line.notes.map((n) => n.stretchAnchor).filter((a): a is number => a !== undefined));
    for (const anchor of anchors) {
      const removedPx = line.stretches[anchor] ?? 0;
      const entry = buildCharLayout(line, measure)[anchor];
      delete line.stretches[anchor];
      if (!entry || removedPx <= 0 || !owned.has(anchor)) continue;
      const cutoffX = entry.x + entry.width;
      for (const note of line.notes) {
        if (note.x >= cutoffX - DOWNSTREAM_TOLERANCE) note.x = Math.max(CONTENT_X, note.x - removedPx);
      }
    }
    for (const note of line.notes) delete note.stretchAnchor;
    this.endEdit(true);
    return true;
  }

  /**
   * Starts each word (or hyphen syllable) of the line's lyric at the next melody note, left to
   * right. Notes do not move: every gap is recomputed from the note positions, and no note owns a
   * gap afterwards. One undo step. Returns false when nothing changes.
   */
  alignLyricToNotes(lineId: string): boolean {
    const line = this.findLine(lineId);
    if (!line || line.text.trim() === '' || line.notes.length === 0) return false;
    const next = alignSegmentsToTargets(line.text, melodyOnsets(line.notes), this.measureText());
    if (sameStretches(next, line.stretches)) return false;

    this.beginEdit();
    line.stretches = next;
    for (const note of line.notes) delete note.stretchAnchor;
    this.endEdit(true);
    return true;
  }

  /** Lazily created measurer, using the same lyric font as the sheet so note positions match. */
  private measureText(): TextMeasurer {
    if (this.measurer === null) {
      const ctx = document.createElement('canvas').getContext('2d');
      if (!ctx) throw new Error('Keyline: 2D canvas context is unavailable');
      this.measurer = createLyricMeasurer(ctx);
    }
    return this.measurer;
  }

  toggleLyrics(): void {
    this.lyricsOpen = !this.lyricsOpen;
    this.saveUi();
  }

  toggleDock(): void {
    this.dockOpen = !this.dockOpen;
    this.saveUi();
  }

  setDockTab(tab: DockTab): void {
    this.dockTab = tab;
    this.saveUi();
  }

  /** Opens the studio dock on one of its tabs (the toolbar's Tab button uses this). */
  openDockTab(tab: DockTab): void {
    this.dockOpen = true;
    this.dockTab = tab;
    this.saveUi();
  }

  /**
   * Inserts converted tab notes (SPEC-v2 B.2). 'append' adds them after the notes of the active
   * line. 'newLine' creates a new lyric line for them. Each is one undo step.
   */
  insertNotes(
    specs: Array<Omit<NoteSpan, 'id'>>,
    mode: 'append' | 'newLine',
    labelText?: string,
    lyric?: { text: string; stretches: Record<number, number> },
  ): void {
    if (specs.length === 0) return;
    const minX = specs.reduce((min, s) => Math.min(min, s.x), Number.POSITIVE_INFINITY);

    if (mode === 'append') {
      const target = this.findLine(this.activeLineId ?? '') ?? this.song.lines[0];
      if (!target) return;
      const baseX =
        target.notes.length > 0
          ? target.notes.reduce((max, n) => Math.max(max, n.x + n.width), 0) + 20
          : CONTENT_X;

      this.beginEdit();
      for (const s of specs) {
        target.notes.push({
          id: newId('n-'),
          midi: clampMidi(s.midi),
          x: baseX + (s.x - minX),
          width: Math.max(MIN_NOTE_WIDTH, s.width),
          accidental: s.accidental,
          hand: s.hand,
          ...(s.chord ? { chord: s.chord } : {}),
        });
      }
      this.endEdit(true);
      return;
    }

    const line: SheetLine = {
      id: newId('line-'),
      text: lyric?.text ?? labelText ?? 'Guitar tab',
      stretches: lyric ? { ...lyric.stretches } : {},
      notes: specs.map((s) => ({
        id: newId('n-'),
        midi: clampMidi(s.midi),
        x: CONTENT_X + (s.x - minX),
        width: Math.max(MIN_NOTE_WIDTH, s.width),
        accidental: s.accidental,
        hand: s.hand,
        ...(s.chord ? { chord: s.chord } : {}),
      })),
    };
    this.beginEdit();
    this.song.lines.push(line);
    this.activeLineId = line.id;
    this.endEdit(true, line.id);
  }

  /**
   * Places one note from the piano keyboard (SPEC-v3 §8.2) on the active line: on the snap grid
   * after the last note, or over the last note when `stack` is true. One undo step.
   */
  placeNote(midi: number, stack: boolean): boolean {
    const line = this.findLine(this.activeLineId ?? '') ?? this.song.lines[0];
    if (!line) return false;
    const division = this.snapDivision;
    const last = line.notes.reduce<NoteSpan | null>(
      (best, n) => (best === null || n.x + n.width > best.x + best.width ? n : best),
      null,
    );
    let x = CONTENT_X;
    if (last !== null) {
      x = stack ? last.x : snapX(last.x + last.width + PIANO_PLACE_GAP_PX, division);
    }
    this.beginEdit();
    line.notes.push({
      id: newId('n-'),
      midi: clampMidi(midi),
      x,
      width: snapWidth(DEFAULT_NOTE_WIDTH, division),
      accidental: this.activeAccidental,
      hand: this.handForNewNote(line, clampMidi(midi), x),
    });
    this.endEdit(true);
    return true;
  }

  setActiveOctave(octave: number): void {
    if (Number.isFinite(octave)) this.activeOctave = clampOctave(octave);
  }

  setHandMode(mode: HandAssignMode): void {
    this.handMode = mode;
  }

  /** Hand for a note about to be added to `line`. In Auto the notes already there keep their hands. */
  private handForNewNote(line: SheetLine, midi: number, x: number): Hand {
    if (this.handMode !== 'auto') return this.handMode;
    const context = line.notes.map((n) => ({ midi: n.midi, x: n.x, fixed: n.hand }));
    return assignHands([...context, { midi, x }])[context.length];
  }

  /**
   * Reassigns the hands of a line (SPEC-v4 §3.2). With two or more of its notes selected only those
   * change, and the others count as fixed context. One undo step. Returns false when nothing changes.
   */
  autoHands(lineId: string): boolean {
    const line = this.findLine(lineId);
    if (!line || line.notes.length === 0) return false;
    const picked = this.selectedLineId === lineId && this.selectedNoteIds.length > 1 ? this.selectedNoteIds : null;
    const hands = assignHands(
      line.notes.map((n) => ({
        midi: n.midi,
        x: n.x,
        ...(picked && !picked.includes(n.id) ? { fixed: n.hand } : {}),
      })),
    );
    if (line.notes.every((n, i) => n.hand === hands[i])) return false;

    this.beginEdit();
    line.notes.forEach((note, i) => {
      note.hand = hands[i];
    });
    this.endEdit(true);
    return true;
  }

  /**
   * Replaces the selection. Notes are selected on one line at a time, so selecting on another line
   * replaces it. An empty list clears the selection, but only when this line owns it.
   */
  setSelectedNotes(lineId: string, ids: readonly string[]): void {
    if (ids.length > 0) {
      this.selectedLineId = lineId;
      this.selectedNoteIds = [...ids];
      this.selectedNoteId = ids[ids.length - 1];
    } else if (this.selectedLineId === lineId) {
      this.selectedLineId = null;
      this.selectedNoteIds = [];
      this.selectedNoteId = null;
    }
  }

  /** Selects every note on the active line (Ctrl+A). Returns false when there is nothing to select. */
  selectAllNotes(): boolean {
    const line = this.findLine(this.activeLineId ?? '') ?? this.song.lines[0];
    if (!line || line.notes.length === 0) return false;
    this.setSelectedNotes(line.id, line.notes.map((n) => n.id));
    return true;
  }

  /** Copies the selected notes to the note clipboard (Ctrl+C). Returns false when nothing is selected. */
  copySelectedNotes(): boolean {
    const line = this.findLine(this.selectedLineId ?? '');
    if (!line || this.selectedNoteIds.length === 0) return false;
    const picked = line.notes.filter((n) => this.selectedNoteIds.includes(n.id));
    if (picked.length === 0) return false;
    const origin = picked.reduce((min, n) => Math.min(min, n.x), Number.POSITIVE_INFINITY);
    noteClipboard = picked
      .map((n) => ({
        dx: n.x - origin,
        midi: n.midi,
        width: n.width,
        accidental: n.accidental,
        hand: n.hand,
        ...(n.chord ? { chord: n.chord } : {}),
      }))
      .sort((a, b) => a.dx - b.dx);
    return true;
  }

  /**
   * Pastes the clipboard notes onto the active line (Ctrl+V). The block starts at the last grid
   * press when there is one, otherwise after the last note. The pasted notes become the selection.
   * One undo step.
   */
  pasteNotes(): boolean {
    if (noteClipboard.length === 0) return false;
    const target = this.findLine(this.activeLineId ?? '') ?? this.song.lines[0];
    if (!target) return false;

    const division = this.snapDivision;
    let base = CONTENT_X;
    if (this.pasteX !== null) {
      base = snapX(this.pasteX, division, false);
    } else if (target.notes.length > 0) {
      const right = target.notes.reduce((max, n) => Math.max(max, n.x + n.width), 0);
      base = snapX(right + PIANO_PLACE_GAP_PX, division, false);
    }

    const created: NoteSpan[] = noteClipboard.map((c) => ({
      id: newId('n-'),
      midi: clampMidi(c.midi),
      x: Math.max(CONTENT_X, base + c.dx),
      width: Math.max(MIN_NOTE_WIDTH, c.width),
      accidental: c.accidental,
      hand: c.hand,
      ...(c.chord ? { chord: c.chord } : {}),
    }));

    this.beginEdit();
    target.notes.push(...created);
    this.endEdit(true);
    this.setSelectedNotes(target.id, created.map((n) => n.id));
    return true;
  }

  setSnapDivision(division: SnapDivision): void {
    this.snapDivision = division;
  }

  setActiveAccidental(accidental: AccidentalPref): void {
    this.activeAccidental = accidental;
  }

  // ---- Undo -----------------------------------------------------------------

  private snapshot(): UndoSnapshot {
    const plain = $state.snapshot(this.song.lines) as SheetLine[];
    const out: UndoSnapshot = {};
    for (const line of plain) {
      out[line.id] = { notes: line.notes, stretches: line.stretches };
    }
    return out;
  }

  /** Opens an undo step; the state before the change is kept until endEdit. */
  beginEdit(): void {
    if (this.pending === null) this.pending = this.snapshot();
  }

  /**
   * Closes the undo step. A step with no change is discarded. `addedLineId` names a line the step
   * created, so that undo can remove it.
   */
  endEdit(changed: boolean, addedLineId?: string): void {
    const before = this.pending;
    this.pending = null;
    if (!before || !changed) return;
    this.undoStack.push({ states: before, addedLineId });
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    this.undoCount = this.undoStack.length;
    this.markDirty();
  }

  /**
   * Restores notes, stretches and lines from the most recent undo step. Returns false when there
   * is nothing to undo.
   */
  undo(): boolean {
    if (this.pending !== null) return false;
    const entry = this.undoStack.pop();
    if (!entry) return false;

    if (entry.addedLineId !== undefined) {
      const index = this.indexOfLine(entry.addedLineId);
      if (index >= 0) this.song.lines.splice(index, 1);
      if (this.activeLineId === entry.addedLineId) this.activeLineId = this.song.lines[0]?.id ?? null;
    }
    for (const line of this.song.lines) {
      const saved = entry.states[line.id];
      if (!saved) continue;
      line.notes = saved.notes;
      line.stretches = { ...saved.stretches };
    }
    this.undoCount = this.undoStack.length;
    this.markDirty();
    return true;
  }

  // ---- JSON import / export -------------------------------------------------

  exportJson(): string {
    return JSON.stringify($state.snapshot(this.song), null, 2);
  }

  exportFilename(): string {
    const slug = this.song.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return `${slug || 'keyline-song'}.keyline.json`;
  }

  /** Replaces the song with a validated copy of `text`. Returns false and sets `notice` on failure. */
  importJson(text: string): boolean {
    let parsed: SongProject | null = null;
    try {
      parsed = parseSong(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (!parsed) {
      this.notice = 'That file is not a valid Keyline song.';
      return false;
    }
    this.song = parsed;
    this.activeLineId = parsed.lines[0].id;
    this.undoStack = [];
    this.undoCount = 0;
    this.notice = null;
    this.markDirty();
    return true;
  }

  // ---- Playback -------------------------------------------------------------

  /** Plays from the line at `startIndex` to the end of the song. */
  playFrom(startIndex: number): void {
    const start = Math.max(0, startIndex);
    this.play(this.song.lines.slice(start), start);
  }

  /** Plays a single line on its own. */
  playLine(lineId: string): void {
    const index = this.indexOfLine(lineId);
    if (index < 0) return;
    this.play([this.song.lines[index]], index);
  }

  /** Stops any playback in progress and clears the playhead. */
  stopPlayback(): void {
    this.playToken++;
    this.playbackHandle?.stop();
    this.playbackHandle = null;
    this.endPlayback();
  }

  /** `offset` maps a frame's index within `lines` back to the song's line index. */
  private play(lines: SheetLine[], offset: number): void {
    this.stopPlayback();
    if (lines.length === 0) return;

    void resumeAudio();
    this.beginPlayback();
    const token = this.playToken;
    let ended = false;
    const handle = startPlayback(lines, {
      bpm: this.song.bpm,
      onFrame: (frame) => {
        if (token !== this.playToken) return;
        this.setPlayhead({ lineIndex: frame.lineIndex + offset, playheadX: frame.playheadX });
      },
      onEnd: () => {
        if (token !== this.playToken) return;
        ended = true;
        this.playbackHandle = null;
        this.endPlayback();
      },
    });
    if (!ended && token === this.playToken) this.playbackHandle = handle;
  }

  beginPlayback(): void {
    this.playing = true;
  }

  setPlayhead(position: PlayheadState): void {
    this.playhead = position;
  }

  endPlayback(): void {
    this.playing = false;
    this.playhead = null;
  }

  // ---- Persistence ----------------------------------------------------------

  /** Records a change: repaints lanes and schedules a debounced save. */
  markDirty(): void {
    this.revision++;
    if (this.persistTimer !== undefined) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this.save(), PERSIST_DELAY_MS);
  }

  /** Saves now and cancels the pending debounced save. */
  flush(): void {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.save();
  }

  private save(): void {
    this.persistTimer = undefined;
    try {
      localStorage.setItem(SONG_STORAGE_KEY, JSON.stringify($state.snapshot(this.song)));
    } catch {
      this.notice = 'Could not save to browser storage. Export the song to keep a copy.';
    }
  }

  private saveUi(): void {
    const prefs: UiPrefs = { lyricsOpen: this.lyricsOpen, dockOpen: this.dockOpen, dockTab: this.dockTab };
    try {
      localStorage.setItem(UI_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // Preference only; losing it is harmless.
    }
  }

  /** Flushes pending saves when the page is hidden or closed. Returns the detach function. */
  attachPersistence(): () => void {
    const onHide = () => this.flush();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') this.flush();
    };
    window.addEventListener('pagehide', onHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', onHide);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }
}

export const store = new SongStore();
