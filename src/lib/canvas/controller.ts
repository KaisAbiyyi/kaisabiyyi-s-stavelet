// Keyline — pointer and keyboard state machine for one sheet lane (SPEC.md §6.3, §6.4, §7; SPEC-v2 A.7).
// Mutates the live SheetLine supplied by the host, redraws through renderer.ts, and reports
// each edit so the host can persist it and group it into one undo step.

import { tick } from 'svelte';
import { playNote, resumeAudio } from '../audio';
import {
  CONTENT_X,
  GUTTER_W,
  HEADER_BAND_H,
  assignSubLanes,
  buildCharLayout,
  computeCanvasWidth,
  computeLyricDrag,
  computeStretchResize,
  gapKeyBefore,
  lyricSegments,
  noteOnsets,
  segmentSpan,
  setGap,
  type LyricDragStart,
  type LyricSegment,
  computePitchRanges,
  computeVerticalLayout,
  createLyricMeasurer,
  dragSemitones,
  isOnResizeHandle,
  normalResizeWidth,
  removeNoteWithStretchCleanup,
  resolveStretchAnchor,
  rowTopY,
  snapshotDownstream,
  wordEndAnchor,
  type StretchResizeStart,
  type TextMeasurer,
  yToCell,
} from '../layout';
import { analyzeLinePlayability } from '../ergonomics';
import {
  clamp,
  clampMidi,
  isBlackKey,
  midiLabel,
  shiftOctave,
  snapStepPx,
  snapWidth,
  snapX,
} from '../music';
import type {
  AccidentalPref,
  BandRanges,
  CharLayout,
  Hand,
  NoteSpan,
  SheetLine,
  SnapDivision,
  SubLaneAssignment,
  VerticalLayout,
} from '../types';
import {
  drawSheet,
  fitCanvas,
  noteBlockRect,
  readPalette,
  type GhostPreview,
  type LyricFocus,
  type MarqueeRect,
  type Palette,
  type Point,
  type SheetRenderModel,
} from './renderer';

/** Idle time after the last wheel tick before the octave-scroll undo step is closed. */
const WHEEL_SESSION_MS = 350;

/** Width of a newly created note: an eighth note (1/2 beat), or the snap step when that is wider (SPEC-v3 §5.2). */
const NOTE_CREATE_MIN_WIDTH = 40;

/** Services the controller needs from the surrounding app (store, toolbar state). */
export interface LaneHost {
  /** The live line object. The controller mutates it in place. */
  getLine(): SheetLine;
  /** Width of the scroll container in CSS px; the canvas grows past it when needed. */
  getContainerWidth(): number;
  /** The toolbar octave, whose rows every line shows. */
  getActiveOctave(): number;
  /** The fixed RH/LH toolbar choice, or null when a new note takes the hand of the clicked band. */
  getForcedHand(): Hand | null;
  /** Ids of the selected notes on this line; empty when nothing on this line is selected. */
  getSelectedIds(): readonly string[];
  /** Replaces the selection on this line. An empty list clears it. */
  setSelectedIds(ids: string[]): void;
  /** Reports the sheet x of every grid press, so a paste can land where the user last pressed. */
  onPointerX?(x: number): void;
  getActiveAccidental(): AccidentalPref;
  /** Active rhythmic snap division (SPEC-v3 §5.1). Move, resize and placement snap to it unless Alt is held. */
  getSnapDivision(): SnapDivision;
  /** Opens one undo step before a mutation. */
  beginEdit(): void;
  /** Closes the undo step. `changed` is false when nothing was modified, so the step can be discarded. */
  endEdit(changed: boolean): void;
  /** Called after every mutation so the host can persist and re-render dependent UI. */
  onChange(): void;
}

type Hit = { kind: 'edge'; noteId: string } | { kind: 'body'; noteId: string } | { kind: 'empty' };

interface LaneLayout {
  charLayout: CharLayout[];
  subLanes: Map<string, SubLaneAssignment>;
  vLayout: VerticalLayout;
  canvasWidth: number;
}

interface MoveGesture {
  kind: 'move';
  noteId: string;
  grabOffsetX: number;
  /**
   * Notes that move together, in time and pitch: the whole selection when the grabbed note is part of
   * a multi-selection, otherwise the grabbed note alone.
   */
  group: Array<{ id: string; startX: number; startMidi: number }>;
  /** x of the grabbed note when the drag started. */
  primaryStartX: number;
  /** Pointer distance below the top of the grabbed note's row, and pointer page Y, at drag start. */
  grabY: number;
  startPageY: number;
  /** Pointer x at drag start, and whether it has since travelled far enough to change time. */
  startPointerX: number;
  movesTime: boolean;
  changed: boolean;
}

interface ResizeGesture {
  kind: 'resize';
  noteId: string;
  startX: number;
  startWidth: number;
  /** The notes resized together: the whole selection when the grabbed note is in it, else just that note. */
  group: ReadonlyArray<{ id: string; startWidth: number }>;
  /** Non-null when the drag started with Ctrl/Cmd held: the lyric stretch mode. */
  stretch: StretchResizeStart | null;
  changed: boolean;
}

