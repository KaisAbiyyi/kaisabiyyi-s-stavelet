// Keyline — HiDPI Canvas 2D renderer for one lyric-line sheet (SPEC.md §3, §6.1, §6.3, §6.4, §7; SPEC-v2 A.6; SPEC-v3 §5.2, §6.4).
// Pure painting: the controller supplies geometry and interaction state; this file draws only.

import { chordLabelsForNotes } from '../chords';
import {
  DIVIDER_HEIGHT,
  GUTTER_W,
  HEADER_BAND_H,
  LYRIC_FONT,
  LYRIC_STRIP_HEIGHT,
  ROW_H,
  fitPills,
  noteRowSpan,
  rowTopY,
  stretchDotXs,
} from '../layout';
import {
  CONTENT_X,
  PX_PER_BEAT,
  clamp,
  isBlackKey,
  midiLabel,
  octaveFromMidi,
  pitchClassFromMidi,
  pitchClassLabel,
} from '../music';
import type {
  CharLayout,
  ChordAssessment,
  DifficultyLevel,
  GridBand,
  Hand,
  NoteSpan,
  SubLaneAssignment,
  VerticalLayout,
} from '../types';

// ---- Palette (§3 colour tokens, SPEC-v3 §6.4) -----------------------------

export interface Palette {
  bgSurface: string;
  bgSubtle: string;
  inkPrimary: string;
  inkMuted: string;
  gridLine: string;
  accent: string;
  noteWhiteRh: string;
  noteWhiteLh: string;
  noteBlackRh: string;
  noteBlackLh: string;
  rhBadge: string;
  lhBadge: string;
  diffEasyBg: string;
  diffEasyInk: string;
  diffMediumBg: string;
  diffMediumInk: string;
  diffHardBg: string;
  diffHardInk: string;
  diffImpossibleBg: string;
  diffImpossibleInk: string;
}

/** Values from SPEC.md §3 and SPEC-v3 §6.4, used when a CSS custom property is not defined. */
export const DEFAULT_PALETTE: Palette = {
  bgSurface: '#FFFDF9',
  bgSubtle: '#EDEAE2',
  inkPrimary: '#1F1E1C',
  inkMuted: '#7C776E',
  gridLine: '#E2DDD3',
  accent: '#D97757',
  noteWhiteRh: '#FFFDF9',
  noteWhiteLh: '#DCE8F2',
  noteBlackRh: '#262522',
  noteBlackLh: '#243B53',
  rhBadge: '#D97757',
  lhBadge: '#336699',
  diffEasyBg: '#E6F4EA',
  diffEasyInk: '#1E6F3D',
  diffMediumBg: '#E8F0FE',
  diffMediumInk: '#1E40AF',
  diffHardBg: '#FEF3C7',
  diffHardInk: '#B45309',
  diffImpossibleBg: '#DC2626',
  diffImpossibleInk: '#FFFFFF',
};

const PALETTE_TOKENS: Record<keyof Palette, string> = {
  bgSurface: '--bg-surface',
  bgSubtle: '--bg-subtle',
  inkPrimary: '--ink-primary',
  inkMuted: '--ink-muted',
  gridLine: '--grid-line',
  accent: '--accent',
  noteWhiteRh: '--note-white-rh',
  noteWhiteLh: '--note-white-lh',
  noteBlackRh: '--note-black-rh',
  noteBlackLh: '--note-black-lh',
  rhBadge: '--rh-badge',
  lhBadge: '--lh-badge',
  diffEasyBg: '--diff-easy-bg',
  diffEasyInk: '--diff-easy-ink',
  diffMediumBg: '--diff-medium-bg',
  diffMediumInk: '--diff-medium-ink',
  diffHardBg: '--diff-hard-bg',
  diffHardInk: '--diff-hard-ink',
  diffImpossibleBg: '--diff-impossible-bg',
  diffImpossibleInk: '--diff-impossible-ink',
};

/**
 * Resolves the colour tokens from the CSS custom properties in effect at `source`,
 * falling back to the spec values for any token that is not defined.
 */
