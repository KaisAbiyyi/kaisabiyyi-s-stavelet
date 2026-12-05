// Keyline — lyric measurement, non-destructive stretch math, overlap sub-lanes (SPEC.md §6.3, §6.4).
// Everything here is pure: canvas access is injected via a TextMeasurer so the math is testable.

import type { CharLayout, NoteSpan, SheetLine, SubLaneAssignment } from './types';
import { GRID_HEIGHT, ROW_HEIGHT, slotKeyForMidi } from './music';

// ---- Canvas geometry (§6.3) ------------------------------------------------

/** Left gutter that displays row labels C..B. */
export const GUTTER_W = 36;
/** Sheet content origin (x of the first lyric character / note at x = 0). */
export const CONTENT_X = GUTTER_W + 16; // 52
/** 1.5px divider drawn under the 7-row grid. */
export const DIVIDER_HEIGHT = 1.5;
/** Lyric strip below the grid (y = 196..240). */
export const LYRIC_STRIP_Y = GRID_HEIGHT; // 196
export const LYRIC_STRIP_HEIGHT = 44;
/** Total canvas height: grid + lyric strip (240). */
export const CANVAS_HEIGHT = GRID_HEIGHT + LYRIC_STRIP_HEIGHT;
/** Lyric measurement font (§6.3). */
export const LYRIC_FONT = "500 16px 'Plus Jakarta Sans', sans-serif";

// ---- Stretch dots (§6.3) ---------------------------------------------------

/** Dots are drawn only when a character's stretchAfter is strictly greater than this. */
export const STRETCH_DOT_THRESHOLD = 6;
/** Spacing between stretch dots in px. */
export const STRETCH_DOT_SPACING = 10;

// ---- Resize (§6.3) ---------------------------------------------------------

/** Right-edge hit zone: pointer within this many px of note.x + note.width. */
export const RESIZE_HANDLE_PX = 8;
export const MIN_NOTE_WIDTH = 28;
export const DEFAULT_NOTE_WIDTH = 56;
/** A computed stretch at or below this value removes the key from line.stretches. */
export const STRETCH_CLEAR_THRESHOLD = 0.5;
/** Downstream notes are notes with x >= startNoteRight - this tolerance. */
export const DOWNSTREAM_TOLERANCE = 2;

// ---- Overlap sub-lanes (§6.4) ----------------------------------------------

/** Height available inside a row for note blocks: ROW_HEIGHT - 4 (24px). */
export const NOTE_BAND_HEIGHT = ROW_HEIGHT - 4;

// ---- Canvas width (§6.3) ---------------------------------------------------

/** Extra room added past the right-most content so the lane can keep scrolling. */
export const CANVAS_TRAILING_PAD = 160;

/** Returns a width-measurement function for lyric characters using the §6.3 font. */
export type TextMeasurer = (ch: string) => number;

export function createLyricMeasurer(ctx: CanvasRenderingContext2D): TextMeasurer {
  return (ch: string) => {
    ctx.font = LYRIC_FONT;
    return ctx.measureText(ch).width;
  };
}

/**
 * Builds the per-character layout of a line:
 *   x_0 = CONTENT_X,  x_{i+1} = x_i + width_i + (stretches[i] ?? 0)
 */
export function buildCharLayout(line: Pick<SheetLine, 'text' | 'stretches'>, measure: TextMeasurer): CharLayout[] {
  const out: CharLayout[] = [];
  let x = CONTENT_X;
  for (let i = 0; i < line.text.length; i++) {
    const char = line.text.charAt(i);
    const width = measure(char);
    const stretchAfter = line.stretches[i] ?? 0;
    out.push({ char, x, width, stretchAfter });
    x = x + width + stretchAfter;
  }
  return out;
}

/** x_{len}: where the lyric ends, including any stretch after the last character. */
export function lyricEndX(charLayout: readonly CharLayout[]): number {
  if (charLayout.length === 0) return CONTENT_X;
  const last = charLayout[charLayout.length - 1];
  return last.x + last.width + last.stretchAfter;
}

export function shouldDrawStretchDots(stretchAfter: number): boolean {
  return stretchAfter > STRETCH_DOT_THRESHOLD;
}

