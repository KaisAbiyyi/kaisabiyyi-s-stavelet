// Keyline — guitar tab to piano conversion: tunings, shorthand notation, ASCII tab parsing (SPEC-v2 B.1).
// Pure module: no DOM or Svelte imports.

import {
  STRETCH_CLEAR_THRESHOLD,
  CONTENT_X,
  DEFAULT_NOTE_WIDTH,
  LEAD_GAP_KEY,
  MIN_NOTE_WIDTH,
  type TextMeasurer,
} from './layout';
import { clamp, clampMidi, midiLabel, pitchClassFromMidi } from './music';
import { applyAutoHands } from './ergonomics';
import { detectChord } from './chords';
import type { AccidentalPref, Hand, NoteSpan } from './types';

// ---- Tunings (B.1.1, B.1.2) -------------------------------------------------

/** Open string MIDI values, Low-to-High: [S6, S5, S4, S3, S2, S1]. */
export type TuningStrings = readonly [number, number, number, number, number, number];

export interface GuitarTuning {
  id: string;
  name: string;
  /** Open string MIDI values from String 6 (lowest) to String 1 (highest). */
  strings: TuningStrings;
}

export const GUITAR_TUNINGS: readonly GuitarTuning[] = [
  { id: 'standard', name: 'Standard (E A D G B E)', strings: [40, 45, 50, 55, 59, 64] },
  { id: 'drop-d', name: 'Drop D (D A D G B E)', strings: [38, 45, 50, 55, 59, 64] },
  { id: 'eb-std', name: 'Eb Standard (Half-Step Down)', strings: [39, 44, 49, 54, 58, 63] },
  { id: 'd-std', name: 'D Standard (Full-Step Down)', strings: [38, 43, 48, 53, 57, 62] },
  { id: 'drop-c', name: 'Drop C (C G C F A D)', strings: [36, 43, 48, 53, 57, 62] },
  { id: 'drop-b', name: 'Drop B (B F# B E G# C#)', strings: [35, 42, 47, 52, 56, 61] },
  { id: 'dadgad', name: 'DADGAD', strings: [38, 45, 50, 55, 57, 62] },
  { id: 'open-g', name: 'Open G (D G D G B D)', strings: [38, 43, 50, 55, 59, 62] },
];

/** Notes below Middle C (C4 = 60) use the left hand; C4 and above use the right hand. */
const HAND_SPLIT_MIDI = 60;
const MAX_CAPO = 12;

/** Fretboard range (SPEC-v3 §7.3). */
export const MIN_FRET = 0;
export const MAX_FRET = 24;

export function isValidFret(fret: number): boolean {
  return Number.isInteger(fret) && fret >= MIN_FRET && fret <= MAX_FRET;
}

/** Standard fretboard inlay markers: one dot, a double dot, or none (SPEC-v3 §7.3). */
export type InlayKind = 'single' | 'double' | null;

const SINGLE_INLAY_FRETS: ReadonlySet<number> = new Set([3, 5, 7, 9, 15, 17, 19, 21]);
const DOUBLE_INLAY_FRETS: ReadonlySet<number> = new Set([12, 24]);

export function inlayKind(fret: number): InlayKind {
  if (SINGLE_INLAY_FRETS.has(fret)) return 'single';
  if (DOUBLE_INLAY_FRETS.has(fret)) return 'double';
  return null;
}

export function handForMidi(midi: number): Hand {
  return midi < HAND_SPLIT_MIDI ? 'LH' : 'RH';
}

/** stringNumber 6 is the lowest string, stored at index 0 of the tuning tuple. */
export function openMidiForString(tuning: TuningStrings, stringNumber: number): number {
  return tuning[6 - stringNumber];
}

export interface TuningNoteLabels {
  /** Index 0 is the lowest string (String 6), matching the tuning tuple. */
  lowToHigh: string[];
  /** Top-to-bottom visual order of a tab: the thinnest string first. */
  highToLow: string[];
}

/** Note names of the open strings, e.g. `E2 A2 D3 G3 B3 E4` for standard tuning (SPEC-v3 §7.1). */
export function tuningNoteLabels(tuning: TuningStrings, accidental: AccidentalPref = 'sharp'): TuningNoteLabels {
  const lowToHigh = tuning.map((midi) => midiLabel(midi, accidental));
  return { lowToHigh, highToLow: [...lowToHigh].reverse() };
}

