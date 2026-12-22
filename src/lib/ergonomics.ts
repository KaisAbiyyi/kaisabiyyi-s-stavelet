// Keyline — automatic RH/LH assignment (SPEC-v4 §3) and biomechanical playability (SPEC-v3 §6).
// Pure TypeScript: no DOM, no Svelte.

import { MIDI_MAX, MIDI_MIN } from './music';
import type { ChordAssessment, DifficultyLevel, Hand, NoteSpan } from './types';

/** Notes whose x differs from the first note of an onset by this many px or less share that onset. */
const ONSET_TOLERANCE_PX = 4;

// ---- 6.1 Simultaneous cluster grouping -------------------------------------

/**
 * Groups the notes that are pressed together: those that start within ONSET_TOLERANCE_PX of the
 * group's first note (SPEC-v4 §5.3). Widths do not matter. Groups are ordered left to right, and
 * notes inside each group are sorted by x.
 */
export function groupSimultaneousClusters(notes: readonly NoteSpan[]): NoteSpan[][] {
  const sorted = [...notes].sort((a, b) => a.x - b.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const clusters: NoteSpan[][] = [];
  for (const note of sorted) {
    const cluster = clusters[clusters.length - 1];
    if (cluster && note.x - cluster[0].x <= ONSET_TOLERANCE_PX) cluster.push(note);
    else clusters.push([note]);
  }
  return clusters;
}

// ---- Automatic hand assignment (SPEC-v4 §3) --------------------------------
//
// A beam search over the onsets of a passage. An onset's options are the split points of its
// notes sorted by pitch (the lowest ones go to LH), and every option is priced by what each hand
// has to do to get there from where it last played.

/** Partial solutions kept after each onset. */
const BEAM_WIDTH = 32;

const MAX_FINGERS = 5;
/** Semitones a hand covers from one position: an octave. */
const HAND_REACH = 12;
/** Widest stretch still playable (a 10th). */
const MAX_STRETCH = 15;

// Playability. Far larger than everything below, so it is only paid when no split avoids it.
const EXTRA_FINGER_COST = 1000;
const OVER_STRETCH_COST = 500;
const OVER_STRETCH_PER_SEMITONE = 100;
/** Per semitone of a 9th or 10th. */
const WIDE_STRETCH_COST = 8;
/** Per note beyond three: a fourth note is better taken by the other hand when it is free. */
const CROWDED_HAND_COST = 2;
const EASY_FINGERS = 3;

// Continuity.
/** Per semitone the hand has to leave its octave position: the arm moves. The unit of the other costs. */
const SHIFT_COST = 1;
/** Per semitone between the centres of a hand's consecutive notes, so the nearer hand takes a note. */
const TRAVEL_COST = 0.25;
/** Jumps are scaled by REST + URGENCY / dt: half price after a long rest, 2.5x at a 20 px step. */
const MOVE_REST = 0.5;
const MOVE_URGENCY_PX = 40;
const MIN_MOVE_PX = 10;

// Roles and register.
/**
 * For taking a single note from the hand that played the previous onset and could play this one
 * too without moving: a line or a figure does not change hands without a reason.
 */
const HANDOVER_COST = 4;
/** Per semitone the melody hand drops below its latest note for a note the other hand could play. */
const MELODY_DROP_COST = 1;
/** Per semitone a hand plays past where the other hand, silent now, has just been. */
const CROSS_COST = 0.5;
/** A hand counts as "just there" for this long, fading out linearly. */
const CROSS_MEMORY_PX = 160;
/** Per semitone by which the two hands of one onset are closer than a fourth: keeps a compact chord together. */
const CLOSE_SPLIT_COST = 2;
const CLOSE_SPLIT_GAP = 5;
/** Per semitone of LH above G3, or of RH below C4. Weak on purpose: it mostly breaks ties. */
const REGISTER_COST = 0.15;
const LH_COMFORT_TOP = 55;
const RH_COMFORT_BOTTOM = 60;

export interface HandInput {
  midi: number;
  x: number;
  /** A hand that must not change. */
  fixed?: Hand;
}

/** Where one hand is after it last played. */
interface HandState {
  /** Position window: the notes it can reach without moving. */
  low: number;
  high: number;
  /** Outer notes of its last onset. */
  lastLow: number;
  lastHigh: number;
  x: number;
}

interface Path {
  cost: number;
  lh: HandState | null;
  rh: HandState | null;
  /** x of the latest onset. */
  x: number;
  /** Hands of the latest onset, in its pitch order. */
  hands: Hand[];
  previous: Path | null;
}

/**
 * Every split of one onset (notes ascending by pitch). Fixed notes keep their hand; among the
 * results only those with the fewest LH-above-RH pairs survive, so hands cross only when forced.
 * Equal pitches are never split.
 */
function splitOptions(notes: readonly HandInput[]): Hand[][] {
  const options: Array<{ hands: Hand[]; crossings: number }> = [];
  const seen = new Set<string>();
  for (let split = 0; split <= notes.length; split++) {
    if (split > 0 && split < notes.length && notes[split - 1].midi === notes[split].midi) continue;
    const hands = notes.map((note, i): Hand => note.fixed ?? (i < split ? 'LH' : 'RH'));
    const key = hands.join();
    if (seen.has(key)) continue;
    seen.add(key);

    let crossings = 0;
    let rightBelow = Number.POSITIVE_INFINITY;
    for (let i = 0; i < notes.length; i++) {
      if (hands[i] === 'RH') rightBelow = Math.min(rightBelow, notes[i].midi);
      else if (notes[i].midi >= rightBelow) crossings++;
    }
    options.push({ hands, crossings });
  }
  const fewest = options.reduce((min, o) => Math.min(min, o.crossings), Number.POSITIVE_INFINITY);
  return options.filter((o) => o.crossings === fewest).map((o) => o.hands);
}

/** Cost of one hand playing `count` notes spanning low..high at x, coming from `from`. */
function handCost(from: HandState | null, low: number, high: number, count: number, x: number): number {
  const span = high - low;
  let cost = 0;
  if (count > EASY_FINGERS) cost += (count - EASY_FINGERS) * CROWDED_HAND_COST;
  if (count > MAX_FINGERS) cost += (count - MAX_FINGERS) * EXTRA_FINGER_COST;
  if (span > MAX_STRETCH) cost += OVER_STRETCH_COST + (span - MAX_STRETCH) * OVER_STRETCH_PER_SEMITONE;
  else if (span > HAND_REACH) cost += (span - HAND_REACH) * WIDE_STRETCH_COST;
  if (from) {
    const urgency = MOVE_REST + MOVE_URGENCY_PX / Math.max(MIN_MOVE_PX, x - from.x);
    const shift = Math.max(0, Math.max(from.high, high) - Math.min(from.low, low) - HAND_REACH);
    const travel = Math.abs(low + high - from.lastLow - from.lastHigh) / 2;
    cost += urgency * shift * SHIFT_COST + travel * TRAVEL_COST;
  }
  return cost;
}

/** The hand after playing low..high: its window is dragged just far enough to include them. */
function moveHand(from: HandState | null, low: number, high: number, x: number): HandState {
  let windowLow = low;
  let windowHigh = high;
  if (from) {
    if (Math.max(from.high, high) - Math.min(from.low, low) <= HAND_REACH) {
      windowLow = Math.min(from.low, low);
      windowHigh = Math.max(from.high, high);
    } else if (high > from.high) {
      windowLow = Math.min(low, Math.max(from.low, high - HAND_REACH));
    } else {
      windowHigh = Math.max(high, Math.min(from.high, low + HAND_REACH));
    }
  }
  return { low: windowLow, high: windowHigh, lastLow: low, lastHigh: high, x };
}

/** Whether the hand can play low..high from where it is, without moving. */
function reaches(hand: HandState, low: number, high: number): boolean {
  return Math.max(hand.high, high) - Math.min(hand.low, low) <= HAND_REACH;
}

/**
 * The role cost of a lone note going to the hand `taker` while `other` stays silent. `melody` is
 * true when the taker is RH.
 */
function roleCost(
  taker: HandState | null,
  other: HandState,
  midi: number,
  melody: boolean,
  previousX: number,
  x: number,
): number {
  if (!reaches(other, midi, midi)) return 0;
  let cost = 0;
  // A note the taker itself played last is a repeated note going back to its hand, not a handover.
  const repeated = taker !== null && (midi === taker.lastLow || midi === taker.lastHigh);
  if (!repeated && other.x === previousX && taker?.x !== previousX) cost += HANDOVER_COST;
  if (melody && taker) cost += Math.max(0, taker.lastLow - midi) * MELODY_DROP_COST * presence(other, x);
  return cost;
}

/** How strongly a silent hand still occupies its last place: 1 just after playing, 0 after a while. */
function presence(hand: HandState, x: number): number {
  return Math.max(0, 1 - (x - hand.x) / CROSS_MEMORY_PX);
}

function extend(path: Path, notes: readonly HandInput[], hands: Hand[], x: number): Path {
  let cost = path.cost;
  let lhLow = 0;
  let lhHigh = 0;
  let lhCount = 0;
  let rhLow = 0;
  let rhHigh = 0;
  let rhCount = 0;
  let { lh, rh } = path;
  // Notes ascend, so a hand's first note is its lowest and its latest is its highest.
  for (let i = 0; i < notes.length; i++) {
    const { midi } = notes[i];
    if (hands[i] === 'LH') {
      if (lhCount++ === 0) lhLow = midi;
      lhHigh = midi;
      cost += Math.max(0, midi - LH_COMFORT_TOP) * REGISTER_COST;
    } else {
      if (rhCount++ === 0) rhLow = midi;
      rhHigh = midi;
      cost += Math.max(0, RH_COMFORT_BOTTOM - midi) * REGISTER_COST;
    }
  }

  if (lhCount > 0) cost += handCost(lh, lhLow, lhHigh, lhCount, x);
  if (rhCount > 0) cost += handCost(rh, rhLow, rhHigh, rhCount, x);
  if (lhCount > 0 && rhCount > 0) {
    cost += Math.max(0, CLOSE_SPLIT_GAP - Math.max(0, rhLow - lhHigh)) * CLOSE_SPLIT_COST;
  } else if (lhCount > 0 && rh) {
    cost += Math.max(0, lhHigh - rh.lastLow) * CROSS_COST * presence(rh, x);
  } else if (rhCount > 0 && lh) {
    cost += Math.max(0, lh.lastHigh - rhLow) * CROSS_COST * presence(lh, x);
  }

  if (notes.length === 1) {
    if (lhCount === 1 && rh) cost += roleCost(lh, rh, lhLow, false, path.x, x);
    else if (rhCount === 1 && lh) cost += roleCost(rh, lh, rhLow, true, path.x, x);
  }

  if (lhCount > 0) lh = moveHand(lh, lhLow, lhHigh, x);
  if (rhCount > 0) rh = moveHand(rh, rhLow, rhHigh, x);
  return { cost, lh, rh, x, hands, previous: path };
}

function stateKey(hand: HandState | null): string {
  return hand ? `${hand.low},${hand.high},${hand.lastLow},${hand.lastHigh},${hand.x}` : '-';
}

/**
 * RH or LH for every note, chosen for the whole passage at once. Only pitch, x and fixed hands
 * matter; the result is aligned with the input order, and fixed hands come back unchanged.
 */
export function assignHands(notes: readonly HandInput[]): Hand[] {
  // Ties on x and pitch are interchangeable, apart from the fixed hand.
  const order = notes
    .map((_, i) => i)
    .sort((a, b) => notes[a].x - notes[b].x || notes[a].midi - notes[b].midi);

  const onsets: number[][] = [];
  for (const i of order) {
    const onset = onsets[onsets.length - 1];
    if (onset && notes[i].x - notes[onset[0]].x <= ONSET_TOLERANCE_PX) onset.push(i);
    else onsets.push([i]);
  }

  let beam: Path[] = [{ cost: 0, lh: null, rh: null, x: Number.NEGATIVE_INFINITY, hands: [], previous: null }];
  for (const onset of onsets) {
    const x = notes[onset[0]].x;
    // Within an onset the pitch order counts, not the few px between its x positions.
    onset.sort((a, b) => notes[a].midi - notes[b].midi);
    const group = onset.map((i) => notes[i]);
    const options = splitOptions(group);

    // Paths that leave both hands in the same state have the same future: keep the cheapest.
    const next = new Map<string, Path>();
    for (const path of beam) {
      for (const hands of options) {
        const candidate = extend(path, group, hands, x);
        const key = `${stateKey(candidate.lh)}|${stateKey(candidate.rh)}`;
        const best = next.get(key);
        if (!best || candidate.cost < best.cost) next.set(key, candidate);
      }
    }
    beam = [...next.values()].sort((a, b) => a.cost - b.cost).slice(0, BEAM_WIDTH);
  }

  const result: Hand[] = new Array<Hand>(notes.length);
  let path = beam[0];
  for (let i = onsets.length - 1; i >= 0; i--) {
    onsets[i].forEach((noteIndex, k) => {
      result[noteIndex] = path.hands[k];
    });
    path = path.previous as Path;
  }
  return result;
}

// ---- 6.3 Playability analysis ----------------------------------------------

interface ClusterMetrics {
  total: number;
  lhCount: number;
  rhCount: number;
  lhSpan: number;
  rhSpan: number;
}

const BADGES: Record<DifficultyLevel, string> = {
  easy: 'EASY',
  medium: 'MED',
  hard: 'HARD',
  impossible: '! IMPOSSIBLE',
};

function spanOf(notes: readonly NoteSpan[]): number {
  if (notes.length <= 1) return 0;
  let low = Number.POSITIVE_INFINITY;
  let high = Number.NEGATIVE_INFINITY;
  for (const n of notes) {
    low = Math.min(low, n.midi);
    high = Math.max(high, n.midi);
  }
  return high - low;
}

function classify(m: ClusterMetrics): { level: DifficultyLevel; reason: string } {
  // Impossible rules use the spec's own wording (SPEC-v3 §6.3).
  if (m.total > 10) {
    return { level: 'impossible', reason: 'Lebih dari 10 nada bersamaan — melebihi 10 jari manusia' };
  }
  if (m.lhCount > 5 || m.rhCount > 5) {
    return { level: 'impossible', reason: 'Satu tangan butuh lebih dari 5 jari sekaligus' };
  }
  if (m.lhSpan > 15 || m.rhSpan > 15) {
    return {
      level: 'impossible',
      reason: 'Jangkauan satu tangan > 15 semitone (lebih dari 10th) — mustahil ditekan bersamaan',
    };
  }

  if (m.total >= 7) return { level: 'hard', reason: '7 or more notes sound together' };
  if (m.lhCount >= 4 || m.rhCount >= 4) return { level: 'hard', reason: '4 or more fingers on one hand' };
  if (m.lhSpan >= 13 || m.rhSpan >= 13) {
    return { level: 'hard', reason: 'Hand stretch of 13+ semitones (9th to 10th)' };
  }

  if (m.total >= 4) return { level: 'medium', reason: '4 notes sound together' };
  if (m.lhSpan >= 9 || m.rhSpan >= 9) {
    return { level: 'medium', reason: 'Hand stretch of 9 to 12 semitones (6th to octave)' };
  }

  return { level: 'easy', reason: '2 or 3 notes within comfortable reach' };
}

/**
 * Playability of every simultaneous cluster (SPEC-v3 §6.3). Uses each note's current `hand`.
 * Emits an assessment for clusters of two or more notes, and for single notes outside the
 * piano range (A0–C8), which are reported as impossible. Results are ordered left to right.
 */
export function analyzeLinePlayability(notes: readonly NoteSpan[]): ChordAssessment[] {
  const out: ChordAssessment[] = [];

  for (const cluster of groupSimultaneousClusters(notes)) {
    const metrics = metricsOf(cluster);
    if (cluster.length === 1) {
      const midi = cluster[0].midi;
      if (midi >= MIDI_MIN && midi <= MIDI_MAX) continue;
      out.push(buildAssessment(cluster, metrics, 'impossible', 'Outside the piano range (A0 to C8)'));
      continue;
    }

    const { level, reason } = classify(metrics);
    out.push(buildAssessment(cluster, metrics, level, reason));
  }

  return out;
}

function metricsOf(cluster: readonly NoteSpan[]): ClusterMetrics {
  const lh = cluster.filter((n) => n.hand === 'LH');
  const rh = cluster.filter((n) => n.hand === 'RH');
  return {
    total: cluster.length,
    lhCount: lh.length,
    rhCount: rh.length,
    lhSpan: spanOf(lh),
    rhSpan: spanOf(rh),
  };
}

function buildAssessment(
  cluster: readonly NoteSpan[],
  metrics: ClusterMetrics,
  level: DifficultyLevel,
  reason: string,
): ChordAssessment {
  return {
    id: `chord-${cluster.map((n) => n.id).join('+')}`,
    x: Math.min(...cluster.map((n) => n.x)),
    noteIds: cluster.map((n) => n.id),
    level,
    lhCount: metrics.lhCount,
    rhCount: metrics.rhCount,
    lhSpanSemitones: metrics.lhSpan,
    rhSpanSemitones: metrics.rhSpan,
    badge: BADGES[level],
    reason,
  };
}
