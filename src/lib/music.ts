// Keyline — 7-row grid, magnetic border snapping, MIDI range and labels (SPEC.md §6.1, §6.2).

import type { AccidentalPref, PitchSlot } from './types';

// ---- Grid constants (§6.1) -------------------------------------------------

export const ROW_COUNT = 7;
export const ROW_HEIGHT = 28;
/** Total 7-row grid height in px (196). */
export const GRID_HEIGHT = ROW_COUNT * ROW_HEIGHT;
/** Magnetic zone (fraction of a row) near valid black-key borders. */
export const SNAP_RATIO = 0.22;
/** Rows whose bottom border carries a black key (C|C#, D|D#, F|F#, G|G#, A|A#). */
export const SHARP_AFTER_ROWS: ReadonlySet<number> = new Set([0, 1, 3, 4, 5]);
/** Pitch class of each natural row, top (C) to bottom (B). */
export const NATURAL_PC: readonly number[] = [0, 2, 4, 5, 7, 9, 11];

// ---- MIDI range (§6.2) -----------------------------------------------------

export const MIDI_MIN = 21; // A0
export const MIDI_MAX = 108; // C8
/** Fallback used when a non-finite MIDI value is passed to clampMidi. */
const MIDI_FALLBACK = 60; // C4

const BLACK_PCS: ReadonlySet<number> = new Set([1, 3, 6, 8, 10]);

const SHARP_LABELS: readonly string[] = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_LABELS: readonly string[] = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Rounds to an integer and clamps to 21..108. Infinities clamp to the nearest bound;
 * NaN (no pitch at all) falls back to C4.
 */
export function clampMidi(midi: number): number {
  if (Number.isNaN(midi)) return MIDI_FALLBACK;
  return clamp(Math.round(midi), MIDI_MIN, MIDI_MAX);
}

/** MIDI formula from §6.2: midi = (octave + 1) * 12 + pitchClass. */
export function midiFromOctave(octave: number, pitchClass: number): number {
  return (octave + 1) * 12 + pitchClass;
}

export function octaveFromMidi(midi: number): number {
  return Math.floor(midi / 12) - 1;
}

export function pitchClassFromMidi(midi: number): number {
  return midi % 12;
}

export function isBlackPitchClass(pitchClass: number): boolean {
  return BLACK_PCS.has(pitchClass);
}

export function isBlackKey(midi: number): boolean {
  return isBlackPitchClass(pitchClassFromMidi(midi));
}

/** Valid octave range for a pitch class (§6.2). */
export function octaveBounds(pitchClass: number): { min: number; max: number } {
  if (pitchClass === 0) return { min: 1, max: 8 }; // C1..C8
  if (pitchClass >= 9) return { min: 0, max: 7 }; // A0..B7
  return { min: 1, max: 7 }; // C#1..G#7
}

export function clampOctave(pitchClass: number, octave: number): number {
  const { min, max } = octaveBounds(pitchClass);
  return clamp(octave, min, max);
}

/**
 * Shifts a note by whole octaves (wheel / arrow keys), clamped to the valid
 * octave range for its pitch class and to 21..108.
 */
export function shiftOctave(midi: number, delta: number): number {
  const pc = pitchClassFromMidi(midi);
  const octave = clampOctave(pc, octaveFromMidi(midi) + delta);
  return clampMidi(midiFromOctave(octave, pc));
}

/** Keeps the octave and changes the pitch class (body drag), clamping the octave if needed. */
export function withPitchClass(midi: number, pitchClass: number): number {
  const octave = clampOctave(pitchClass, octaveFromMidi(midi));
  return clampMidi(midiFromOctave(octave, pitchClass));
}

/** MIDI for a grid slot at the given active octave (new-note placement). */
export function midiForSlot(slot: Pick<PitchSlot, 'pitchClass'>, octave: number): number {
  const pc = slot.pitchClass;
  return clampMidi(midiFromOctave(clampOctave(pc, octave), pc));
}

// ---- Labels ----------------------------------------------------------------

/** Pitch-class name. Natural notes ignore the accidental preference. */
export function pitchClassLabel(pitchClass: number, accidental: AccidentalPref = 'sharp'): string {
  const table = accidental === 'flat' ? FLAT_LABELS : SHARP_LABELS;
  return table[pitchClass];
}

/** Note label such as `C#4` or `Bb2` (sharp/flat per accidental) or `A0`. */
export function midiLabel(midi: number, accidental: AccidentalPref = 'sharp'): string {
  const pc = pitchClassFromMidi(midi);
  return `${pitchClassLabel(pc, accidental)}${octaveFromMidi(midi)}`;
}

// ---- Grid mapping ----------------------------------------------------------

/**
 * Maps a local Y coordinate inside the 196px grid to a pitch slot (§6.1).
 * Black keys snap to the border between two rows when the pointer is within
 * SNAP_RATIO of that border.
 */
export function yToPitchSlot(localY: number): PitchSlot {
  const y = clamp(Number.isFinite(localY) ? localY : 0, 0, GRID_HEIGHT - 0.01);
  const rawRow = Math.floor(y / ROW_HEIGHT);
  const frac = (y % ROW_HEIGHT) / ROW_HEIGHT;

  if (frac >= 1 - SNAP_RATIO && SHARP_AFTER_ROWS.has(rawRow)) {
    return {
      pitchClass: NATURAL_PC[rawRow] + 1,
      isBlack: true,
      centerY: (rawRow + 1) * ROW_HEIGHT,
      slotKey: rawRow + 0.5,
    };
  }
  if (frac <= SNAP_RATIO && SHARP_AFTER_ROWS.has(rawRow - 1)) {
    return {
      pitchClass: NATURAL_PC[rawRow - 1] + 1,
      isBlack: true,
      centerY: rawRow * ROW_HEIGHT,
      slotKey: rawRow - 0.5,
    };
  }
  return {
    pitchClass: NATURAL_PC[rawRow],
    isBlack: false,
    centerY: (rawRow + 0.5) * ROW_HEIGHT,
    slotKey: rawRow,
  };
}

/**
 * Inverse of yToPitchSlot for a pitch class: the grid slot (row or border)
 * where that pitch class is drawn.
 */
export function slotForPitchClass(pitchClass: number): { slotKey: number; centerY: number; isBlack: boolean } {
  if (isBlackPitchClass(pitchClass)) {
    const row = NATURAL_PC.indexOf(pitchClass - 1);
    return { slotKey: row + 0.5, centerY: (row + 1) * ROW_HEIGHT, isBlack: true };
  }
  const row = NATURAL_PC.indexOf(pitchClass);
  return { slotKey: row, centerY: (row + 0.5) * ROW_HEIGHT, isBlack: false };
}

/** slotKey of a MIDI note (used for overlap sub-lane grouping). */
export function slotKeyForMidi(midi: number): number {
  return slotForPitchClass(pitchClassFromMidi(midi)).slotKey;
}
