// Keyline — Practice mode logic: steps, the Simple arrangement, hand filter, loop and keyboard range
// (SPEC-v4 §2, §4). Pure module: no DOM or Svelte imports. Nothing here mutates the song.

import { CHORD_TYPES, detectChord } from './chords';
import { assignFingers } from './fingering';
import { CONTENT_X, buildCharLayout, lyricSegments, segmentSpan, type TextMeasurer } from './layout';
import { MIDI_MAX, MIDI_MIN, clamp, midiLabel, pitchClassFromMidi } from './music';
import type { AccidentalPref, Hand, NoteSpan, SheetLine } from './types';

export type HandFilter = 'both' | Hand;
export type Arrangement = 'written' | 'simple';

/** Notes whose x differs by at most this many px from a step's first note belong to that step. */
export const STEP_TOLERANCE = 4;

export interface PracticeNote {
  midi: number;
  hand: Hand;
  width: number;
  accidental: AccidentalPref;
  /** Suggested finger, 1 (thumb) to 5; absent when the hand cannot be fingered. */
  finger?: number;
}

/** A lyric word (or hyphen syllable) as character indices [start, end) of the line's text. */
export interface WordRange {
  start: number;
  end: number;
}

export interface Step {
  lineIndex: number;
  /** x of the step's leftmost note. */
  x: number;
  notes: PracticeNote[];
  chord: string | null;
  /** The lyric word at or before x, or null before the first word. */
  word: WordRange | null;
}

export function buildSteps(lines: readonly SheetLine[], measure: TextMeasurer): Step[] {
  const steps: Step[] = [];
  lines.forEach((line, lineIndex) => {
    if (line.notes.length === 0) return;
    const sorted = [...line.notes].sort((a, b) => a.x - b.x || a.midi - b.midi);
    const layout = buildCharLayout(line, measure);
    const words = lyricSegments(line.text);

    let group: NoteSpan[] = [];
    const flush = (): void => {
      if (group.length === 0) return;
      const x = group[0].x;
      let word: WordRange | null = null;
      for (const segment of words) {
        if (segmentSpan(segment, layout).x <= x + STEP_TOLERANCE) word = segment;
      }
      steps.push({
        lineIndex,
        x,
        notes: group
          .map(({ midi, hand, width, accidental }) => ({ midi, hand, width, accidental }))
          .sort((a, b) => a.midi - b.midi),
        chord: chordName(group),
        word,
      });
      group = [];
    };
    for (const note of sorted) {
      if (group.length > 0 && note.x - group[0].x > STEP_TOLERANCE) flush();
      group.push(note);
    }
    flush();
  });
  return steps;
}

/** The chord a stack carries, else one detected from 3 or more pitch classes. */
function chordName(notes: readonly NoteSpan[]): string | null {
  const stored = notes.find((n) => n.chord)?.chord;
  if (stored) return stored;
  if (new Set(notes.map((n) => pitchClassFromMidi(n.midi))).size < 3) return null;
  const bass = notes.reduce((a, b) => (b.midi < a.midi ? b : a));
  return detectChord(notes.map((n) => n.midi), bass.accidental);
}

// ---- Simple arrangement (§2.2) ----------------------------------------------