export function readPalette(source: Element): Palette {
  const style = getComputedStyle(source);
  const out: Palette = { ...DEFAULT_PALETTE };
  for (const key of Object.keys(PALETTE_TOKENS) as (keyof Palette)[]) {
    const value = style.getPropertyValue(PALETTE_TOKENS[key]).trim();
    if (value !== '') out[key] = value;
  }
  return out;
}

// ---- Constants --------------------------------------------------------------

export const STRETCH_BADGE_TEXT = 'STRETCH LYRIC';

const NOTE_RADIUS = 3;
const NOTE_HARD_SHADOW = 1;
const NOTE_BORDER_WIDTH = 1.5;
const SELECTION_GAP = 2;
const SELECTION_WIDTH = 2;
/** Lyric word highlight: half its height and its side padding, in px. */
const LYRIC_FOCUS_HALF_H = 13;
const LYRIC_FOCUS_PAD = 3;
/** Fill opacity of a selected note that is not the active one. */
const SELECTED_TINT_ALPHA = 0.22;
/** Gutter piano key: length of a black key, and row tints behind the grid. */
const BLACK_KEY_LENGTH = 16;
const BLACK_ROW_TINT = 'rgba(31, 30, 28, 0.07)';
const OCTAVE_LINE = 'rgba(31, 30, 28, 0.4)';
const PLAYHEAD_WIDTH = 2;
const GHOST_ALPHA = 0.45;
const GHOST_LABEL_ALPHA = 0.85;
const DOT_CHAR = '·';
const MIN_LABEL_HEIGHT = 10;
const MIN_LABEL_WIDTH = 26;
const LABEL_PADDING_X = 5;

/** Hand badge: a small R or L pill at the block's right edge (SPEC-v3 §6.4). */
const HAND_BADGE_SIZE = 10;
const HAND_BADGE_INSET = 3;
/** Blocks narrower than this show no hand badge. */
const HAND_BADGE_MIN_BLOCK_W = 34;

/** Subdivision lines appear only when the snap step is at least this wide (§5.2). */
const SUBDIVISION_MIN_PX = 20;
const BAR_PX = 4 * PX_PER_BEAT;

/** Difficulty pill height; pills sit at the bottom of the status band. */
const PILL_H = 11;
const PILL_PAD_X = 5;
const IMPOSSIBLE_BOX_PAD = 2;
const IMPOSSIBLE_BOX_WIDTH = 2;

const GUTTER_FONT = "600 10px 'JetBrains Mono', ui-monospace, monospace";
const NOTE_LABEL_FONT = "600 10px 'JetBrains Mono', ui-monospace, monospace";
const BADGE_FONT = "600 9px 'JetBrains Mono', ui-monospace, monospace";
const HAND_BADGE_FONT = "700 8px 'JetBrains Mono', ui-monospace, monospace";
const MEASURE_LABEL_FONT = "600 9px 'JetBrains Mono', ui-monospace, monospace";
const PILL_FONT = "700 8px 'JetBrains Mono', ui-monospace, monospace";
/** Chord names above the lyric (drawn in the top 14px of the lyric strip). */
const CHORD_FONT = "700 10px 'JetBrains Mono', ui-monospace, monospace";
const CHORD_LABEL_TOP = 2;

// ---- Public model -----------------------------------------------------------

export interface Point {
  x: number;
  y: number;
}

export interface BlockRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Translucent preview of the note a click would create (§7 hover). */
export interface GhostPreview {
  /** Left edge in px, already snapped. */
  x: number;
  /** Width in px of the prospective note. */
  width: number;
  midi: number;
  /** Band under the pointer, where the preview is drawn. */
  bandHand: Hand;
  /** Hand the new note gets: the band's, or the forced toolbar choice. */
  hand: Hand;
  /** Prospective label, e.g. `F#4`. */
  label: string;
}

/** A rectangle in sheet px: the marquee of a shift-drag selection. */
export interface MarqueeRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A lyric word under the pointer or being dragged, drawn as a highlight in the lyric strip. */
export interface LyricFocus {
  x: number;
  right: number;
  dragging: boolean;
  /** Note start x the dragged word snapped to: a guide line down from the grid, or null. */
  guideX: number | null;
}

