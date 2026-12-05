// Keyline — core data model (SPEC.md §5) plus shared helper types.

export type AccidentalPref = 'sharp' | 'flat';
export type Hand = 'RH' | 'LH';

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
