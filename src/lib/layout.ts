// Keyline — lyric measurement, non-destructive stretch math, overlap sub-lanes (SPEC.md §6.3, §6.4).
// Everything here is pure: canvas access is injected via a TextMeasurer so the math is testable.

import type { CharLayout, NoteSpan, PitchSlot, RowBand, SheetLine, SubLaneAssignment, VerticalLayout } from './types';
import {
  CONTENT_X,
  GRID_HEIGHT,
  GUTTER_W,
  NATURAL_PC,
  ROW_COUNT,
  ROW_HEIGHT,
  SHARP_AFTER_ROWS,
  clamp,
  slotKeyForMidi,
} from './music';

// ---- Canvas geometry (§6.3) ------------------------------------------------

// GUTTER_W and CONTENT_X are defined in music.ts (snapX needs the origin); re-exported for layout callers.
export { CONTENT_X, GUTTER_W };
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
/** Narrowest note: one 1/16 step (SPEC-v3 §3, §5.1). Matches SNAP_MIN_WIDTH so saved widths survive reload. */
export const MIN_NOTE_WIDTH = 20;
export const DEFAULT_NOTE_WIDTH = 56;
/** A computed stretch at or below this value removes the key from line.stretches. */
export const STRETCH_CLEAR_THRESHOLD = 0.5;
/** Downstream notes are notes with x >= startNoteRight - this tolerance. */
export const DOWNSTREAM_TOLERANCE = 2;

// ---- Overlap sub-lanes (§6.4) ----------------------------------------------

/** Height available inside a row for note blocks: ROW_HEIGHT - 4 (24px). */
export const NOTE_BAND_HEIGHT = ROW_HEIGHT - 4;

/** Status strip above row C that carries the difficulty pills (SPEC-v3 §6.4). Never covers notes. */
export const HEADER_BAND_H = 22;

// ---- Dynamic vertical layout (SPEC-v2 A.2) ---------------------------------

/** Fixed height of every note block; the monospace label always fits (SPEC-v2 A.1). */
export const NOTE_BLOCK_HEIGHT = 24;
/** Vertical gap between stacked note blocks. */
export const SUB_LANE_GAP = 3;
/** Distance from one sub-lane's top to the next: 27px. */
export const SUB_LANE_STEP = NOTE_BLOCK_HEIGHT + SUB_LANE_GAP;
/** Padding above and below stacked blocks in an expanded natural row (2px each). */
export const ROW_PAD_Y = 2;
/** Fixed pixel magnetic radius around valid black-key borders (replaces SNAP_RATIO for v2). */
export const SNAP_PX = 6;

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

// ---- Stretches bound to words -----------------------------------------------

interface WordSpan {
  start: number;
  word: string;
}

function wordSpans(text: string): WordSpan[] {
  const out: WordSpan[] = [];
  const re = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) out.push({ start: match.index, word: match[0] });
  return out;
}

/**
 * For each old word, the index of the new word it maps to, or -1. Words are matched by longest
 * common subsequence, so inserting or deleting words elsewhere keeps the rest on their words. A
 * word that was only edited keeps its place when the word there is also unmatched.
 */
function matchWords(a: readonly string[], b: readonly string[]): number[] {
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const map = new Array<number>(n).fill(-1);
  const used = new Array<boolean>(m).fill(false);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      map[i] = j;
      used[j] = true;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  for (let k = 0; k < n; k++) {
    if (map[k] < 0 && k < m && !used[k]) {
      map[k] = k;
      used[k] = true;
    }
  }
  return map;
}

/**
 * The last character of the word that contains `index`, so a gap never splits a word. A gap on
 * whitespace (or a negative index) is returned unchanged.
 */
export function wordEndAnchor(text: string, index: number): number {
  if (index < 0 || index >= text.length || /\s/.test(text.charAt(index))) return index;
  let i = index;
  while (i + 1 < text.length && !/\s/.test(text.charAt(i + 1))) i++;
  return i;
}

/**
 * Carries lyric stretches over to an edited lyric (SPEC-v3 §4.1). A stretch belongs to the word
 * before its gap, so when the text changes it moves with that word instead of keeping its character
 * index. A stretch whose word was removed is dropped.
 */