export interface SheetRenderModel {
  /** CSS width of the canvas in px. */
  cssWidth: number;
  notes: readonly NoteSpan[];
  charLayout: readonly CharLayout[];
  subLanes: ReadonlyMap<string, SubLaneAssignment>;
  /** Hand bands; drives every vertical position and the canvas height (SPEC-v4 §1). */
  vLayout: VerticalLayout;
  /** Ids of the selected notes. Other selected notes get a tint; the active one gets the outline. */
  selectedIds: ReadonlySet<string>;
  /** The active (last-selected) note: the only one with the selection outline, or null. */
  activeId: string | null;
  /** Rectangle of a shift-drag selection in progress, or null. */
  marquee: MarqueeRect | null;
  /** Lyric word under the pointer or being dragged, or null. */
  lyricFocus: LyricFocus | null;
  ghost: GhostPreview | null;
  /** Cursor position for the "STRETCH LYRIC" badge, or null when hidden. */
  stretchBadge: Point | null;
  /** Playhead X in sheet content coordinates, or null when not playing. */
  playheadX: number | null;
  palette: Palette;
  /** Active rhythmic snap step in px (SPEC-v3 §5.1). Subdivision lines are drawn when >= 20px. */
  snapStepPx: number;
  /** Playability of each simultaneous cluster (SPEC-v3 §6.3). Drives the status band. */
  assessments: readonly ChordAssessment[];
}

// ---- Geometry shared with the controller -----------------------------------

/** Rectangle of a note block: x/w from the note, y/h from its pitch row (layout.ts). */
export function noteBlockRect(
  note: Pick<NoteSpan, 'midi' | 'hand' | 'x' | 'width'>,
  sub: SubLaneAssignment | undefined,
  vLayout: VerticalLayout,
): BlockRect {
  const { y, h } = noteRowSpan(note, sub, vLayout);
  return { x: note.x, y, w: note.width, h };
}

// ---- HiDPI sizing -----------------------------------------------------------

/**
 * Sizes the canvas backing store to `cssWidth × cssHeight` CSS px times
 * devicePixelRatio, and sets the transform so drawing uses CSS px.
 * Assigning canvas.width clears the bitmap, so it is only done when it changes.
 */
export function fitCanvas(canvas: HTMLCanvasElement, cssWidth: number, cssHeight: number): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Keyline: 2D canvas context is unavailable');

  const width = Math.max(1, cssWidth);
  const height = Math.max(1, cssHeight);
  const dpr = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
  const pixelWidth = Math.max(1, Math.round(width * dpr));
  const pixelHeight = Math.max(1, Math.round(height * dpr));

  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;

  ctx.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
  return ctx;
}

// ---- Drawing ----------------------------------------------------------------

/** Paints the full sheet for `model` into a context prepared by fitCanvas. */
export function drawSheet(ctx: CanvasRenderingContext2D, model: SheetRenderModel): void {
  const w = model.cssWidth;
  const h = model.vLayout.canvasHeight;
  const p = model.palette;

  ctx.save();
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = p.bgSurface;
  ctx.fillRect(0, 0, w, h);

  drawStatusBand(ctx, w, p);
  drawRowTints(ctx, w, model.vLayout);
  drawRhythmGrid(ctx, model);
  drawGridLines(ctx, w, p, model.vLayout);
  drawGutter(ctx, p, model.vLayout);
  drawBandLabels(ctx, w, p, model.vLayout);
  drawDivider(ctx, w, p, model.vLayout);
  drawLyricFocus(ctx, model);
  drawLyricStrip(ctx, model);
  drawChordLabels(ctx, model);
  drawNotes(ctx, model);
  drawImpossibleBoxes(ctx, model);
  drawDifficultyPills(ctx, model);
  drawGhost(ctx, model);
  drawPlayhead(ctx, model);
  drawMarquee(ctx, model);
  drawStretchBadge(ctx, model);

  ctx.restore();
}