/** A shift-drag rectangle that selects notes. It changes the selection only, never the notes. */
interface MarqueeGesture {
  kind: 'marquee';
  origin: Point;
  current: Point;
  /** The selection before the drag, which the rectangle adds to. */
  base: readonly string[];
}

/** Dragging one lyric word (or hyphen syllable) along the lyric strip. Notes never move. */
interface LyricGesture {
  kind: 'lyric';
  segment: LyricSegment;
  drag: LyricDragStart;
  pointerStartX: number;
  /** Note start x the word currently sits on after snapping, for the guide line; null when not snapped. */
  snappedTo: number | null;
  changed: boolean;
}

type Gesture = MoveGesture | ResizeGesture | MarqueeGesture | LyricGesture;

/** Extra px either side of a lyric word that still grabs it. */
const LYRIC_HIT_PAD = 4;
/** A dragged word's start snaps to a note start within this many px (Alt bypasses). */
const LYRIC_SNAP_PX = 10;
const LYRIC_TOOLTIP = 'Drag to move this word · Shift: move the rest of the line with it · Alt: no snapping';

interface WheelSession {
  noteId: string;
  changed: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Pointer position of the last tick: the note changes rows, so a still pointer keeps its target. */
  clientX: number;
  clientY: number;
}

/** Pointer travel in px that ends a wheel session's hold on its note. */
const WHEEL_SLOP_PX = 4;

/** Horizontal pointer travel in px before a move drag changes time (SPEC-v4 §1.3). */
const TIME_DRAG_SLOP_PX = 4;

function makeNoteId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT';
}

function cursorFor(hit: Hit, p: Point, vLayout: VerticalLayout): string {
  if (hit.kind === 'edge') return 'ew-resize';
  if (hit.kind === 'body') return 'grab';
  if (p.x >= GUTTER_W && yToCell(p.y, vLayout) !== null) return 'crosshair';
  return 'default';
}

/** The rectangle spanned by two corners, whichever way round they are. */
function rectBetween(a: Point, b: Point): MarqueeRect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  };
}

export class SheetController {
  /** Attached lanes, and whether any of them has a pointer drag in progress. */
  private static readonly lanes = new Set<SheetController>();
  private static dragging = false;

  private readonly canvas: HTMLCanvasElement;
  private readonly host: LaneHost;
  private readonly measure: TextMeasurer;
  private palette: Palette;
  private cssWidth = 0;
  private cssHeight = 0;
  /** Pitch ranges last painted. Every lane keeps them while a drag runs, so no grid moves (SPEC-v4 §1.2). */
  private ranges: BandRanges | null = null;
  private gesture: Gesture | null = null;
  /** Rectangle of the marquee in progress, drawn over the notes. */
  private marquee: MarqueeRect | null = null;
  private pointer: Point | null = null;
  private ctrlHeld = false;
  private playheadX: number | null = null;
  private wheel: WheelSession | null = null;
  /** Alt held: rhythmic snapping is bypassed for the current move, resize or placement (SPEC-v3 §5.1). */
  private altHeld = false;
  /** Shift held during a lyric drag: the rest of the line moves with the dragged word. */
  private shiftHeld = false;
  private attached = false;

  constructor(canvas: HTMLCanvasElement, host: LaneHost) {
    this.canvas = canvas;
    this.host = host;

    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Keyline: 2D canvas context is unavailable');
    const rawMeasure = createLyricMeasurer(ctx);
    const cache = new Map<string, number>();
    this.measure = (ch: string): number => {
      const cached = cache.get(ch);
      if (cached !== undefined) return cached;
      const width = rawMeasure(ch);
      cache.set(ch, width);
      return width;
    };

    this.palette = readPalette(canvas);
  }

  // ---- Lifecycle ----------------------------------------------------------