/**
 * X positions of the centred `·` dots drawn across a stretched gap, spaced
 * every STRETCH_DOT_SPACING px. Empty when the gap is not drawn as dots.
 */
export function stretchDotXs(entry: CharLayout): number[] {
  if (!shouldDrawStretchDots(entry.stretchAfter)) return [];
  const from = entry.x + entry.width;
  const to = from + entry.stretchAfter;
  const count = Math.max(1, Math.floor((to - from) / STRETCH_DOT_SPACING));
  const centre = (from + to) / 2;
  const start = centre - ((count - 1) * STRETCH_DOT_SPACING) / 2;
  const xs: number[] = [];
  for (let i = 0; i < count; i++) xs.push(start + i * STRETCH_DOT_SPACING);
  return xs;
}

// ---- Resize hit testing and math (§6.3) ------------------------------------

/** True when localX is within RESIZE_HANDLE_PX of the note's right edge. */
export function isOnResizeHandle(note: Pick<NoteSpan, 'x' | 'width'>, localX: number): boolean {
  return Math.abs(localX - (note.x + note.width)) <= RESIZE_HANDLE_PX;
}

/** Normal resize (no Ctrl/Cmd): width only, lyrics and other notes do not move. */
export function normalResizeWidth(startWidth: number, dx: number): number {
  return Math.max(MIN_NOTE_WIDTH, startWidth + dx);
}

/**
 * Index of the last character whose x <= startNoteRight. Returns -1 when the
 * line has no characters (nothing to stretch).
 */
export function findAnchorCharIndex(charLayout: readonly CharLayout[], startNoteRight: number): number {
  let anchor = -1;
  for (let i = 0; i < charLayout.length; i++) {
    if (charLayout[i].x <= startNoteRight) anchor = i;
  }
  return anchor;
}

export interface DownstreamSnapshot {
  id: string;
  startX: number;
}

/** Snapshot of the notes that must move with the lyric when a stretch is applied. */
export function snapshotDownstream(
  notes: readonly NoteSpan[],
  resizedNoteId: string,
  startNoteRight: number,
): DownstreamSnapshot[] {
  return notes
    .filter((n) => n.id !== resizedNoteId && n.x >= startNoteRight - DOWNSTREAM_TOLERANCE)
    .map((n) => ({ id: n.id, startX: n.x }));
}

export interface StretchResizeStart {
  startWidth: number;
  /** From findAnchorCharIndex at drag start; -1 means no lyric to stretch. */
  anchorIndex: number;
  /** line.stretches[anchorIndex] ?? 0 at drag start. */
  initialStretch: number;
  downstream: readonly DownstreamSnapshot[];
}

export interface ResizeResult {
  /** New note width. */
  width: number;
  /** Stretch key that changed, or -1 when no stretch changes. */
  stretchIndex: number;
  /** New stretch for stretchIndex; null means delete the key. */
  stretch: number | null;
  /** Change applied to the stretch (and to downstream note x positions). */
  appliedDelta: number;
  /** New x for each downstream note id. */
  downstreamX: Record<string, number>;
}

/**
 * Ctrl/Cmd stretch resize for a given drag offset dx:
 *   nextStretch   = max(0, initialStretch + dx)
 *   appliedDelta  = nextStretch - initialStretch
 *   width         = max(28, startWidth + appliedDelta)
 *   downstream.x  = startX + appliedDelta
 */
export function computeStretchResize(start: StretchResizeStart, dx: number): ResizeResult {
  if (start.anchorIndex < 0) {
    return {
      width: normalResizeWidth(start.startWidth, dx),
      stretchIndex: -1,
      stretch: null,
      appliedDelta: 0,
      downstreamX: {},
    };
  }

  const requested = Math.max(0, start.initialStretch + dx);
  // A gap at or below STRETCH_CLEAR_THRESHOLD is removed from line.stretches, so the stored gap
  // becomes 0. The applied delta is measured against that stored gap, not the raw request.
  // Otherwise the note width and downstream notes would move by up to 0.5px with no gap to explain it.
  const effective = requested <= STRETCH_CLEAR_THRESHOLD ? 0 : requested;
  const appliedDelta = effective - start.initialStretch;

  const downstreamX: Record<string, number> = {};
  for (const d of start.downstream) {
    downstreamX[d.id] = d.startX + appliedDelta;
  }

  return {
    width: Math.max(MIN_NOTE_WIDTH, start.startWidth + appliedDelta),
    stretchIndex: start.anchorIndex,
    stretch: effective === 0 ? null : effective,
    appliedDelta,
    downstreamX,
  };
}