/** The 22px status strip above the grid. Measure numbers sit at its top, difficulty pills below them. */
function drawStatusBand(ctx: CanvasRenderingContext2D, width: number, p: Palette): void {
  ctx.fillStyle = p.bgSurface;
  ctx.fillRect(0, 0, width, HEADER_BAND_H);
  ctx.fillStyle = p.gridLine;
  ctx.fillRect(0, HEADER_BAND_H - 1, width, 1);
}

/** The bands of a layout, top to bottom. */
function bandsOf(vLayout: VerticalLayout): GridBand[] {
  return [vLayout.bands.RH, vLayout.bands.LH];
}

/** Black-key rows are slightly darker. */
function drawRowTints(ctx: CanvasRenderingContext2D, width: number, vLayout: VerticalLayout): void {
  ctx.fillStyle = BLACK_ROW_TINT;
  for (const band of bandsOf(vLayout)) {
    for (let midi = band.low; midi <= band.high; midi++) {
      if (isBlackKey(midi)) ctx.fillRect(GUTTER_W, rowTopY(band, midi), width - GUTTER_W, ROW_H);
    }
  }
}

/** True when a distance from the origin falls on a whole beat. */
function isOnBeat(rel: number): boolean {
  return Math.abs(rel - Math.round(rel / PX_PER_BEAT) * PX_PER_BEAT) < 1e-6;
}

function fillVerticalLine(ctx: CanvasRenderingContext2D, x: number, top: number, bottom: number, lineWidth: number, color: string): void {
  ctx.fillStyle = color;
  ctx.fillRect(x - lineWidth / 2, top, lineWidth, bottom - top);
}

/**
 * Rhythmic gridlines inside the note grid (SPEC-v3 §5.2), drawn before the notes:
 *   - subdivision steps at the active snap (faint, skipped on beats, only when the step is >= 20px),
 *   - every beat (80px, subtle),
 *   - every bar of 4 beats (320px, stronger), labelled M1, M2, ... in the status band.
 */
function drawRhythmGrid(ctx: CanvasRenderingContext2D, model: SheetRenderModel): void {
  const { cssWidth: width, vLayout, palette: p } = model;
  const top = HEADER_BAND_H;
  const bottom = vLayout.gridHeight;

  if (model.snapStepPx >= SUBDIVISION_MIN_PX && model.snapStepPx < PX_PER_BEAT) {
    const step = model.snapStepPx;
    for (let i = 0; CONTENT_X + i * step <= width; i++) {
      const rel = i * step;
      if (isOnBeat(rel)) continue;
      fillVerticalLine(ctx, CONTENT_X + rel, top, bottom, 1, 'rgba(31, 30, 28, 0.05)');
    }
  }

  for (let beat = 0; CONTENT_X + beat * PX_PER_BEAT <= width; beat++) {
    const x = CONTENT_X + beat * PX_PER_BEAT;
    if (beat % 4 === 0) {
      fillVerticalLine(ctx, x, top, bottom, 1.5, 'rgba(31, 30, 28, 0.24)');
    } else {
      fillVerticalLine(ctx, x, top, bottom, 1, 'rgba(31, 30, 28, 0.12)');
    }
  }

  ctx.font = MEASURE_LABEL_FONT;
  ctx.fillStyle = p.inkMuted;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  for (let bar = 0; CONTENT_X + bar * BAR_PX <= width; bar++) {
    ctx.fillText(`M${bar + 1}`, CONTENT_X + bar * BAR_PX + 4, 2);
  }
}

/** A line under every row; the one under each C is stronger. */
function drawGridLines(ctx: CanvasRenderingContext2D, width: number, p: Palette, vLayout: VerticalLayout): void {
  for (const band of bandsOf(vLayout)) {
    for (let midi = band.low; midi <= band.high; midi++) {
      ctx.fillStyle = pitchClassFromMidi(midi) === 0 ? OCTAVE_LINE : p.gridLine;
      ctx.fillRect(GUTTER_W, rowTopY(band, midi) + ROW_H - 1, width - GUTTER_W, 1);
    }
  }
}

