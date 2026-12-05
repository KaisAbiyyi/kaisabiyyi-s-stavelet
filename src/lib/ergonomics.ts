// Keyline — automatic RH/LH assignment and biomechanical playability (SPEC-v3 §6).
// Pure TypeScript: no DOM, no Svelte.

import { MIDI_MAX, MIDI_MIN } from './music';
import type { ChordAssessment, DifficultyLevel, Hand, NoteSpan } from './types';

/** Notes whose horizontal intervals overlap by more than this many px count as simultaneous (§6.1). */
const CLUSTER_OVERLAP_TOLERANCE = 4;
/** Single notes below this MIDI value default to the left hand (§6.2). */
const SINGLE_NOTE_LH_BELOW = 60;

// ---- 6.1 Simultaneous cluster grouping -------------------------------------

function sameOnset(a: NoteSpan, b: NoteSpan): boolean {
  return a.x < b.x + b.width - CLUSTER_OVERLAP_TOLERANCE && b.x < a.x + a.width - CLUSTER_OVERLAP_TOLERANCE;
}

/**
 * Groups notes into connected clusters of horizontally overlapping notes (SPEC-v3 §6.1).
 * Clusters are ordered left to right; notes inside each cluster are sorted by x.
 */
export function groupSimultaneousClusters(notes: readonly NoteSpan[]): NoteSpan[][] {
  const sorted = [...notes].sort((a, b) => a.x - b.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const visited: boolean[] = sorted.map(() => false);
  const clusters: NoteSpan[][] = [];

  for (let start = 0; start < sorted.length; start++) {
    if (visited[start]) continue;
    visited[start] = true;
    const queue: number[] = [start];
    const cluster: NoteSpan[] = [];
    for (let q = 0; q < queue.length; q++) {
      const current = sorted[queue[q]];
      cluster.push(current);
      for (let j = 0; j < sorted.length; j++) {
        if (!visited[j] && sameOnset(current, sorted[j])) {
          visited[j] = true;
          queue.push(j);
        }
      }
    }
    clusters.push(cluster.sort((a, b) => a.x - b.x));
  }
  return clusters;
}

// ---- 6.2 Automatic hand assignment -----------------------------------------

/** Cost of giving the lowest `s` notes of an ascending-sorted cluster to LH and the rest to RH. */
function splitCost(midis: readonly number[], s: number): number {
  const n = midis.length;
  const lhCount = s;
  const rhCount = n - s;
  const lhSpan = lhCount > 1 ? midis[s - 1] - midis[0] : 0;
  const rhSpan = rhCount > 1 ? midis[n - 1] - midis[s] : 0;

  let cost = 0;
  if (lhCount > 5 || rhCount > 5) cost += 10000;
  if (lhSpan > 15 || rhSpan > 15) cost += 5000 + (Math.max(lhSpan, rhSpan) - 15) * 400;
  if (lhSpan > 12) cost += (lhSpan - 12) * 80;
  if (rhSpan > 12) cost += (rhSpan - 12) * 80;
  for (let i = 0; i < s; i++) {
    if (midis[i] >= 64) cost += (midis[i] - 63) * 18;
  }
  for (let i = s; i < n; i++) {
    if (midis[i] < 55) cost += (55 - midis[i]) * 18;
  }
  return cost;
}

/**
 * Hands for one simultaneous cluster (SPEC-v3 §6.2). The result is aligned with the input order.
 * Every split point is costed and the cheapest wins. Ties (common for comfortable chords, where
 * every split costs 0) go to the most even finger count, then the lowest split. The spec leaves
 * ties open; without this rule a four-note chord would always land in one hand and read as HARD.
 */
export function autoAssignHands(notes: readonly NoteSpan[]): Hand[] {
  const n = notes.length;
  if (n === 0) return [];
  if (n === 1) return [notes[0].midi < SINGLE_NOTE_LH_BELOW ? 'LH' : 'RH'];

  const order = notes.map((_, i) => i).sort((a, b) => notes[a].midi - notes[b].midi || a - b);
  const midis = order.map((i) => notes[i].midi);

  let bestSplit = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  let bestMax = Number.POSITIVE_INFINITY;
  for (let s = 0; s <= n; s++) {
    const cost = splitCost(midis, s);
    const widestHand = Math.max(s, n - s);
    if (cost < bestCost || (cost === bestCost && widestHand < bestMax)) {
      bestCost = cost;
      bestMax = widestHand;
      bestSplit = s;
    }
  }

  const hands: Hand[] = Array.from({ length: n }, () => 'RH');
  order.forEach((noteIndex, rank) => {
    hands[noteIndex] = rank < bestSplit ? 'LH' : 'RH';
  });
  return hands;
}

/** Sets `hand` on every note from its simultaneous cluster (SPEC-v3 §6.2). Mutates the notes in place. */
export function applyAutoHands(notes: NoteSpan[]): void {
  for (const cluster of groupSimultaneousClusters(notes)) {
    const hands = autoAssignHands(cluster);
    cluster.forEach((note, i) => {
      note.hand = hands[i];
    });
  }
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
    rightX: Math.max(...cluster.map((n) => n.x + n.width)),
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