  /** Registers pointer, wheel and keyboard listeners and paints the sheet. */
  attach(): void {
    if (this.attached) return;
    this.attached = true;
    SheetController.lanes.add(this);
    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);
    this.canvas.addEventListener('pointercancel', this.handlePointerUp);
    this.canvas.addEventListener('pointerleave', this.handlePointerLeave);
    this.canvas.addEventListener('wheel', this.handleWheel, { passive: false });
    window.addEventListener('keydown', this.handleWindowKeyDown);
    window.addEventListener('keyup', this.handleWindowKeyUp);
    window.addEventListener('blur', this.handleWindowBlur);
    this.draw();
  }

  /** Removes all listeners and closes any open undo step. */
  destroy(): void {
    if (!this.attached) return;
    this.attached = false;
    SheetController.lanes.delete(this);
    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvas.removeEventListener('pointermove', this.handlePointerMove);
    this.canvas.removeEventListener('pointerup', this.handlePointerUp);
    this.canvas.removeEventListener('pointercancel', this.handlePointerUp);
    this.canvas.removeEventListener('pointerleave', this.handlePointerLeave);
    this.canvas.removeEventListener('wheel', this.handleWheel);
    window.removeEventListener('keydown', this.handleWindowKeyDown);
    window.removeEventListener('keyup', this.handleWindowKeyUp);
    window.removeEventListener('blur', this.handleWindowBlur);
    this.endGesture();
    this.finishWheel();
  }

  // ---- Public API ---------------------------------------------------------

  /** Re-reads CSS tokens and repaints. Call after theme changes or external line edits. */
  refresh(): void {
    this.palette = readPalette(this.canvas);
    this.draw();
  }

  /** Moves the playhead line, or hides it with null. */
  setPlayhead(x: number | null): void {
    this.playheadX = x;
    this.draw();
  }

  /** Drops the selection without touching notes. */
  clearSelection(): void {
    if (this.host.getSelectedIds().length === 0) return;
    this.setSelection([]);
    this.draw();
  }

  /** Removes every selected note. Returns false when none of this line's notes is selected. */
  deleteSelected(): boolean {
    const line = this.host.getLine();
    const ids = this.selectedIdsOnLine(line);
    if (ids.length === 0) return false;
    this.beginAction();
    // Each removal also drops its lyric stretch when that note was the last one owning it (SPEC-v3 §4.2).
    for (const id of ids) removeNoteWithStretchCleanup(line, id, this.measure);
    this.setSelection([]);
    this.host.endEdit(true);
    this.commit();
    return true;
  }

  /**
   * Keyboard shortcuts for the selected notes (§7): Delete/Backspace, ArrowUp/Down,
   * A (sharp/flat), H (hand). Returns true when the key was handled.
   * Ignores keys typed into inputs and keys with Ctrl/Cmd/Alt (those belong to the app).
   */
  handleKeyDown(e: KeyboardEvent): boolean {
    if (isEditableTarget(e.target)) return false;
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    // Pitch and hand keys wait for a drag to end: the painted rows are fixed while it runs.
    if (this.gesture !== null && ['ArrowUp', 'ArrowDown', 'h', 'H'].includes(e.key)) return true;

    switch (e.key) {
      case 'Delete':
      case 'Backspace':
        return this.deleteSelected();
      case 'ArrowUp':
        return this.shiftSelectedOctave(1);
      case 'ArrowDown':
        return this.shiftSelectedOctave(-1);
      case 'a':
      case 'A':
        return this.toggleSelectedAccidental();
      case 'h':
      case 'H':
        return this.toggleSelectedHand();
      default:
        return false;
    }
  }

  // ---- Layout and rendering -----------------------------------------------

  /** Pitch ranges follow the notes, except during a drag, when the painted ones are kept. */
  private computeLayout(line: SheetLine): LaneLayout {
    const charLayout = buildCharLayout(line, this.measure);
    const subLanes = assignSubLanes(line.notes);
    if (!SheetController.dragging || this.ranges === null) {
      this.ranges = computePitchRanges(line.notes, this.host.getActiveOctave());
    }
    return {
      charLayout,
      subLanes,
      vLayout: computeVerticalLayout(this.ranges),
      canvasWidth: computeCanvasWidth(this.host.getContainerWidth(), line.notes, charLayout),
    };
  }

  private draw(): void {
    const line = this.host.getLine();
    const layout = this.computeLayout(line);
    this.cssWidth = layout.canvasWidth;
    this.cssHeight = layout.vLayout.canvasHeight;

    const model: SheetRenderModel = {
      cssWidth: layout.canvasWidth,
      notes: line.notes,
      charLayout: layout.charLayout,
      subLanes: layout.subLanes,
      vLayout: layout.vLayout,
      selectedIds: new Set(this.host.getSelectedIds()),
      // The active note is the last one selected, the same note the inspector and the piano inserter follow.
      activeId: this.host.getSelectedIds()[this.host.getSelectedIds().length - 1] ?? null,
      marquee: this.marquee,
      lyricFocus: this.lyricFocusFor(line, layout),
      ghost: this.ghostFor(line, layout),
      stretchBadge: this.badgeFor(line, layout),
      playheadX: this.playheadX,
      palette: this.palette,
      snapStepPx: snapStepPx(this.host.getSnapDivision()),
      assessments: analyzeLinePlayability(line.notes),
    };

    const ctx = fitCanvas(this.canvas, layout.canvasWidth, layout.vLayout.canvasHeight);
    drawSheet(ctx, model);
  }

  private ghostFor(line: SheetLine, layout: LaneLayout): GhostPreview | null {
    const p = this.pointer;
    if (!p || this.gesture !== null || p.x < GUTTER_W) return null;
    const cell = yToCell(p.y, layout.vLayout);
    if (cell === null || this.hitTest(p, line, layout).kind !== 'empty') return null;

    return {
      x: snapX(p.x, this.host.getSnapDivision(), this.altHeld),
      width: this.creationWidth(),
      midi: cell.midi,
      bandHand: cell.hand,
      hand: this.host.getForcedHand() ?? cell.hand,
      label: midiLabel(cell.midi, this.host.getActiveAccidental()),
    };
  }

  /** The word being dragged, or the draggable word under the pointer. */
  private lyricFocusFor(line: SheetLine, layout: LaneLayout): LyricFocus | null {
    const g = this.gesture;
    if (g && g.kind === 'lyric') {
      const span = segmentSpan(g.segment, layout.charLayout);
      return { x: span.x, right: span.right, dragging: true, guideX: g.snappedTo };
    }
    if (g || !this.pointer) return null;
    const segment = this.segmentAt(this.pointer, line, layout);
    if (!segment) return null;
    const span = segmentSpan(segment, layout.charLayout);
    return { x: span.x, right: span.right, dragging: false, guideX: null };
  }

  /** The lyric word (or hyphen syllable) under a point in the lyric strip, or null. */
  private segmentAt(p: Point, line: SheetLine, layout: LaneLayout): LyricSegment | null {
    if (p.y < layout.vLayout.lyricStripY || p.y > layout.vLayout.canvasHeight) return null;
    for (const segment of lyricSegments(line.text)) {
      const span = segmentSpan(segment, layout.charLayout);
      if (p.x >= span.x - LYRIC_HIT_PAD && p.x <= span.right + LYRIC_HIT_PAD) return segment;
    }
    return null;
  }

  private badgeFor(line: SheetLine, layout: LaneLayout): Point | null {
    const p = this.pointer;
    if (!p || !this.ctrlHeld) return null;
    if (this.gesture !== null) {
      return this.gesture.kind === 'resize' && this.gesture.stretch !== null ? p : null;
    }
    return this.hitTest(p, line, layout).kind === 'edge' ? p : null;
  }

  // ---- Hit testing ---------------------------------------------------------

  /** Resize handles take priority over bodies. Later notes are on top, so they are tested first. */
  private hitTest(p: Point, line: SheetLine, layout: LaneLayout): Hit {
    if (p.y < 0 || p.y >= layout.vLayout.gridHeight || p.x < GUTTER_W) return { kind: 'empty' };

    for (let i = line.notes.length - 1; i >= 0; i--) {
      const note = line.notes[i];
      const rect = noteBlockRect(note, layout.subLanes.get(note.id), layout.vLayout);
      if (isOnResizeHandle(note, p.x) && p.y >= rect.y - 1 && p.y < rect.y + rect.h + 1) {
        return { kind: 'edge', noteId: note.id };
      }
    }

    for (let i = line.notes.length - 1; i >= 0; i--) {
      const note = line.notes[i];
      const rect = noteBlockRect(note, layout.subLanes.get(note.id), layout.vLayout);
      if (p.x >= note.x && p.x <= note.x + note.width && p.y >= rect.y - 1 && p.y < rect.y + rect.h + 1) {
        return { kind: 'body', noteId: note.id };
      }
    }

    return { kind: 'empty' };
  }

  // ---- Selection and undo grouping ----------------------------------------

  private setSelection(ids: string[]): void {
    this.host.setSelectedIds(ids);
  }

  private isSelected(id: string): boolean {
    return this.host.getSelectedIds().includes(id);
  }

  /** Selected ids that exist on this line, in line order. */
  private selectedIdsOnLine(line: SheetLine): string[] {
    const selected = new Set(this.host.getSelectedIds());
    return line.notes.filter((n) => selected.has(n.id)).map((n) => n.id);
  }

  /** The selected notes of this line, in line order. */
  private selectedNotes(): NoteSpan[] {
    const line = this.host.getLine();
    const selected = new Set(this.host.getSelectedIds());
    return line.notes.filter((n) => selected.has(n.id));
  }

  /** Opens an undo step, first closing any open wheel step. */
  private beginAction(): void {
    this.finishWheel();
    this.host.beginEdit();
  }

  /** Repaints and reports the change to the host. */
  private commit(): void {
    this.draw();
    this.host.onChange();
  }

  private endGesture(): void {
    const g = this.gesture;
    if (!g) return;
    this.gesture = null;
    SheetController.dragging = false;
    this.marquee = null;
    // A marquee opened no undo step, because it changes only the selection.
    if (g.kind !== 'marquee') this.host.endEdit(g.changed);
    // Ranges were held during the drag: every lane now fits its notes again.
    for (const lane of SheetController.lanes) lane.draw();
  }

  private startGesture(gesture: Gesture): void {
    this.gesture = gesture;
    SheetController.dragging = true;
  }

  private startWheel(noteId: string, e: WheelEvent): WheelSession {
    this.host.beginEdit();
    const session: WheelSession = { noteId, changed: false, timer: undefined, clientX: e.clientX, clientY: e.clientY };
    this.wheel = session;
    return session;
  }

  private finishWheel(): void {
    const session = this.wheel;
    if (!session) return;
    this.wheel = null;
    if (session.timer !== undefined) clearTimeout(session.timer);
    this.host.endEdit(session.changed);
  }

  // ---- Pointer handling -----------------------------------------------------

  /** Pointer position in sheet coordinates (CSS px, origin at the canvas top-left). */
  private localPoint(e: MouseEvent): Point {
    const rect = this.canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? this.cssWidth / rect.width : 1;
    const scaleY = rect.height > 0 ? this.cssHeight / rect.height : 1;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  }

  /** Width for a new note: 40px, or the active snap step when that is wider (SPEC-v3 §5.2). */
  private creationWidth(): number {
    return Math.max(NOTE_CREATE_MIN_WIDTH, snapStepPx(this.host.getSnapDivision()));
  }

  /**
   * A gap binds to a whole word: when the anchor sits inside a word, the gap moves to that word's end
   * (its px go with it when no other note shares the old gap). Returns the anchor to use.
   */
  private bindGapToWord(line: SheetLine, note: NoteSpan, anchor: number): number {
    const end = wordEndAnchor(line.text, anchor);
    if (end === anchor) return anchor;
    const px = line.stretches[anchor] ?? 0;
    const sharedWithOthers = line.notes.some((n) => n !== note && n.stretchAnchor === anchor);
    if (px > 0 && sharedWithOthers) return anchor;
    if (px > 0) {
      delete line.stretches[anchor];
      line.stretches[end] = (line.stretches[end] ?? 0) + px;
    }
    return end;
  }

  private snapshotStretch(line: SheetLine, note: NoteSpan, layout: LaneLayout): StretchResizeStart {
    const startRight = note.x + note.width;
    // The owned gap is remembered on the note, so later shrinks and deletes target the same word (SPEC-v3 §4.1).
    const resolved = resolveStretchAnchor(line, note, layout.charLayout);
    const anchorIndex = resolved >= 0 ? this.bindGapToWord(line, note, resolved) : -1;
    if (anchorIndex >= 0) note.stretchAnchor = anchorIndex;
    return {
      startWidth: note.width,
      anchorIndex,
      initialStretch: anchorIndex >= 0 ? (line.stretches[anchorIndex] ?? 0) : 0,
      downstream: snapshotDownstream(line.notes, note.id, startRight),
    };
  }

  /** Opens one undo step and snapshots the gaps either side of the grabbed lyric word. */
  private startLyricDrag(line: SheetLine, layout: LaneLayout, segment: LyricSegment, p: Point, pointerId: number): void {
    const segments = lyricSegments(line.text);
    const next = segments[segments.findIndex((s) => s.start === segment.start) + 1];
    const gapKey = gapKeyBefore(segment);
    const nextKey = next ? gapKeyBefore(next) : null;

    this.host.beginEdit();
    this.canvas.setPointerCapture(pointerId);
    this.startGesture({
      kind: 'lyric',
      segment,
      drag: {
        gapKey,
        initialGap: line.stretches[gapKey] ?? 0,
        startX: segmentSpan(segment, layout.charLayout).x,
        nextKey,
        nextInitial: nextKey === null ? 0 : (line.stretches[nextKey] ?? 0),
      },
      pointerStartX: p.x,
      snappedTo: null,
      changed: false,
    });
    this.canvas.style.cursor = 'grabbing';
    this.draw();
  }

  /**
   * Moves the dragged word so its start follows the pointer, snapping to the nearest note start.
   * Alone, the next word stays put until the dragged one reaches it; with Shift the rest moves along.
   */
  private applyLyricDrag(g: LyricGesture, p: Point): void {
    const line = this.host.getLine();
    const wanted = g.drag.startX + (p.x - g.pointerStartX);

    let snap: number | null = null;
    if (!this.altHeld) {
      for (const x of noteOnsets(line.notes)) {
        const d = Math.abs(x - wanted);
        if (d <= LYRIC_SNAP_PX && (snap === null || d < Math.abs(snap - wanted))) snap = x;
      }
    }

    const r = computeLyricDrag(g.drag, snap ?? wanted, this.shiftHeld);
    const landedX = g.drag.startX + (r.gap - g.drag.initialGap);
    g.snappedTo = snap !== null && Math.abs(landedX - snap) < 0.5 ? snap : null;

    const before = line.stretches[g.drag.gapKey] ?? 0;
    const nextBefore = g.drag.nextKey === null ? 0 : (line.stretches[g.drag.nextKey] ?? 0);
    const moved = Math.abs(r.gap - before) > 0.01 || (r.nextGap !== null && Math.abs(r.nextGap - nextBefore) > 0.01);
    if (!moved) {
      this.draw();
      return;
    }

    if (!g.changed) {
      // A gap moved by hand belongs to the lyric now, not to the note that once pushed it open.
      for (const note of line.notes) {
        if (note.stretchAnchor === g.drag.gapKey || note.stretchAnchor === g.drag.nextKey) delete note.stretchAnchor;
      }
    }
    g.changed = true;
    setGap(line.stretches, g.drag.gapKey, r.gap);
    if (r.nextGap !== null && g.drag.nextKey !== null) setGap(line.stretches, g.drag.nextKey, r.nextGap);
    this.commit();
  }

  /**
   * Runs a press or release and then scrolls the page so the row at `localY` stays where it was on
   * screen, whether rows were added or removed above it or content above the canvas changed height.
   */
  private holdRow(localY: number, change: () => void): void {
    const cell = this.ranges ? yToCell(localY, computeVerticalLayout(this.ranges)) : null;
    // Top of that row inside the canvas; the lyric strip when the pointer is over it.
    const offset = (): number => {
      if (!this.ranges) return 0;
      const vLayout = computeVerticalLayout(this.ranges);
      if (cell) return rowTopY(vLayout.bands[cell.hand], cell.midi);
      return localY >= HEADER_BAND_H ? vLayout.lyricStripY : 0;
    };
    const before = this.canvas.getBoundingClientRect().top + offset();
    change();
    // After Svelte has applied the change and before the next paint.
    void tick().then(() => {
      if (!this.attached) return;
      const delta = this.canvas.getBoundingClientRect().top + offset() - before;
      if (Math.abs(delta) < 1) return;
      const scrolled = window.scrollY;
      window.scrollBy(0, delta);
      // A drag measures pitch from page Y, so that scroll is not a pointer movement.
      if (this.gesture?.kind === 'move') this.gesture.startPageY += window.scrollY - scrolled;
    });
  }

  private readonly handlePointerDown = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    this.ctrlHeld = e.ctrlKey || e.metaKey;
    this.altHeld = e.altKey;
    this.finishWheel();
    void resumeAudio();

    const p = this.localPoint(e);
    this.pointer = p;
    this.holdRow(p.y, () => this.press(e, p));
  };

  private press(e: PointerEvent, p: Point): void {
    const line = this.host.getLine();
    const layout = this.computeLayout(line);
    this.shiftHeld = e.shiftKey;

    // A press on a lyric word starts dragging it along the strip.
    const segment = this.segmentAt(p, line, layout);
    if (segment) {
      this.startLyricDrag(line, layout, segment, p, e.pointerId);
      return;
    }

    // The status band above row C holds only difficulty pills, so clicks there place nothing.
    if (p.x < GUTTER_W || p.y < HEADER_BAND_H || p.y >= layout.vLayout.gridHeight) {
      this.setSelection([]);
      this.draw();
      return;
    }

    this.host.onPointerX?.(snapX(p.x, this.host.getSnapDivision(), e.altKey));
    const hit = this.hitTest(p, line, layout);

    if (hit.kind !== 'empty') {
      const note = line.notes.find((n) => n.id === hit.noteId);
      if (!note) return;

      // Shift-click adds or removes one note from the selection, and places nothing.
      if (e.shiftKey && hit.kind === 'body') {
        const ids = [...this.host.getSelectedIds()];
        const at = ids.indexOf(note.id);
        if (at >= 0) ids.splice(at, 1);
        else ids.push(note.id);
        this.setSelection(ids);
        this.draw();
        return;
      }

      // Grabbing any selected note keeps the selection together (move or resize); anything else selects its own note.
      if (!this.isSelected(note.id)) this.setSelection([note.id]);
      this.host.beginEdit();
      this.canvas.setPointerCapture(e.pointerId);

      if (hit.kind === 'edge') {
        const stretch = this.ctrlHeld ? this.snapshotStretch(line, note, layout) : null;
        const selected = this.selectedNotes();
        const group = selected.length > 1 && selected.some((n) => n.id === note.id)
          ? selected.map((n) => ({ id: n.id, startWidth: n.width }))
          : [{ id: note.id, startWidth: note.width }];
        this.startGesture({
          kind: 'resize',
          noteId: note.id,
          startX: p.x,
          startWidth: note.width,
          group,
          stretch,
          changed: false,
        });
        this.canvas.style.cursor = 'ew-resize';
      } else {
        playNote(note.midi);
        const selected = this.selectedNotes();
        const members = selected.length > 1 && selected.some((n) => n.id === note.id) ? selected : [note];
        this.startGesture({
          kind: 'move',
          noteId: note.id,
          grabOffsetX: p.x - note.x,
          group: members.map((n) => ({ id: n.id, startX: n.x, startMidi: n.midi })),
          primaryStartX: note.x,
          grabY: p.y - rowTopY(layout.vLayout.bands[note.hand], note.midi),
          startPageY: e.pageY,
          startPointerX: p.x,
          movesTime: false,
          changed: false,
        });
        this.canvas.style.cursor = 'grabbing';
      }
      this.draw();
      return;
    }

    // Shift-drag on empty grid: a marquee that adds the notes it touches to the selection.
    if (e.shiftKey) {
      this.startGesture({ kind: 'marquee', origin: p, current: p, base: [...this.host.getSelectedIds()] });
      this.canvas.setPointerCapture(e.pointerId);
      this.draw();
      return;
    }

    // The divider between the bands holds no pitch.
    const cell = yToCell(p.y, layout.vLayout);
    if (cell === null) {
      this.setSelection([]);
      this.draw();
      return;
    }

    // Empty cell: create a note of that row's pitch, in the clicked band unless a hand is forced.
    const note: NoteSpan = {
      id: makeNoteId(),
      midi: cell.midi,
      x: snapX(p.x, this.host.getSnapDivision(), e.altKey),
      width: this.creationWidth(),
      accidental: this.host.getActiveAccidental(),
      hand: this.host.getForcedHand() ?? cell.hand,
    };

    this.host.beginEdit();
    line.notes.push(note);
    this.setSelection([note.id]);
    playNote(cell.midi);

    // A forced hand can put the note in the other band, outside its painted range: no drag then, so
    // the grid can grow to show it.
    if (note.hand !== cell.hand) {
      this.host.endEdit(true);
      this.commit();
      return;
    }

    this.canvas.setPointerCapture(e.pointerId);
    this.startGesture({
      kind: 'move',
      noteId: note.id,
      grabOffsetX: 0,
      group: [{ id: note.id, startX: note.x, startMidi: note.midi }],
      primaryStartX: note.x,
      grabY: p.y - rowTopY(layout.vLayout.bands[note.hand], note.midi),
      startPageY: e.pageY,
      startPointerX: p.x,
      movesTime: false,
      changed: true,
    });
    this.canvas.style.cursor = 'grabbing';
    this.commit();
  }

  private readonly handlePointerMove = (e: PointerEvent): void => {
    this.ctrlHeld = e.ctrlKey || e.metaKey;
    this.altHeld = e.altKey;
    this.shiftHeld = e.shiftKey;
    const p = this.localPoint(e);
    this.pointer = p;

    if (this.gesture) {
      this.applyGesture(p, e.pageY);
      return;
    }

    const line = this.host.getLine();
    const layout = this.computeLayout(line);
    const onLyric = this.segmentAt(p, line, layout) !== null;
    const hit = this.hitTest(p, line, layout);
    this.canvas.style.cursor = onLyric ? 'grab' : cursorFor(hit, p, layout.vLayout);
    const tooltip = onLyric ? LYRIC_TOOLTIP : this.reasonAt(p, line);
    if (this.canvas.title !== tooltip) this.canvas.title = tooltip;
    this.draw();
  };

  /**
   * Tooltip for the status band: the playability reason of the chord that starts at the pointer or
   * last before it (SPEC-v4 §5.3).
   */
  private reasonAt(p: Point, line: SheetLine): string {
    if (p.y >= HEADER_BAND_H) return '';
    const assessments = analyzeLinePlayability(line.notes);
    for (let i = assessments.length - 1; i >= 0; i--) {
      const a = assessments[i];
      if (a.x <= p.x) return `${a.badge}: ${a.reason}`;
    }
    return '';
  }

  private readonly handlePointerUp = (e: PointerEvent): void => {
    if (this.canvas.hasPointerCapture(e.pointerId)) {
      this.canvas.releasePointerCapture(e.pointerId);
    }
    if (!this.gesture) return;
    this.holdRow(this.localPoint(e).y, () => {
      this.endGesture();
      this.canvas.style.cursor = '';
      this.draw();
    });
  };

  private readonly handlePointerLeave = (): void => {
    if (this.gesture) return;
    this.pointer = null;
    this.canvas.style.cursor = '';
    this.canvas.title = '';
    this.draw();
  };

  /** Applies the drag offset of the active gesture to the live line. */
  private applyGesture(p: Point, pageY: number): void {
    const g = this.gesture;
    if (!g) return;
    if (g.kind === 'marquee') {
      this.applyMarquee(g, p);
      return;
    }
    if (g.kind === 'lyric') {
      this.applyLyricDrag(g, p);
      return;
    }

    const line = this.host.getLine();
    const note = line.notes.find((n) => n.id === g.noteId);
    if (!note) {
      this.endGesture();
      this.draw();
      return;
    }

    if (g.kind === 'move') {
      // §7 + SPEC-v3 §5.1: move in X on the rhythmic grid (Alt bypasses); in Y by whole rows (SPEC-v4 §1.3).
      // Until then an off-grid note stays at its x during a vertical drag.
      g.movesTime ||= Math.abs(p.x - g.startPointerX) >= TIME_DRAG_SLOP_PX;
      const delta = g.movesTime
        ? snapX(p.x - g.grabOffsetX, this.host.getSnapDivision(), this.altHeld) - g.primaryStartX
        : 0;
      const members = g.group.flatMap((start) => {
        const member = line.notes.find((n) => n.id === start.id);
        return member ? [{ member, start }] : [];
      });

      // One semitone delta for the whole group, limited to the painted rows (all inside 21..108).
      // Page Y, so content that shifts the canvas during the drag does not change the pitch.
      const vLayout = this.computeLayout(line).vLayout;
      let low = Number.NEGATIVE_INFINITY;
      let high = Number.POSITIVE_INFINITY;
      for (const { member, start } of members) {
        low = Math.max(low, vLayout.bands[member.hand].low - start.startMidi);
        high = Math.min(high, vLayout.bands[member.hand].high - start.startMidi);
      }
      const semitones = clamp(dragSemitones(g.grabY, pageY - g.startPageY), Math.min(0, low), Math.max(0, high));

      for (const { member, start } of members) {
        const x = Math.max(CONTENT_X, start.startX + delta);
        const midi = clampMidi(start.startMidi + semitones);
        if (x !== member.x || midi !== member.midi) g.changed = true;
        member.x = x;
        if (midi !== member.midi) {
          member.midi = midi;
          if (member === note) playNote(midi);
        }
      }
    } else {
      const dx = p.x - g.startX;
      if (dx !== 0) g.changed = true;

      // Every note in the resize group takes the same width change (the grabbed note sets the step).
      const applyWidthDelta = (delta: number): void => {
        for (const member of g.group) {
          const target = line.notes.find((n) => n.id === member.id);
          if (target) target.width = normalResizeWidth(member.startWidth, delta);
        }
      };

      if (g.stretch) {
        // §6.3 Ctrl-resize: the group's widths and the lyric gap at the anchor move together,
        // and every downstream note shifts by the same applied delta.
        const r = computeStretchResize(g.stretch, dx);
        applyWidthDelta(r.appliedDelta);
        if (r.stretchIndex >= 0) {
          if (r.stretch === null) {
            delete line.stretches[r.stretchIndex];
          } else {
            line.stretches[r.stretchIndex] = r.stretch;
          }
        }
        for (const other of line.notes) {
          const nextX = r.downstreamX[other.id];
          if (nextX !== undefined) other.x = nextX;
        }
      } else {
        // Plain resize snaps the grabbed note to the rhythmic grid; the group gets the same step. No lyric moves.
        const snapped = snapWidth(g.startWidth + dx, this.host.getSnapDivision(), this.altHeld);
        applyWidthDelta(snapped - g.startWidth);
      }
    }

    this.commit();
  }

  /** Selects the notes the marquee touches, added to the selection from before the drag. */
  private applyMarquee(g: MarqueeGesture, p: Point): void {
    g.current = p;
    const rect = rectBetween(g.origin, p);
    this.marquee = rect;
    const line = this.host.getLine();
    const layout = this.computeLayout(line);
    const hits: string[] = [];
    for (const note of line.notes) {
      const r = noteBlockRect(note, layout.subLanes.get(note.id), layout.vLayout);
      const touches = r.x < rect.x + rect.w && r.x + r.w > rect.x && r.y < rect.y + rect.h && r.y + r.h > rect.y;
      if (touches) hits.push(note.id);
    }
    const next = [...new Set([...g.base, ...hits])];
    const current = this.host.getSelectedIds();
    const same = next.length === current.length && next.every((id, i) => id === current[i]);
    if (!same) this.setSelection(next);
    this.draw();
  }

  // ---- Wheel ----------------------------------------------------------------

  /** Wheel over a note changes its octave by ±1 and prevents page scroll. */
  private readonly handleWheel = (e: WheelEvent): void => {
    if (this.gesture !== null) return;
    const p = this.localPoint(e);
    const line = this.host.getLine();
    const held = this.wheel;
    let noteId: string;
    if (held && Math.hypot(e.clientX - held.clientX, e.clientY - held.clientY) <= WHEEL_SLOP_PX) {
      noteId = held.noteId;
    } else {
      const hit = this.hitTest(p, line, this.computeLayout(line));
      if (hit.kind === 'empty') return;
      noteId = hit.noteId;
    }

    const note = line.notes.find((n) => n.id === noteId);
    if (!note) return;
    e.preventDefault();
    if (e.deltaY === 0) return;

    if (this.wheel && this.wheel.noteId !== note.id) this.finishWheel();
    const session = this.wheel ?? this.startWheel(note.id, e);
    session.clientX = e.clientX;
    session.clientY = e.clientY;

    const next = shiftOctave(note.midi, e.deltaY < 0 ? 1 : -1);
    if (next !== note.midi) {
      note.midi = next;
      session.changed = true;
      playNote(next);
      this.commit();
    }

    if (session.timer !== undefined) clearTimeout(session.timer);
    session.timer = setTimeout(() => this.finishWheel(), WHEEL_SESSION_MS);
  };

  // ---- Keyboard ---------------------------------------------------------------

  /** Moves the selected notes by whole octaves. Used by the ArrowUp/ArrowDown keys and the lane inspector. */
  shiftSelectedOctave(delta: number): boolean {
    const notes = this.selectedNotes();
    if (notes.length === 0) return false;
    this.beginAction();
    let changed = false;
    for (const note of notes) {
      const next = shiftOctave(note.midi, delta);
      if (next !== note.midi) {
        note.midi = next;
        changed = true;
      }
    }
    if (changed) playNote(notes[notes.length - 1].midi);
    this.host.endEdit(changed);
    if (changed) this.commit();
    return true;
  }

  /** Switches the selected black keys between sharp and flat. Used by the A key and the lane inspector. */
  toggleSelectedAccidental(): boolean {
    const notes = this.selectedNotes().filter((n) => isBlackKey(n.midi));
    if (notes.length === 0) return false;
    this.beginAction();
    for (const note of notes) {
      note.accidental = note.accidental === 'sharp' ? 'flat' : 'sharp';
    }
    this.host.endEdit(true);
    this.commit();
    return true;
  }

  /** Sets every selected note to the opposite hand of the last selected one. Used by the H key and the lane inspector. */
  toggleSelectedHand(): boolean {
    const notes = this.selectedNotes();
    if (notes.length === 0) return false;
    const primary = notes[notes.length - 1];
    const target: Hand = primary.hand === 'RH' ? 'LH' : 'RH';
    this.beginAction();
    for (const note of notes) note.hand = target;
    this.host.endEdit(true);
    this.commit();
    return true;
  }

  private readonly handleWindowKeyDown = (e: KeyboardEvent): void => {
    this.syncCtrl(e);
    // Only the lane that holds the selection reacts to its keys.
    if (this.selectedIdsOnLine(this.host.getLine()).length === 0) return;
    if (this.handleKeyDown(e)) e.preventDefault();
  };

  private readonly handleWindowKeyUp = (e: KeyboardEvent): void => {
    this.syncCtrl(e);
  };

  private readonly handleWindowBlur = (): void => {
    this.altHeld = false;
    if (!this.ctrlHeld) return;
    this.ctrlHeld = false;
    this.draw();
  };

  private syncCtrl(e: KeyboardEvent): void {
    this.altHeld = e.altKey;
    const held = e.ctrlKey || e.metaKey;
    if (held === this.ctrlHeld) return;
    this.ctrlHeld = held;
    this.draw();
  }
}