/** Gutter: one piano key per row; natural notes are named, and every C carries its octave. */
function drawGutter(ctx: CanvasRenderingContext2D, p: Palette, vLayout: VerticalLayout): void {
  ctx.font = GUTTER_FONT;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const band of bandsOf(vLayout)) {
    for (let midi = band.low; midi <= band.high; midi++) {
      const y = rowTopY(band, midi);
      ctx.fillStyle = p.bgSurface;
      ctx.fillRect(0, y, GUTTER_W, ROW_H);
      ctx.fillStyle = p.gridLine;
      ctx.fillRect(0, y + ROW_H - 1, GUTTER_W, 1);
      if (isBlackKey(midi)) {
        ctx.fillStyle = p.inkPrimary;
        ctx.fillRect(0, y + 1, BLACK_KEY_LENGTH, ROW_H - 2);
        continue;
      }
      const pc = pitchClassFromMidi(midi);
      ctx.fillStyle = pc === 0 ? p.inkPrimary : p.inkMuted;
      ctx.fillText(pc === 0 ? `C${octaveFromMidi(midi)}` : pitchClassLabel(pc), GUTTER_W - 3, y + ROW_H / 2 + 0.5);
    }
    ctx.fillStyle = p.inkPrimary;
    ctx.fillRect(GUTTER_W, band.top, 1, band.height);
  }
}

/** The RH / LH tags: RH in the status band above its rows, LH in the divider between the bands. */
function drawBandLabels(ctx: CanvasRenderingContext2D, width: number, p: Palette, vLayout: VerticalLayout): void {
  const { RH, LH } = vLayout.bands;
  const gapTop = RH.top + RH.height;

  ctx.fillStyle = p.bgSubtle;
  ctx.fillRect(0, gapTop, width, LH.top - gapTop);
  ctx.fillStyle = p.inkPrimary;
  ctx.fillRect(0, gapTop, width, DIVIDER_HEIGHT);
  ctx.fillRect(0, LH.top - DIVIDER_HEIGHT, width, DIVIDER_HEIGHT);

  ctx.font = GUTTER_FONT;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = p.rhBadge;
  ctx.fillText('RH', GUTTER_W / 2, RH.top - 7);
  ctx.fillStyle = p.lhBadge;
  ctx.fillText('LH', GUTTER_W / 2, (gapTop + LH.top) / 2 + 0.5);
}

function drawDivider(ctx: CanvasRenderingContext2D, width: number, p: Palette, vLayout: VerticalLayout): void {
  ctx.fillStyle = p.inkPrimary;
  ctx.fillRect(0, vLayout.lyricStripY - DIVIDER_HEIGHT / 2, width, DIVIDER_HEIGHT);
}

/**
 * Behind the lyric text: a soft box under a draggable word on hover, a stronger box and underline
 * while it is dragged, and a dashed guide from the grid down to the word when it snaps to a note.
 */