const NATURAL_PITCH: Readonly<Record<string, number>> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const CHORD_NAME = /^([A-G])([#b]?)([^/]*)(?:\/([A-G])([#b]?))?$/;

/** Left-hand bass range E2..D#3. */
const BASS_LOW = 40;
/** Right-hand chord range G3..C5. */
const RH_LOW = 55;
const RH_HIGH = 72;
/** The first right-hand chord is in root position with its root nearest C4. */
const FIRST_ROOT = 60;

export interface ChordTones {
  /** Chord tones as pitch classes, root first. */
  pitchClasses: number[];
  bass: number;
}

function pitchClassOf(letter: string, sign: string): number {
  return (NATURAL_PITCH[letter] + (sign === '#' ? 1 : sign === 'b' ? 11 : 0)) % 12;
}

/** Reads a chord name such as `Gm` or `C/G`; null when the quality is unknown. */
export function parseChord(name: string): ChordTones | null {
  const match = CHORD_NAME.exec(name.trim());
  if (!match) return null;
  const [, letter, sign, suffix, bassLetter, bassSign] = match;
  const type = CHORD_TYPES.find((t) => t.suffix === suffix);
  if (!type) return null;
  const root = pitchClassOf(letter, sign);
  return {
    pitchClasses: type.intervals.map((i) => (root + i) % 12),
    bass: bassLetter ? pitchClassOf(bassLetter, bassSign) : root,
  };
}

/** Every close-position voicing (all inversions) of the pitch classes that fits in G3..C5. */
function closeVoicings(pitchClasses: readonly number[]): number[][] {
  const ascending = [...pitchClasses].sort((a, b) => a - b);
  const out: number[][] = [];
  for (let lowest = RH_LOW; lowest <= RH_HIGH; lowest++) {
    const at = ascending.indexOf(lowest % 12);
    if (at < 0) continue;
    const voicing = [lowest];
    for (let i = 1; i < ascending.length; i++) {
      const previous = voicing[i - 1];
      voicing.push(previous + ((ascending[(at + i) % ascending.length] - (previous % 12) + 12) % 12));
    }
    if (voicing[voicing.length - 1] <= RH_HIGH) out.push(voicing);
  }
  return out;
}

/** Semitones the hand travels: voice by voice, or to the nearest note when the sizes differ. */
export function voicingDistance(from: readonly number[], to: readonly number[]): number {
  if (from.length === to.length) return to.reduce((sum, midi, i) => sum + Math.abs(midi - from[i]), 0);
  const nearest = (midi: number, set: readonly number[]) => Math.min(...set.map((m) => Math.abs(m - midi)));
  const total =
    to.reduce((sum, m) => sum + nearest(m, from), 0) + from.reduce((sum, m) => sum + nearest(m, to), 0);
  return total / 2;
}

function chooseVoicing(chord: ChordTones, previous: readonly number[] | null): number[] | null {
  const root = chord.pitchClasses[0];
  const cost = (v: number[]): number => {
    if (previous) return voicingDistance(previous, v);
    // Root position before inversions, then the root nearest C4.
    return (v[0] % 12 === root ? 0 : 100) + Math.abs(v[0] - FIRST_ROOT);
  };
  let best: number[] | null = null;
  for (const voicing of closeVoicings(chord.pitchClasses)) {
    if (best === null || cost(voicing) < cost(best)) best = voicing;
  }
  return best;
}

/**
 * Simple arrangement: steps with a known chord of 3 or more pitch classes become bass in the left
 * hand plus a close-position chord in the right. Every other step stays as written.
 */
export function simplify(steps: readonly Step[]): Step[] {
  let previous: number[] | null = null;
  return steps.map((step) => {
    const chord = step.chord ? parseChord(step.chord) : null;
    if (!chord || chord.pitchClasses.length < 3) return step;
    const voicing = chooseVoicing(chord, previous);
    if (!voicing) return step;
    previous = voicing;

    const width = Math.max(...step.notes.map((n) => n.width));
    // Spell each key as the song does; a flat chord name decides for tones the song does not have.
    const fallback: AccidentalPref = /^.b|\/.b/.test(step.chord ?? '') ? 'flat' : 'sharp';
    const note = (midi: number, hand: Hand): PracticeNote => ({
      midi,
      hand,
      width,
      accidental: step.notes.find((n) => n.midi % 12 === midi % 12)?.accidental ?? fallback,
    });
    const bass = BASS_LOW + ((chord.bass - (BASS_LOW % 12) + 12) % 12);
    return { ...step, notes: [note(bass, 'LH'), ...voicing.map((midi) => note(midi, 'RH'))] };
  });
}

// ---- Finger numbers (§4) ----------------------------------------------------

/** Where each line starts when the lines follow each other, as in editor playback. */
function lineStarts(lineWidths: readonly number[]): number[] {
  let cursor = 0;
  return lineWidths.map((width) => {
    const start = cursor;
    cursor += width;
    return start;
  });
}

/**
 * The steps with a finger on every note that can have one, each hand worked out over the whole
 * arrangement. `lineWidths` holds each song line's width in px.
 */
export function addFingers(steps: readonly Step[], lineWidths: readonly number[]): Step[] {
  const starts = lineStarts(lineWidths);
  const out = steps.map((step) => ({ ...step, notes: step.notes.map((n) => ({ ...n })) }));
  for (const hand of ['RH', 'LH'] as const) {
    const played = out
      .map((step) => ({ x: starts[step.lineIndex] + step.x - CONTENT_X, notes: notesFor(step, hand) }))
      .filter((onset) => onset.notes.length > 0);
    // Two notes on one key are one press.
    const onsets = played.map(({ x, notes }) => ({ x, midis: [...new Set(notes.map((n) => n.midi))] }));
    assignFingers(onsets, hand).forEach((fingers, i) => {
      if (!fingers) return;
      for (const note of played[i].notes) note.finger = fingers[onsets[i].midis.indexOf(note.midi)];
    });
  }
  return out;
}

// ---- Hand filter and loop (§2.3) --------------------------------------------

export function notesFor(step: Step, hand: HandFilter): PracticeNote[] {
  return hand === 'both' ? step.notes : step.notes.filter((n) => n.hand === hand);
}

/** Indices of the steps that have something to play with this filter. */
export function visibleSteps(steps: readonly Step[], hand: HandFilter): number[] {
  const out: number[] = [];
  steps.forEach((step, i) => {
    if (notesFor(step, hand).length > 0) out.push(i);
  });
  return out;
}

/**
 * The visible steps inside the loop, or null without a loop. An unset end is open, and ends given
 * the wrong way round are swapped. A range with nothing visible counts as no loop.
 */
export function loopSteps(visible: readonly number[], start: number | null, end: number | null): number[] | null {
  if (start === null && end === null) return null;
  let low = start ?? 0;
  let high = end ?? Number.MAX_SAFE_INTEGER;
  if (low > high) [low, high] = [high, low];
  const inside = visible.filter((i) => i >= low && i <= high);
  return inside.length > 0 ? inside : null;
}

/** The step after `current`; with a loop it wraps to the start, without one it stays at the end. */
export function nextStep(visible: readonly number[], loop: readonly number[] | null, current: number): number {
  const order = loop ?? visible;
  return order.find((i) => i > current) ?? (loop ? loop[0] : current);
}

export function previousStep(visible: readonly number[], loop: readonly number[] | null, current: number): number {
  const order = loop ?? visible;
  return [...order].reverse().find((i) => i < current) ?? (loop ? loop[loop.length - 1] : current);
}

// ---- Keyboard and labels ----------------------------------------------------

const MIN_OCTAVES = 3;

/** C..B octaves covering every note of the arrangement, at least three, inside the piano's 21..108. */
export function keyboardRange(steps: readonly Step[]): { low: number; high: number } {
  const midis = steps.flatMap((s) => s.notes.map((n) => n.midi));
  if (midis.length === 0) midis.push(48, 83);
  const floor = Math.floor(MIDI_MIN / 12);
  const ceiling = Math.floor(MIDI_MAX / 12);
  let first = Math.floor(Math.min(...midis) / 12);
  let last = Math.floor(Math.max(...midis) / 12);
  for (let above = true; last - first + 1 < MIN_OCTAVES; above = !above) {
    if ((above && last < ceiling) || first <= floor) last++;
    else first--;
  }
  return { low: clamp(first * 12, MIDI_MIN, MIDI_MAX), high: clamp(last * 12 + 11, MIDI_MIN, MIDI_MAX) };
}

/** The chord name, or the note names when the step has none. */
export function stepTitle(step: Step, hand: HandFilter = 'both'): string {
  return step.chord ?? notesFor(step, hand).map((n) => midiLabel(n.midi, n.accidental)).join(' ');
}

// ---- Play section timing ------------------------------------------------

export interface Section {
  line: SheetLine;
  /** Length of the section in px. */
  width: number;
  /** Start of each step, in px from the section start, in the order of `indices`. */
  offsets: number[];
}

/**
 * Lays the chosen steps on one timeline with the rhythm they have in the editor: lines follow each
 * other, and a step left out by the hand filter keeps its time as a rest.
 * `lineWidths` holds each song line's width in px, as editor playback uses it.
 */
export function buildSection(
  steps: readonly Step[],
  indices: readonly number[],
  hand: HandFilter,
  lineWidths: readonly number[],
): Section {
  const starts = lineStarts(lineWidths);
  const at = (i: number) => starts[steps[i].lineIndex] + steps[i].x - CONTENT_X;
  const origin = indices.length > 0 ? at(indices[0]) : 0;

  const offsets: number[] = [];
  const notes: SheetLine['notes'] = [];
  let width = 0;
  indices.forEach((index) => {
    const offset = at(index) - origin;
    offsets.push(offset);
    notesFor(steps[index], hand).forEach((n, i) => {
      notes.push({ ...n, id: `practice-${index}-${i}`, x: CONTENT_X + offset });
      width = Math.max(width, offset + n.width);
    });
  });
  return { line: { id: 'practice', text: '', stretches: {}, notes }, width, offsets };
}