// ---- Overlap sub-lane stacking (§6.4) --------------------------------------

/**
 * Greedy sub-lane assignment. Notes are grouped by slotKey; within a group,
 * each cluster of mutually overlapping X ranges gets lanes 0..n-1 and a shared
 * subLaneCount. Notes that overlap nothing get subLane 0 / subLaneCount 1.
 */
export function assignSubLanes(notes: readonly NoteSpan[]): Map<string, SubLaneAssignment> {
  const result = new Map<string, SubLaneAssignment>();

  const bySlot = new Map<number, NoteSpan[]>();
  for (const n of notes) {
    const key = slotKeyForMidi(n.midi);
    const list = bySlot.get(key);
    if (list) list.push(n);
    else bySlot.set(key, [n]);
  }

  for (const [slotKey, list] of bySlot) {
    const sorted = [...list].sort((a, b) => a.x - b.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    let cluster: NoteSpan[] = [];
    let clusterEnd = Number.NEGATIVE_INFINITY;

    const flush = () => {
      if (cluster.length > 0) assignClusterLanes(cluster, slotKey, result);
      cluster = [];
    };

    for (const n of sorted) {
      // Strict overlap, as in a.x < b.x + b.width && b.x < a.x + a.width.
      if (cluster.length > 0 && n.x < clusterEnd) {
        cluster.push(n);
        clusterEnd = Math.max(clusterEnd, n.x + n.width);
      } else {
        flush();
        cluster = [n];
        clusterEnd = n.x + n.width;
      }
    }
    flush();
  }

  return result;
}

function assignClusterLanes(
  cluster: NoteSpan[],
  slotKey: number,
  out: Map<string, SubLaneAssignment>,
): void {
  // cluster is sorted by x. A note takes the first lane that is free at its start.
  const laneEnds: number[] = [];
  const lanes: number[] = [];
  for (const n of cluster) {
    let lane = laneEnds.findIndex((end) => end <= n.x);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(n.x + n.width);
    } else {
      laneEnds[lane] = n.x + n.width;
    }
    lanes.push(lane);
  }
  const count = laneEnds.length;
  cluster.forEach((n, i) => {
    out.set(n.id, { subLane: lanes[i], subLaneCount: count, slotKey });
  });
}

/**
 * Vertical placement of a note block inside its row band.
 * blockH = (ROW_HEIGHT - 4) / subLaneCount, stacked from the top of the band.
 * centerY is the slot centre from yToPitchSlot / slotForPitchClass.
 */
export function subLaneRect(
  centerY: number,
  subLane: number,
  subLaneCount: number,
): { y: number; h: number } {
  const count = Math.max(1, subLaneCount);
  const bandTop = centerY - NOTE_BAND_HEIGHT / 2;
  const blockH = NOTE_BAND_HEIGHT / count;
  return { y: bandTop + subLane * blockH, h: blockH };
}

// ---- Canvas width (§6.3) ---------------------------------------------------

/** Right-most content edge: note right edges and the end of the lyric. */
export function computeMaxContentRight(notes: readonly NoteSpan[], charLayout: readonly CharLayout[]): number {
  let right = lyricEndX(charLayout);
  for (const n of notes) {
    right = Math.max(right, n.x + n.width);
  }
  return right;
}

/** Canvas width = max(containerWidth, maxContentRight + 160). */
export function computeCanvasWidth(
  containerWidth: number,
  notes: readonly NoteSpan[],
  charLayout: readonly CharLayout[],
): number {
  return Math.max(containerWidth, computeMaxContentRight(notes, charLayout) + CANVAS_TRAILING_PAD);
}