/** Concert-pitch MIDI for a fret, clamped to the piano range 21..108 (B.1.1). */
export function fretToMidi(
  tuning: TuningStrings,
  stringNumber: number,
  fret: number,
  capo = 0,
  octaveShift = 0,
): number {
  return clampMidi(openMidiForString(tuning, stringNumber) + capo + fret + octaveShift * 12);
}

// ---- Quick shorthand (B.1.3) -----------------------------------------------

/** `s1:12`, `6:8`, `3-5`. */
const STRING_INDEX_TOKEN = /^[sS]?([1-6])[:-](\d{1,2})$/;
/** `E8`, `e8`, `F#3`, `bb5`: the digits are the fret, not an octave. */
const NOTE_NAME_TOKEN = /^([A-Ga-g])([#b]?)(\d{1,2})$/;
/** `E 8` is one token; the spaced form is only normalized when it is the whole input. */
const SPACED_PAIR = /^([A-Ga-g][#b]?)\s+(\d{1,2})$/;

const LETTER_PITCH_CLASS: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

function pitchClassOfName(letter: string, accidental: string): number {
  const base = LETTER_PITCH_CLASS[letter.toUpperCase()];
  const shift = accidental === '#' ? 1 : accidental === 'b' ? -1 : 0;
  return (((base + shift) % 12) + 12) % 12;
}

export interface QuickAlternative {
  stringNumber: number;
  fret: number;
  midi: number;
  hand: Hand;
}

export interface QuickMatch extends QuickAlternative {
  token: string;
  alternatives: QuickAlternative[];
}

export interface QuickParseResult {
  matches: QuickMatch[];
  invalidTokens: string[];
}

/**
 * Parses shorthand such as `"E8 A5 6:8"`. A note name matches every string tuned to that
 * pitch class. Lowercase picks the highest matching string as primary, uppercase the lowest;
 * the other matches are listed as alternatives.
 */
export function parseQuickNotation(
  input: string,
  tuning: TuningStrings,
  capo = 0,
  octaveShift = 0,
): QuickParseResult {
  const trimmed = input.trim();
  const tokens = SPACED_PAIR.test(trimmed)
    ? [trimmed.replace(/\s+/, '')]
    : trimmed.split(/[\s,]+/).filter((t) => t !== '');

  const matches: QuickMatch[] = [];
  const invalidTokens: string[] = [];
  for (const token of tokens) {
    const match = parseQuickToken(token, tuning, capo, octaveShift);
    if (match) matches.push(match);
    else invalidTokens.push(token);
  }
  return { matches, invalidTokens };
}

function parseQuickToken(
  token: string,
  tuning: TuningStrings,
  capo: number,
  octaveShift: number,
): QuickMatch | null {
  const indexed = STRING_INDEX_TOKEN.exec(token);
  if (indexed) {
    const stringNumber = Number(indexed[1]);
    const fret = Number(indexed[2]);
    if (fret > MAX_FRET) return null;
    const midi = fretToMidi(tuning, stringNumber, fret, capo, octaveShift);
    return { token, stringNumber, fret, midi, hand: handForMidi(midi), alternatives: [] };
  }

  const named = NOTE_NAME_TOKEN.exec(token);
  if (!named) return null;
  const [, letter, accidental, digits] = named;
  const fret = Number(digits);
  if (fret > MAX_FRET) return null;

  const pitchClass = pitchClassOfName(letter, accidental);
  // Candidates in ascending stringNumber order: index 0 is the highest-pitched string.
  const candidates: QuickAlternative[] = [];
  for (let stringNumber = 1; stringNumber <= 6; stringNumber++) {
    if (pitchClassFromMidi(openMidiForString(tuning, stringNumber)) !== pitchClass) continue;
    const midi = fretToMidi(tuning, stringNumber, fret, capo, octaveShift);
    candidates.push({ stringNumber, fret, midi, hand: handForMidi(midi) });
  }
  if (candidates.length === 0) return null;

  const isLowercase = letter === letter.toLowerCase();
  const primaryIndex = isLowercase ? 0 : candidates.length - 1;
  const primary = candidates[primaryIndex];
  const alternatives = candidates.filter((_, i) => i !== primaryIndex);
  return {
    token,
    stringNumber: primary.stringNumber,
    fret: primary.fret,
    midi: primary.midi,
    hand: primary.hand,
    alternatives,
  };
}

// ---- ASCII tab (B.1.4) ------------------------------------------------------

export interface TabParseOptions {
  tuning: TuningStrings;
  /** 0..12 */
  capo: number;
  /** -1 | 0 | 1 */
  octaveShift: number;
  /** Default 16, range 8..32. */
  pxPerCol: number;
  noteWidth: number;
  handMode: 'auto' | 'RH' | 'LH';
  accidental: AccidentalPref;
  /**
   * true (default): notes in one tab column sound together as a chord stack.
   * false: they are spread across their column and sound one after another, low string first.
   */
  chordStack?: boolean;
  /**
   * Lyric lines under the tab. Line k is aligned to tab block k, character by character: a word's
   * first letter sits at the tab column it is written over.
   */
  lyrics?: string;
}

export interface ParsedTabNote {
  midi: number;
  /** Already includes the CONTENT_X offset. */
  x: number;
  width: number;
  hand: Hand;
  accidental: AccidentalPref;
  stringNumber: number;
  fret: number;
  col: number;
  /** Chord name of this note's column, when the column is a recognised chord. */
  chord?: string;
}

/** A column that holds two or more notes, with the chord name detected from them. */
export interface TabChord {
  /** Left edge of the column in sheet px (includes CONTENT_X). */
  x: number;
  /** Detected name, or null when the notes do not match a known chord. */
  name: string | null;
}

/** A lyric word and the sheet x of its first letter (includes CONTENT_X). */
export interface LyricWord {
  text: string;
  x: number;
}

export interface TabParseResult {
  notes: ParsedTabNote[];
  blockCount: number;
  warning: string | null;
  chords: TabChord[];
  lyricWords: LyricWord[];
}

export const DEFAULT_TAB_OPTIONS: TabParseOptions = {
  tuning: GUITAR_TUNINGS[0].strings,
  capo: 0,
  octaveShift: 0,
  pxPerCol: 16,
  noteWidth: DEFAULT_NOTE_WIDTH,
  handMode: 'auto',
  accidental: 'sharp',
  chordStack: true,
  lyrics: '',
};

const TAB_BLOCK_LINES = 6;
/** Columns of blank space inserted between stacked 6-line blocks. */
const TAB_BLOCK_GAP_COLS = 3;
const MIN_PX_PER_COL = 8;
const MAX_PX_PER_COL = 32;

/** A tab line has at least four dashes, or a bar after an optional string label. */
const TAB_BAR_LINE = /^\s*(?:[A-Ga-g][#b]?\s*)?\|.*[-0-9]/;
const LABEL_AND_BAR = /^\s*[A-Ga-g][#b]?\s*\|/;
const BARE_BAR = /^\s*\|/;

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isTabLine(line: string): boolean {
  let dashes = 0;
  for (const ch of line) {
    if (ch === '-') dashes++;
  }
  return dashes >= 4 || TAB_BAR_LINE.test(line);
}

/** Removes a leading string label and bar, so that columns start after the bar. */
function stripTabLabel(line: string): string {
  const match = LABEL_AND_BAR.exec(line) ?? BARE_BAR.exec(line);
  return match ? line.slice(match[0].length) : line;
}

/** Groups contiguous tab lines into 6-line blocks. Leftover lines are counted, not parsed. */
function findTabBlocks(lines: readonly string[]): { blocks: string[][]; leftoverLines: number } {
  const blocks: string[][] = [];
  let leftoverLines = 0;
  let run: string[] = [];

  const closeRun = (): void => {
    const full = Math.floor(run.length / TAB_BLOCK_LINES) * TAB_BLOCK_LINES;
    for (let i = 0; i < full; i += TAB_BLOCK_LINES) {
      blocks.push(run.slice(i, i + TAB_BLOCK_LINES));
    }
    leftoverLines += run.length - full;
    run = [];
  };

  for (const line of lines) {
    if (isTabLine(line)) run.push(line);
    else closeRun();
  }
  closeRun();
  return { blocks, leftoverLines };
}

interface TabCell {
  col: number;
  stringNumber: number;
  fret: number;
}

/** Reads frets from one stripped line. Two digits form one fret when the value is 24 or less. */
function scanTabLine(line: string, stringNumber: number, offset: number, out: TabCell[]): void {
  let col = 0;
  while (col < line.length) {
    const ch = line.charAt(col);
    if (!isDigit(ch)) {
      col++;
      continue;
    }
    const twoDigits = isDigit(line.charAt(col + 1)) ? parseInt(line.slice(col, col + 2), 10) : Number.NaN;
    if (Number.isFinite(twoDigits) && twoDigits <= MAX_FRET) {
      out.push({ col: offset + col, stringNumber, fret: twoDigits });
      col += 2;
    } else {
      out.push({ col: offset + col, stringNumber, fret: Number(ch) });
      col += 1;
    }
  }
}

/**
 * Runs applyAutoHands on each tab column separately: notes in one column sound together and form
 * a chord, while columns are sequential. Grouping the whole block would merge every column, because
 * neighbouring columns overlap horizontally at the default note width.
 */
export function assignAutoHands(notes: ParsedTabNote[]): void {
  const byColumn = new Map<number, ParsedTabNote[]>();
  for (const note of notes) {
    const group = byColumn.get(note.col);
    if (group) group.push(note);
    else byColumn.set(note.col, [note]);
  }
  for (const group of byColumn.values()) {
    const spans: NoteSpan[] = group.map((note, i) => ({
      id: String(i),
      midi: note.midi,
      x: note.x,
      width: note.width,
      accidental: note.accidental,
      hand: note.hand,
    }));
    applyAutoHands(spans);
    group.forEach((note, i) => {
      note.hand = spans[i].hand;
    });
  }
}

/**
 * Parses 6-line ASCII tab blocks. Line 0 is string 1 (highest) and line 5 is string 6 (lowest).
 * Blocks are placed side by side with a 3-column gap, and x positions are pixel-scaled from the
 * leftmost column. Also detects the chord of every column with two or more notes, and places the
 * lyric words under their columns.
 */
export function parseAsciiTab(text: string, options: TabParseOptions): TabParseResult {
  const capo = Math.round(clamp(options.capo, 0, MAX_CAPO));
  const octaveShift = Math.round(clamp(options.octaveShift, -1, 1));
  const pxPerCol = clamp(options.pxPerCol, MIN_PX_PER_COL, MAX_PX_PER_COL);
  const noteWidth = Math.max(MIN_NOTE_WIDTH, options.noteWidth);
  const chordStack = options.chordStack ?? true;
  const lyricLines = (options.lyrics ?? '').split(/\r?\n/);

  const { blocks, leftoverLines } = findTabBlocks(text.split(/\r?\n/));

  const cells: TabCell[] = [];
  const blockLayouts: Array<{ offset: number; prefix: number }> = [];
  let offset = 0;
  for (const block of blocks) {
    const stripped = block.map(stripTabLabel);
    for (let i = 0; i < TAB_BLOCK_LINES; i++) {
      scanTabLine(stripped[i], i + 1, offset, cells);
    }
    // Characters before the bar: a lyric line aligned to the raw tab starts this many columns earlier.
    blockLayouts.push({ offset, prefix: block[0].length - stripped[0].length });
    const blockWidth = stripped.reduce((max, s) => Math.max(max, s.length), 0);
    offset += blockWidth + TAB_BLOCK_GAP_COLS;
  }

  // Lyric words use the same column numbers, so they count toward the leftmost column too.
  const lyricHits: Array<{ text: string; col: number }> = [];
  blocks.forEach((_, b) => {
    const line = lyricLines[b];
    if (line === undefined) return;
    const { offset: blockOffset, prefix } = blockLayouts[b];
    const word = /\S+/g;
    let match: RegExpExecArray | null;
    while ((match = word.exec(line)) !== null) {
      lyricHits.push({ text: match[0], col: blockOffset + Math.max(0, match.index - prefix) });
    }
  });

  let minCol = Number.POSITIVE_INFINITY;
  for (const cell of cells) minCol = Math.min(minCol, cell.col);
  for (const hit of lyricHits) minCol = Math.min(minCol, hit.col);
  if (!Number.isFinite(minCol)) minCol = 0;

  const xOfCol = (col: number): number => CONTENT_X + (col - minCol) * pxPerCol;

  const notes: ParsedTabNote[] = cells.map((cell) => {
    const midi = fretToMidi(options.tuning, cell.stringNumber, cell.fret, capo, octaveShift);
    return {
      midi,
      x: xOfCol(cell.col),
      width: noteWidth,
      hand: options.handMode === 'auto' ? handForMidi(midi) : options.handMode,
      accidental: options.accidental,
      stringNumber: cell.stringNumber,
      fret: cell.fret,
      col: cell.col,
    };
  });

  const byColumn = new Map<number, ParsedTabNote[]>();
  for (const note of notes) {
    const group = byColumn.get(note.col);
    if (group) group.push(note);
    else byColumn.set(note.col, [note]);
  }

  // Without chord stacking, the notes of one column are spread across it, low string first.
  if (!chordStack) {
    for (const group of byColumn.values()) {
      if (group.length < 2) continue;
      group.sort((a, b) => b.stringNumber - a.stringNumber);
      const step = pxPerCol / group.length;
      group.forEach((note, i) => {
        note.x = xOfCol(note.col) + i * step;
      });
    }
  }

  notes.sort((a, b) => a.x - b.x || a.midi - b.midi);
  if (options.handMode === 'auto') assignAutoHands(notes);

  const chords: TabChord[] = [];
  for (const [col, group] of byColumn) {
    if (group.length < 2) continue;
    const name = detectChord(group.map((n) => n.midi), options.accidental);
    chords.push({ x: xOfCol(col), name });
    if (name === null) continue;
    // A stack shares one x, so every note carries the name. Spread notes would repeat the label
    // at each x, so only the leftmost one carries it.
    const carriers = chordStack ? group : [group.reduce((a, b) => (b.x < a.x ? b : a))];
    for (const note of carriers) note.chord = name;
  }
  chords.sort((a, b) => a.x - b.x);

  const lyricWords: LyricWord[] = lyricHits.map((hit) => ({ text: hit.text, x: xOfCol(hit.col) }));

  let warning: string | null = null;
  if (blocks.length === 0) {
    if (text.trim() !== '') warning = 'Paste a 6-line guitar tab block (e, B, G, D, A, E).';
  } else if (leftoverLines > 0) {
    warning = `${leftoverLines} tab line(s) did not form a complete 6-line block and were ignored.`;
  }

  return { notes, blockCount: blocks.length, warning, chords, lyricWords };
}

// ---- Lyric alignment ----------------------------------------------------------

export interface LyricAlignment {
  /** The lyric as one line: the words separated by single spaces. */
  text: string;
  /** Gap in px after each character index, in the format SheetLine.stretches uses. */
  stretches: Record<number, number>;
  /** Words that could not reach their column, because the text before them is already wider. */
  misaligned: number;
}

/**
 * Turns words with target x positions into one lyric line plus stretches (SPEC-v3 §4). Each word
 * starts where its column is: a gap before it is filled by a stretch after the preceding space, so
 * the lyric stretches across empty columns the way Ctrl+Resize does. Notes do not move.
 */
export function alignLyricWords(words: readonly LyricWord[], measure: TextMeasurer): LyricAlignment {
  let text = '';
  const starts: Array<{ index: number; x: number }> = [];
  words.forEach((word, k) => {
    if (k > 0) text += ' ';
    starts.push({ index: text.length, x: word.x });
    text += word.text;
  });

  const stretches: Record<number, number> = {};
  let misaligned = 0;
  let next = 0;
  let x = CONTENT_X;
  for (let i = 0; i < text.length; i++) {
    const start = starts[next];
    if (start && start.index === i) {
      next++;
      if (start.x < x - STRETCH_CLEAR_THRESHOLD) {
        misaligned++;
      } else if (start.x - x > STRETCH_CLEAR_THRESHOLD) {
        // The first word's gap is the line's lead gap (LEAD_GAP_KEY = -1); later words use the space before them.
        const key = i > 0 ? i - 1 : LEAD_GAP_KEY;
        stretches[key] = (stretches[key] ?? 0) + (start.x - x);
        x = start.x;
      }
    }
    x += measure(text.charAt(i)) + (stretches[i] ?? 0);
  }
  return { text, stretches, misaligned };
}
