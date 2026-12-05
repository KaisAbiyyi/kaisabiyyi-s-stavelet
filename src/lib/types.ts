// Keyline — core data model (SPEC.md §5) plus shared helper types.

export type AccidentalPref = 'sharp' | 'flat';
export type Hand = 'RH' | 'LH';

/** Rhythmic snap step (SPEC-v3 §3, §5.1). Values are in beat fractions; see snapStepPx in music.ts. */
export type SnapDivision = '1/1' | '1/2' | '1/4' | '1/3' | 'free';
/** Toolbar hand default: automatic split, or a forced hand (SPEC-v3 §3). */
export type HandAssignMode = 'auto' | 'RH' | 'LH';
/** Playability level of a simultaneous cluster (SPEC-v3 §3, §6.3). */
export type DifficultyLevel = 'easy' | 'medium' | 'hard' | 'impossible';

export interface NoteSpan {
  id: string;
  /** Integer strictly clamped to 21 (A0) .. 108 (C8). */
  midi: number;
  /** Horizontal start in px (relative to sheet content origin). */
  x: number;
  /** Horizontal duration in px (min 28px). */
  width: number;
  /** Display preference when midi is a black key. */
  accidental: AccidentalPref;
  /** Visual tint for Left vs Right hand. */
  hand: Hand;
  /**
   * Character index in SheetLine.text whose stretch gap was created or owned by this note
   * via Ctrl+Resize. Used to shrink or remove the stretch cleanly when resizing back or deleting.
   */
  stretchAnchor?: number;
  /**
   * Chord name of the note stack this note belongs to, e.g. `Gm` or `C/G`, set when a guitar tab
   * is converted. Every note of the stack carries it; the lane draws it once per x position.
   */
  chord?: string;
}

/** Playability assessment of one simultaneous note cluster (SPEC-v3 §3, §6.3). */
export interface ChordAssessment {
  id: string;
  /** Horizontal span of this simultaneous note cluster. */
  x: number;
  rightX: number;
  noteIds: string[];
  level: DifficultyLevel;
  lhCount: number;
  rhCount: number;
  lhSpanSemitones: number;
  rhSpanSemitones: number;
  /** Short badge label: 'EASY' | 'MED' | 'HARD' | '! IMPOSSIBLE'. */
  badge: string;
  /** Human-readable explanation shown on hover or inspect. */
  reason: string;
}

export interface SheetLine {
  id: string;
  /** Raw immutable lyric string for this line (never inject fake spaces). */
  text: string;
  /**
   * Non-destructive lyric stretch gaps created by Ctrl+Resize.
   * Key = character index (0..text.length-1). Value = extra gap in px AFTER that character.
   */
  stretches: Record<number, number>;
  notes: NoteSpan[];
}

export interface SongProject {
  id: string;
  title: string;
  /** Default 90 (pxPerBeat = 80, so playback speed = (bpm / 60) * 80 px/sec). */
  bpm: number;
  lines: SheetLine[];
}

/** Result of mapping a local Y coordinate on the 7-row grid to a pitch slot (§6.1). */
export interface PitchSlot {
  /** 0..11, C = 0. */
  pitchClass: number;
  isBlack: boolean;
  /** Vertical centre of the slot in px within the 196px grid. */
  centerY: number;
  /** Integer = natural row index (0..6); x.5 = black-key border between rows x and x+1. */
  slotKey: number;
}

/** Per-character lyric placement (§6.3). */
export interface CharLayout {
  char: string;
  /** Left edge in px (sheet content coordinates). */
  x: number;
  /** Measured glyph advance in px. */
  width: number;
  /** Extra gap in px after this character (from SheetLine.stretches). */
  stretchAfter: number;
}

/** Overlap sub-lane assignment for one note (§6.4). */
export interface SubLaneAssignment {
  subLane: number;
  subLaneCount: number;
  slotKey: number;
}

/** Playback frame reported to the renderer while a song plays (§8). */
export interface PlaybackFrame {
  /** Index into song lines of the line currently under the playhead. */
  lineIndex: number;
  /** Playhead X in sheet content coordinates. */
  playheadX: number;
}

export interface PlaybackOptions {
  bpm: number;
  /**
   * Optional content width per line in px. When omitted, a line's width is
   * derived from its notes (right-most note edge - CONTENT_X).
   */
  lineWidths?: number[];
  onFrame?: (frame: PlaybackFrame) => void;
  onEnd?: () => void;
}

export interface PlaybackHandle {
  stop(): void;
}

/** Vertical band of one natural row in the dynamic layout (SPEC-v2 A.3). */
export interface RowBand {
  /** Natural row index 0..6 (C..B). */
  row: number;
  /** Top Y of this natural row in CSS px. */
  top: number;
  /** Dynamic height of this natural row: lanes * 27 + 1 (28px for 1 lane, 55px for 2, 82px for 3). */
  height: number;
  /** Max simultaneous stacked natural notes in this row (min 1). */
  lanes: number;
  /**
   * Extra vertical seam inserted AFTER this row when >= 2 black-key notes overlap
   * on border `row + 0.5`. Always 0 when blackLanes <= 1 or row is not in SHARP_AFTER_ROWS.
   */
  seamAfterHeight: number;
  /** Max simultaneous stacked black-key notes on border `row + 0.5` (0 if none). */
  blackLanesAfter: number;
  /**
   * Vertical centre of border `row + 0.5` (the seam midpoint):
   * `top + height + seamAfterHeight / 2`. Undefined/unused for row 6.
   */
  borderAfterY: number;
}

/** Dynamic vertical layout of the whole grid plus the lyric strip (SPEC-v2 A.3). */
export interface VerticalLayout {
  rows: RowBand[]; // Always length 7 (indices 0..6)
  gridHeight: number;
  lyricStripY: number; // Equals gridHeight
  canvasHeight: number; // gridHeight + LYRIC_STRIP_HEIGHT
}