function drawLyricFocus(ctx: CanvasRenderingContext2D, model: SheetRenderModel): void {
  const f = model.lyricFocus;
  if (!f) return;
  const p = model.palette;
  const midY = model.vLayout.lyricStripY + LYRIC_STRIP_HEIGHT / 2;
  const top = midY - LYRIC_FOCUS_HALF_H;

  ctx.save();
  if (f.guideX !== null) {
    ctx.setLineDash([4, 3]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = p.accent;
    ctx.beginPath();
    ctx.moveTo(f.guideX, HEADER_BAND_H);
    ctx.lineTo(f.guideX, top);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  roundRectPath(ctx, f.x - LYRIC_FOCUS_PAD, top, f.right - f.x + 2 * LYRIC_FOCUS_PAD, 2 * LYRIC_FOCUS_HALF_H, 4);
  ctx.globalAlpha = f.dragging ? 0.22 : 0.1;
  ctx.fillStyle = p.accent;
  ctx.fill();
  ctx.globalAlpha = 1;
  if (f.dragging) {
    ctx.fillStyle = p.accent;
    ctx.fillRect(f.x, midY + LYRIC_FOCUS_HALF_H - 2, f.right - f.x, 2);
  }
  ctx.restore();
}

/** Lyric characters at their layout x, with centred `·` dots across stretched gaps. */
function drawLyricStrip(ctx: CanvasRenderingContext2D, model: SheetRenderModel): void {
  const p = model.palette;
  const midY = model.vLayout.lyricStripY + LYRIC_STRIP_HEIGHT / 2;

  ctx.font = LYRIC_FONT;
  ctx.textBaseline = 'middle';

  for (const entry of model.charLayout) {
    ctx.textAlign = 'left';
    ctx.fillStyle = p.inkPrimary;
    ctx.fillText(entry.char, entry.x, midY);

    const dots = stretchDotXs(entry);
    if (dots.length > 0) {
      ctx.textAlign = 'center';
      ctx.fillStyle = p.inkMuted;
      for (const dx of dots) {
        ctx.fillText(DOT_CHAR, dx, midY);
      }
    }
  }
}

/**
 * Chord names along the top of the lyric strip, one per stack, at the stack's x (SPEC-v3 §6.4 keeps
 * the status band for measures and difficulty, so the chords sit below the grid, above the lyric).
 */
function drawChordLabels(ctx: CanvasRenderingContext2D, model: SheetRenderModel): void {
  const labels = chordLabelsForNotes(model.notes);
  if (labels.length === 0) return;
  const p = model.palette;
  ctx.font = CHORD_FONT;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = p.inkPrimary;
  for (const label of labels) {
    ctx.fillText(label.name, label.x, model.vLayout.lyricStripY + CHORD_LABEL_TOP);
  }
}

function noteFill(p: Palette, isBlack: boolean, hand: Hand): string {
  if (isBlack) return hand === 'RH' ? p.noteBlackRh : p.noteBlackLh;
  return hand === 'RH' ? p.noteWhiteRh : p.noteWhiteLh;
}

function labelInk(p: Palette, isBlack: boolean): string {
  return isBlack ? p.bgSurface : p.inkPrimary;
}

function drawNotes(ctx: CanvasRenderingContext2D, model: SheetRenderModel): void {
  const p = model.palette;
  let selected: { note: NoteSpan; rect: BlockRect } | null = null;

  for (const note of model.notes) {
    const rect = noteBlockRect(note, model.subLanes.get(note.id), model.vLayout);
    const isBlack = isBlackKey(note.midi);

    // Hard offset shadow (2px 2px 0px ink), then the block with a 1.5px ink border.
    roundRectPath(ctx, rect.x + NOTE_HARD_SHADOW, rect.y + NOTE_HARD_SHADOW, rect.w, rect.h, NOTE_RADIUS);
    ctx.fillStyle = p.inkPrimary;
    ctx.fill();

    roundRectPath(ctx, rect.x, rect.y, rect.w, rect.h, NOTE_RADIUS);
    ctx.fillStyle = noteFill(p, isBlack, note.hand);
    ctx.fill();
    ctx.lineWidth = NOTE_BORDER_WIDTH;
    ctx.strokeStyle = p.inkPrimary;
    ctx.stroke();

    // Selected but not active: a light tint only, so the outline marks the one active note.
    if (model.selectedIds.has(note.id) && note.id !== model.activeId) {
      roundRectPath(ctx, rect.x, rect.y, rect.w, rect.h, NOTE_RADIUS);
      ctx.globalAlpha = SELECTED_TINT_ALPHA;
      ctx.fillStyle = p.accent;
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    const showBadge = rect.w >= HAND_BADGE_MIN_BLOCK_W && rect.h >= HAND_BADGE_SIZE;
    drawNoteLabel(ctx, p, note, rect, isBlack, showBadge);
    if (showBadge) drawHandBadge(ctx, p, note, rect);

    if (note.id === model.activeId) {
      selected = { note, rect };
    }
  }

  if (selected) {
    const r = selected.rect;
    const g = SELECTION_GAP;
    roundRectPath(ctx, r.x - g, r.y - g, r.w + 2 * g, r.h + 2 * g, NOTE_RADIUS + 2);
    ctx.lineWidth = SELECTION_WIDTH;
    ctx.strokeStyle = p.accent;
    ctx.stroke();
  }
}

function drawNoteLabel(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  note: NoteSpan,
  rect: BlockRect,
  isBlack: boolean,
  reserveBadge: boolean,
): void {
  if (rect.h < MIN_LABEL_HEIGHT || rect.w < MIN_LABEL_WIDTH) return;

  const text = midiLabel(note.midi, note.accidental);
  ctx.font = NOTE_LABEL_FONT;
  const reserve = reserveBadge ? HAND_BADGE_SIZE + HAND_BADGE_INSET * 2 : 0;
  if (ctx.measureText(text).width > rect.w - LABEL_PADDING_X * 2 - reserve) return;

  ctx.fillStyle = labelInk(p, isBlack);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, rect.x + LABEL_PADDING_X, rect.y + rect.h / 2);
}

/** Small R or L tag at the right edge of a block: terracotta for RH, cobalt-slate for LH (§6.4). */
function drawHandBadge(ctx: CanvasRenderingContext2D, p: Palette, note: NoteSpan, rect: BlockRect): void {
  const x = rect.x + rect.w - HAND_BADGE_SIZE - HAND_BADGE_INSET;
  const y = rect.y + (rect.h - HAND_BADGE_SIZE) / 2;

  roundRectPath(ctx, x, y, HAND_BADGE_SIZE, HAND_BADGE_SIZE, 3);
  ctx.fillStyle = note.hand === 'RH' ? p.rhBadge : p.lhBadge;
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = p.inkPrimary;
  ctx.stroke();

  ctx.font = HAND_BADGE_FONT;
  ctx.fillStyle = p.bgSurface;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(note.hand === 'RH' ? 'R' : 'L', x + HAND_BADGE_SIZE / 2, y + HAND_BADGE_SIZE / 2 + 0.5);
}

/** Dashed red frame around every note of an impossible cluster (SPEC-v3 §6.4). */
function drawImpossibleBoxes(ctx: CanvasRenderingContext2D, model: SheetRenderModel): void {
  for (const a of model.assessments) {
    if (a.level !== 'impossible') continue;
    // One frame per hand, so a frame never spans the divider between the bands.
    for (const hand of ['RH', 'LH'] as const) {
      const rects: BlockRect[] = [];
      for (const note of model.notes) {
        if (note.hand === hand && a.noteIds.includes(note.id)) {
          rects.push(noteBlockRect(note, model.subLanes.get(note.id), model.vLayout));
        }
      }
      if (rects.length === 0) continue;

      const pad = IMPOSSIBLE_BOX_PAD;
      const left = Math.min(...rects.map((r) => r.x)) - pad;
      const top = Math.min(...rects.map((r) => r.y)) - pad;
      const right = Math.max(...rects.map((r) => r.x + r.w)) + pad;
      const bottom = Math.max(...rects.map((r) => r.y + r.h)) + pad;

      ctx.save();
      ctx.setLineDash([5, 3]);
      ctx.lineWidth = IMPOSSIBLE_BOX_WIDTH;
      ctx.strokeStyle = model.palette.diffImpossibleBg;
      roundRectPath(ctx, left, top, right - left, bottom - top, NOTE_RADIUS + 2);
      ctx.stroke();
      ctx.restore();
    }
  }
}

function pillColors(p: Palette, level: DifficultyLevel): { bg: string; ink: string; border: string } {
  if (level === 'easy') return { bg: p.diffEasyBg, ink: p.diffEasyInk, border: p.diffEasyInk };
  if (level === 'medium') return { bg: p.diffMediumBg, ink: p.diffMediumInk, border: p.diffMediumInk };
  if (level === 'hard') return { bg: p.diffHardBg, ink: p.diffHardInk, border: p.diffHardInk };
  return { bg: p.diffImpossibleBg, ink: p.diffImpossibleInk, border: p.diffImpossibleBg };
}

/** Which pill survives when two chords are too close for both (SPEC-v4 §5.3). */
const PILL_RANK: Record<DifficultyLevel, number> = { easy: 0, medium: 1, hard: 2, impossible: 3 };

/**
 * Difficulty pills along the bottom of the status band, one per simultaneous cluster,
 * anchored at the cluster's left edge (SPEC-v3 §6.4). Pills never cover each other.
 */
function drawDifficultyPills(ctx: CanvasRenderingContext2D, model: SheetRenderModel): void {
  const p = model.palette;
  const y = HEADER_BAND_H - PILL_H - 1;

  ctx.font = PILL_FONT;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const pills = model.assessments.map((a) => {
    const w = ctx.measureText(a.badge).width + PILL_PAD_X * 2;
    const x = clamp(a.x, CONTENT_X, Math.max(CONTENT_X, model.cssWidth - w - 2));
    return { a, x, w, rank: PILL_RANK[a.level] };
  });
  for (const { a, x, w } of fitPills(pills)) {
    const colours = pillColors(p, a.level);

    roundRectPath(ctx, x, y, w, PILL_H, PILL_H / 2);
    ctx.fillStyle = colours.bg;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = colours.border;
    ctx.stroke();

    ctx.fillStyle = colours.ink;
    ctx.fillText(a.badge, x + PILL_PAD_X, y + PILL_H / 2 + 0.5);
  }
}

/** Dashed box of a shift-drag selection, drawn over the notes. */
function drawMarquee(ctx: CanvasRenderingContext2D, model: SheetRenderModel): void {
  const m = model.marquee;
  if (!m || (m.w === 0 && m.h === 0)) return;
  const p = model.palette;
  ctx.save();
  ctx.globalAlpha = 0.12;
  ctx.fillStyle = p.inkPrimary;
  ctx.fillRect(m.x, m.y, m.w, m.h);
  ctx.globalAlpha = 1;
  ctx.setLineDash([4, 3]);
  ctx.lineWidth = 1;
  ctx.strokeStyle = p.inkPrimary;
  ctx.strokeRect(m.x + 0.5, m.y + 0.5, m.w, m.h);
  ctx.restore();
}

function drawGhost(ctx: CanvasRenderingContext2D, model: SheetRenderModel): void {
  const g = model.ghost;
  if (!g) return;
  const p = model.palette;
  const block = noteRowSpan({ midi: g.midi, hand: g.bandHand }, undefined, model.vLayout);
  const isBlack = isBlackKey(g.midi);

  ctx.save();
  ctx.globalAlpha = GHOST_ALPHA;
  roundRectPath(ctx, g.x, block.y, g.width, block.h, NOTE_RADIUS);
  ctx.fillStyle = noteFill(p, isBlack, g.hand);
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.setLineDash([4, 3]);
  ctx.lineWidth = 1;
  ctx.strokeStyle = p.inkMuted;
  roundRectPath(ctx, g.x, block.y, g.width, block.h, NOTE_RADIUS);
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.globalAlpha = GHOST_LABEL_ALPHA;
  ctx.font = NOTE_LABEL_FONT;
  ctx.fillStyle = labelInk(p, isBlack);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(g.label, g.x + LABEL_PADDING_X, block.y + block.h / 2);
  ctx.restore();
}

function drawPlayhead(ctx: CanvasRenderingContext2D, model: SheetRenderModel): void {
  if (model.playheadX === null) return;
  ctx.fillStyle = model.palette.accent;
  ctx.fillRect(model.playheadX - PLAYHEAD_WIDTH / 2, 0, PLAYHEAD_WIDTH, model.vLayout.canvasHeight);
}

function drawStretchBadge(ctx: CanvasRenderingContext2D, model: SheetRenderModel): void {
  const b = model.stretchBadge;
  if (!b) return;
  const p = model.palette;

  ctx.font = BADGE_FONT;
  const height = 18;
  const width = ctx.measureText(STRETCH_BADGE_TEXT).width + 16;
  const x = clamp(b.x + 12, 2, Math.max(2, model.cssWidth - width - 2));
  const y = clamp(b.y - 26, 2, Math.max(2, model.vLayout.canvasHeight - height - 2));

  roundRectPath(ctx, x, y, width, height, height / 2);
  ctx.fillStyle = p.bgSurface;
  ctx.fill();
  ctx.lineWidth = NOTE_BORDER_WIDTH;
  ctx.strokeStyle = p.inkPrimary;
  ctx.stroke();

  ctx.fillStyle = p.inkPrimary;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(STRETCH_BADGE_TEXT, x + width / 2, y + height / 2 + 0.5);
}

/** Rounded-rectangle path built with arcTo, so it works in every canvas implementation. */
export function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
