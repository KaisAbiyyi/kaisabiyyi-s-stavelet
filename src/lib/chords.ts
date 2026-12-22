// Keyline — automatic chord naming for a set of simultaneous notes. Pure module: no DOM or Svelte imports.

import { pitchClassFromMidi, pitchClassLabel } from './music';
import type { AccidentalPref, NoteSpan } from './types';

interface ChordType {
  /** Appended to the root name, e.g. `m` for C minor. */
  suffix: string;
  /** Semitones above the root, root included. */
  intervals: readonly number[];
  /** A template that may drop its fifth (guitar voicings often do). */
  fifthOptional: boolean;
}

/** Chord qualities the detector knows. Order matters only for ties; the first exact match wins. */
export const CHORD_TYPES: readonly ChordType[] = [
  { suffix: '', intervals: [0, 4, 7], fifthOptional: true },
  { suffix: 'm', intervals: [0, 3, 7], fifthOptional: true },
  { suffix: '7', intervals: [0, 4, 7, 10], fifthOptional: true },
  { suffix: 'maj7', intervals: [0, 4, 7, 11], fifthOptional: true },
  { suffix: 'm7', intervals: [0, 3, 7, 10], fifthOptional: true },
  { suffix: '6', intervals: [0, 4, 7, 9], fifthOptional: true },
  { suffix: 'm6', intervals: [0, 3, 7, 9], fifthOptional: true },
  { suffix: 'sus2', intervals: [0, 2, 7], fifthOptional: false },
  { suffix: 'sus4', intervals: [0, 5, 7], fifthOptional: false },
  { suffix: 'dim', intervals: [0, 3, 6], fifthOptional: false },
  { suffix: 'm7b5', intervals: [0, 3, 6, 10], fifthOptional: false },
  { suffix: 'dim7', intervals: [0, 3, 6, 9], fifthOptional: false },
  { suffix: 'aug', intervals: [0, 4, 8], fifthOptional: false },
  { suffix: '5', intervals: [0, 7], fifthOptional: false },
];

/** Fifth semitones, the interval a voicing may drop. */
const FIFTH = 7;

/**
 * Names the chord formed by the given notes, e.g. `Gm`, `C7`, `F#dim`, or `C/G` when the lowest
 * note is not the root. Returns null when the notes do not match a known chord. Single notes and
 * unisons are not chords.
 */
export function detectChord(midis: readonly number[], accidental: AccidentalPref = 'sharp'): string | null {
  if (midis.length === 0) return null;
  const sorted = [...midis].sort((a, b) => a - b);
  const bassPc = pitchClassFromMidi(sorted[0]);
  const pcs = [...new Set(sorted.map((m) => pitchClassFromMidi(m)))];
  if (pcs.length < 2) return null;

  // Candidate roots: the bass first, so an inverted chord keeps its bass-line name when both fit.
  const roots = [bassPc, ...pcs.filter((pc) => pc !== bassPc)];

  let best: { score: number; name: string } | null = null;
  for (const root of roots) {
    const relative = new Set(pcs.map((pc) => (pc - root + 12) % 12));
    for (const type of CHORD_TYPES) {
      const score = matchScore(relative, type);
      if (score === null) continue;
      if (best === null || score < best.score) {
        const bassSuffix = root === bassPc ? '' : `/${pitchClassLabel(bassPc, accidental)}`;
        best = { score, name: `${pitchClassLabel(root, accidental)}${type.suffix}${bassSuffix}` };
      }
    }
  }
  return best?.name ?? null;
}

/**
 * One label per chord position on a lane: the chord names carried by notes, de-duplicated by x
 * (a stack of notes shares one x and one label), sorted left to right.
 */
export function chordLabelsForNotes(notes: readonly Pick<NoteSpan, 'x' | 'chord'>[]): Array<{ x: number; name: string }> {
  const byX = new Map<number, string>();
  for (const note of notes) {
    if (!note.chord) continue;
    const key = Math.round(note.x);
    if (!byX.has(key)) byX.set(key, note.chord);
  }
  return [...byX.entries()].map(([x, name]) => ({ x, name })).sort((a, b) => a.x - b.x);
}

/**
 * 0 for an exact match of the chord tones, 1 when the fifth is missing from a voicing that may
 * drop it, null when the notes do not fit the template. Extra tones (a note outside the chord)
 * never match.
 */
function matchScore(relative: ReadonlySet<number>, type: ChordType): number | null {
  const template = new Set(type.intervals);
  for (const interval of relative) {
    if (!template.has(interval)) return null;
  }
  const missing = [...template].filter((interval) => !relative.has(interval));
  if (missing.length === 0) return 0;
  if (missing.length === 1 && missing[0] === FIFTH && type.fifthOptional) return 1;
  return null;
}
