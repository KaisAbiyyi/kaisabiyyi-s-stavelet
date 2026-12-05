// Keyline — Svelte 5 rune store: song state, undo, persistence, JSON import/export, demo song (SPEC.md §5, §9).

import { CONTENT_X, DEFAULT_NOTE_WIDTH, MIN_NOTE_WIDTH, buildCharLayout, createLyricMeasurer } from './layout';
import { clamp, clampMidi } from './music';
import type { LaneHost } from './canvas/controller';
import type { AccidentalPref, Hand, NoteSpan, SheetLine, SnapDivision, SongProject } from './types';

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
  const { id, midi, x, width, accidental, hand } = raw;
  if (typeof id !== 'string' || !isFiniteNumber(midi) || !isFiniteNumber(x) || !isFiniteNumber(width)) return null;
  return {
    id,
    midi: clampMidi(midi),
    x: Math.max(CONTENT_X, x),
    width: Math.max(MIN_NOTE_WIDTH, width),
    accidental: accidental === 'flat' ? 'flat' : 'sharp',
    hand: hand === 'LH' ? 'LH' : 'RH',
  };
}

function parseLine(raw: unknown): SheetLine | null {
  if (!isRecord(raw)) return null;
  const { id, text, stretches, notes } = raw;
  if (typeof id !== 'string' || typeof text !== 'string') return null;

  const cleanStretches: Record<number, number> = {};
  if (isRecord(stretches)) {
    for (const [key, value] of Object.entries(stretches)) {
      const index = Number(key);
      if (Number.isInteger(index) && index >= 0 && index < text.length && isFiniteNumber(value) && value > 0) {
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
        // G4 natural, LH, on "e"; the note is widened to cover the 40px stretch after it
        { midi: 67, charIndex: 6, width: DEFAULT_NOTE_WIDTH + 40, hand: 'LH' },
      ]),
      buildLine('demo-line-2', 'little star', {}, [
        // F#4 black key, RH, on "l"
        { midi: 66, charIndex: 0, accidental: 'sharp' },
        // E4 natural, LH, on "s"
        { midi: 64, charIndex: 7, hand: 'LH' },
      ]),
    ],
  };
}

// ---- Persistence of UI preferences ------------------------------------------

function loadLyricsOpen(): boolean {
  try {
    const raw = localStorage.getItem(UI_STORAGE_KEY);
    if (!raw) return true;
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && typeof parsed.lyricsOpen === 'boolean') return parsed.lyricsOpen;
  } catch {
    // Corrupt or unavailable storage: fall through to the first-visit default.
  }
  return true;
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

// ---- Store ------------------------------------------------------------------

class SongStore {
  song = $state<SongProject>(loadInitialSong());
  /** Increments on every change so sheet lanes can repaint after edits made outside them. */
  revision = $state(0);
  undoCount = $state(0);
  activeOctave = $state(DEFAULT_OCTAVE);
  activeHand = $state<Hand>('RH');
  activeAccidental = $state<AccidentalPref>('sharp');
  /** Rhythmic snap step for move, resize and placement (SPEC-v3 §5.1). Default 1/4 = 20px sixteenth grid. */
  activeSnap = $state<SnapDivision>('1/4');
  activeLineId = $state<string | null>(null);
  playing = $state(false);
  playhead = $state<PlayheadState | null>(null);
  lyricsOpen = $state(loadLyricsOpen());
  notice = $state<string | null>(null);
  converterOpen = $state(false);

  private undoStack: UndoSnapshot[] = [];
  private pending: UndoSnapshot | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;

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
      getActiveHand: () => this.activeHand,
      getActiveAccidental: () => this.activeAccidental,
      getSnapDivision: () => this.activeSnap,
      beginEdit: () => this.beginEdit(),
      endEdit: (changed) => this.endEdit(changed),
      onChange: () => this.markDirty(),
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
      existing.text = rowText;
      for (const key of Object.keys(existing.stretches)) {
        if (Number(key) >= rowText.length) delete existing.stretches[Number(key)];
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

  toggleLyrics(): void {
    this.lyricsOpen = !this.lyricsOpen;
    this.saveUi();
  }

  toggleConverter(): void {
    this.converterOpen = !this.converterOpen;
  }

  /**
   * Inserts converted tab notes (SPEC-v2 B.2). 'append' adds them after the notes of the active
   * line as one undo step. 'newLine' creates a new lyric line for them; that step is not undoable.
   */
  insertNotes(specs: Array<Omit<NoteSpan, 'id'>>, mode: 'append' | 'newLine', labelText?: string): void {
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
        });
      }
      this.endEdit(true);
      return;
    }

    const line: SheetLine = {
      id: newId('line-'),
      text: labelText ?? 'Guitar tab',
      stretches: {},
      notes: specs.map((s) => ({
        id: newId('n-'),
        midi: clampMidi(s.midi),
        x: CONTENT_X + (s.x - minX),
        width: Math.max(MIN_NOTE_WIDTH, s.width),
        accidental: s.accidental,
        hand: s.hand,
      })),
    };
    this.song.lines.push(line);
    this.activeLineId = line.id;
    this.markDirty();
  }

  setActiveOctave(octave: number): void {
    if (Number.isFinite(octave)) this.activeOctave = clampOctave(octave);
  }

  setActiveHand(hand: Hand): void {
    this.activeHand = hand;
  }

  setActiveSnap(division: SnapDivision): void {
    this.activeSnap = division;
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

  /** Closes the undo step. A step with no change is discarded. */
  endEdit(changed: boolean): void {
    const before = this.pending;
    this.pending = null;
    if (!before || !changed) return;
    this.undoStack.push(before);
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    this.undoCount = this.undoStack.length;
    this.markDirty();
  }

  /** Restores notes and stretches from the most recent undo step. Returns false when there is nothing to undo. */
  undo(): boolean {
    if (this.pending !== null) return false;
    const snap = this.undoStack.pop();
    if (!snap) return false;
    for (const line of this.song.lines) {
      const saved = snap[line.id];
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

  // ---- Playback state -------------------------------------------------------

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
    try {
      localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({ lyricsOpen: this.lyricsOpen }));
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