export function remapStretches(
  oldText: string,
  oldStretches: Readonly<Record<number, number>>,
  newText: string,
): Record<number, number> {
  const oldWords = wordSpans(oldText);
  const newWords = wordSpans(newText);
  const map = matchWords(
    oldWords.map((w) => w.word),
    newWords.map((w) => w.word),
  );
  const out: Record<number, number> = {};
  for (const [keyText, px] of Object.entries(oldStretches)) {
    const key = Number(keyText);
    if (!Number.isInteger(key) || key < 0 || key >= oldText.length || !(px > 0)) continue;

    // The owning word starts at or before the gap's character (a gap can sit on the space after a word).
    let owner = -1;
    for (let i = 0; i < oldWords.length; i++) {
      if (oldWords[i].start <= key) owner = i;
      else break;
    }
    if (owner < 0) continue;

    const target = map[owner];
    if (target < 0) continue;
    const offset = key - oldWords[owner].start;
    const nextStart = target + 1 < newWords.length ? newWords[target + 1].start : newText.length;
    const newKey = Math.min(newWords[target].start + offset, nextStart - 1);
    if (newKey < 0) continue;
    out[newKey] = (out[newKey] ?? 0) + px;
  }
  return out;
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

/**
 * The character whose stretch gap a note owns (SPEC-v3 §4.1), in this order:
 *   1. The stored note.stretchAnchor, if it is still a valid index into line.text.
 *   2. The last character whose left edge lies within the note (±2px) and already has a gap.
 *   3. Otherwise the last character at or before the note's right edge.
 * Returns -1 when the line has no characters.
 */
export function resolveStretchAnchor(
  line: Pick<SheetLine, 'text' | 'stretches'>,
  note: Pick<NoteSpan, 'x' | 'width' | 'stretchAnchor'>,
  charLayout: readonly CharLayout[],
): number {
  const stored = note.stretchAnchor;
  if (stored !== undefined && stored >= 0 && stored < line.text.length) return stored;

  const left = note.x - 2;
  const right = note.x + note.width + 2;
  let owned = -1;
  for (let i = 0; i < charLayout.length; i++) {
    const x = charLayout[i].x;
    if (x >= left && x <= right && (line.stretches[i] ?? 0) > 0) owned = i;
  }
  if (owned !== -1) return owned;
  return findAnchorCharIndex(charLayout, note.x + note.width);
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

/**
 * Deletes a note. If it owned a lyric stretch that no remaining note shares, that stretch is
 * removed and downstream notes move left by the same amount, so the lyric snaps back (SPEC-v3 §4.2).
 * Mutates `line` in place. Returns false when no note has that id.
 */
export function removeNoteWithStretchCleanup(line: SheetLine, noteId: string, measure: TextMeasurer): boolean {
  const index = line.notes.findIndex((n) => n.id === noteId);
  if (index < 0) return false;

  const target = line.notes[index];
  // Measured before the removal; stretch positions are unaffected by removing a note.
  const charLayout = buildCharLayout(line, measure);
  line.notes.splice(index, 1);

  let anchorIdx = -1;
  const stored = target.stretchAnchor;
  if (stored !== undefined && stored >= 0 && stored < line.text.length) {
    anchorIdx = stored;
  } else {
    for (let i = 0; i < charLayout.length; i++) {
      const x = charLayout[i].x;
      if (x >= target.x - 2 && x <= target.x + target.width + 2 && (line.stretches[i] ?? 0) > 0) anchorIdx = i;
    }
  }
  if (anchorIdx < 0) return true;

  const stillClaimed = line.notes.some((n) => n.stretchAnchor === anchorIdx);
  if (stillClaimed) return true;

  const removedPx = line.stretches[anchorIdx] ?? 0;
  delete line.stretches[anchorIdx];
  if (removedPx > 0) {
    const cutoffX = charLayout[anchorIdx].x + charLayout[anchorIdx].width;
    for (const n of line.notes) {
      if (n.x >= cutoffX - DOWNSTREAM_TOLERANCE) n.x = Math.max(CONTENT_X, n.x - removedPx);
    }
  }
  return true;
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

// ---- Dynamic vertical layout (SPEC-v2 A.4, A.5) ----------------------------

/**
 * Computes row bands from the sub-lane assignments. A natural row grows with its
 * stacked notes; a black-key border gets an extra seam only when it has 2+ stacked notes.
 */
export function computeVerticalLayout(subLanes: ReadonlyMap<string, SubLaneAssignment>): VerticalLayout {
  const natLanes = [1, 1, 1, 1, 1, 1, 1];
  const blackLanes = [0, 0, 0, 0, 0, 0, 0];

  for (const { slotKey, subLaneCount } of subLanes.values()) {
    if (Number.isInteger(slotKey)) {
      natLanes[slotKey] = Math.max(natLanes[slotKey], subLaneCount);
    } else {
      const r = Math.floor(slotKey);
      blackLanes[r] = Math.max(blackLanes[r], subLaneCount);
    }
  }

  const rows: RowBand[] = [];
  let y = HEADER_BAND_H;
  for (let row = 0; row < ROW_COUNT; row++) {
    const lanes = natLanes[row];
    const height = lanes * SUB_LANE_STEP + 1;
    const bLanes = SHARP_AFTER_ROWS.has(row) ? blackLanes[row] : 0;
    const seamAfterHeight = bLanes >= 2 ? (bLanes - 1) * SUB_LANE_STEP : 0;
    const borderAfterY = y + height + seamAfterHeight / 2;
    rows.push({ row, top: y, height, lanes, seamAfterHeight, blackLanesAfter: bLanes, borderAfterY });
    y += height + seamAfterHeight;
  }

  return { rows, gridHeight: y, lyricStripY: y, canvasHeight: y + LYRIC_STRIP_HEIGHT };
}

/**
 * Top-left Y and height (always NOTE_BLOCK_HEIGHT) of a note block in the dynamic layout.
 * Natural rows stack downward from the row top; black-key blocks are centred on the border
 * and stack around the seam midpoint.
 */
export function slotBlockY(slotKey: number, subLane: number, vLayout: VerticalLayout): { y: number; h: number } {
  if (Number.isInteger(slotKey)) {
    const band = vLayout.rows[slotKey];
    const lane = Math.min(subLane, Math.max(0, band.lanes - 1));
    return { y: band.top + ROW_PAD_Y + lane * SUB_LANE_STEP, h: NOTE_BLOCK_HEIGHT };
  }

  const band = vLayout.rows[Math.floor(slotKey)];
  const count = Math.max(1, band.blackLanesAfter);
  const lane = Math.min(subLane, count - 1);
  const stackHeight = count * NOTE_BLOCK_HEIGHT + (count - 1) * SUB_LANE_GAP;
  const stackTop = band.borderAfterY - stackHeight / 2;
  return { y: stackTop + lane * SUB_LANE_STEP, h: NOTE_BLOCK_HEIGHT };
}

/**
 * Maps a local Y inside the dynamic grid to a pitch slot. Valid black-key borders are checked
 * first, within SNAP_PX of the row edge or across the seam; otherwise the natural row whose
 * band contains Y is returned.
 */
export function yToPitchSlotInLayout(localY: number, vLayout: VerticalLayout): PitchSlot {
  const y = clamp(Number.isFinite(localY) ? localY : 0, 0, vLayout.gridHeight - 0.01);

  for (const r of SHARP_AFTER_ROWS) {
    const band = vLayout.rows[r];
    const zoneTop = band.top + band.height - SNAP_PX;
    const zoneBottom = band.top + band.height + band.seamAfterHeight + SNAP_PX;
    if (y >= zoneTop && y < zoneBottom) {
      return { pitchClass: NATURAL_PC[r] + 1, isBlack: true, centerY: band.borderAfterY, slotKey: r + 0.5 };
    }
  }

  let row = ROW_COUNT - 1;
  for (let r = 0; r < ROW_COUNT; r++) {
    const band = vLayout.rows[r];
    if (y < band.top + band.height + band.seamAfterHeight) {
      row = r;
      break;
    }
  }
  const band = vLayout.rows[row];
  return { pitchClass: NATURAL_PC[row], isBlack: false, centerY: band.top + band.height / 2, slotKey: row };
}
