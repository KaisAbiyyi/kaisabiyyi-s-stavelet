// Keyline — pointer and keyboard state machine for one sheet lane (SPEC.md §6.3, §6.4, §7; SPEC-v2 A.7).
// Mutates the live SheetLine supplied by the host, redraws through renderer.ts, and reports
// each edit so the host can persist it and group it into one undo step.

import { playNote, resumeAudio } from '../audio';
import {
  CANVAS_HEIGHT,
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
  computeVerticalLayout,
  createLyricMeasurer,
  isOnResizeHandle,
  normalResizeWidth,
  removeNoteWithStretchCleanup,
  resolveStretchAnchor,
  snapshotDownstream,
  wordEndAnchor,
  type StretchResizeStart,
  type TextMeasurer,
  yToPitchSlotInLayout,
} from '../layout';
import { analyzeLinePlayability } from '../ergonomics';
import {
  isBlackKey,
  midiForSlot,
  midiLabel,
  shiftOctave,
  snapStepPx,
  snapWidth,
  snapX,
  withPitchClass,
} from '../music';
import type {
  AccidentalPref,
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
  getActiveOctave(): number;
  /** Hand for a new note at this pitch: the Auto rule for `midi`, or the fixed RH/LH choice (SPEC-v3 §6.2). */
  getActiveHand(midi: number): Hand;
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
   * Notes that move together. When the grab is on a note of a multi-selection this is the whole
   * selection, and they move in time only; otherwise it is the grabbed note alone, which also moves in pitch.
   */
  group: Array<{ id: string; startX: number }>;
  /** x of the grabbed note when the drag started. */
  primaryStartX: number;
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
}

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

function cursorFor(hit: Hit, p: Point, gridHeight: number): string {
  if (hit.kind === 'edge') return 'ew-resize';
  if (hit.kind === 'body') return 'grab';
  if (p.y >= HEADER_BAND_H && p.y < gridHeight && p.x >= GUTTER_W) return 'crosshair';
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
  private readonly canvas: HTMLCanvasElement;
  private readonly host: LaneHost;
  private readonly measure: TextMeasurer;
  private palette: Palette;
  private cssWidth = 0;
  private cssHeight = CANVAS_HEIGHT;
  /** Row bands held still while a move gesture runs, so rows never jitter mid-drag (SPEC-v2 A.7). */
  private frozenVLayout: VerticalLayout | null = null;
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

  /** Row bands come from the frozen layout during a move gesture, otherwise from the live sub-lanes. */
  private computeLayout(line: SheetLine): LaneLayout {
    const charLayout = buildCharLayout(line, this.measure);
    const subLanes = assignSubLanes(line.notes);
    return {
      charLayout,
      subLanes,
      vLayout: this.frozenVLayout ?? computeVerticalLayout(subLanes),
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
    if (!p || this.gesture !== null || p.y < HEADER_BAND_H || p.y >= layout.vLayout.gridHeight || p.x < GUTTER_W) {
      return null;
    }
    if (this.hitTest(p, line, layout).kind !== 'empty') return null;

    const slot = yToPitchSlotInLayout(p.y, layout.vLayout);
    const midi = midiForSlot(slot, this.host.getActiveOctave());
    return {
      x: snapX(p.x, this.host.getSnapDivision(), this.altHeld),
      width: this.creationWidth(),
      slotKey: slot.slotKey,
      isBlack: slot.isBlack,
      hand: this.host.getActiveHand(midi),
      label: midiLabel(midi, this.host.getActiveAccidental()),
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
      if (isOnResizeHandle(note, p.x) && p.y >= rect.y && p.y <= rect.y + rect.h) {
        return { kind: 'edge', noteId: note.id };
      }
    }

    for (let i = line.notes.length - 1; i >= 0; i--) {
      const note = line.notes[i];
      const rect = noteBlockRect(note, layout.subLanes.get(note.id), layout.vLayout);
      if (p.x >= note.x && p.x <= note.x + note.width && p.y >= rect.y && p.y <= rect.y + rect.h) {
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
    this.frozenVLayout = null;
    this.marquee = null;
    // A marquee opened no undo step, because it changes only the selection.
    if (g.kind !== 'marquee') this.host.endEdit(g.changed);
  }

  private startWheel(noteId: string): WheelSession {
    this.host.beginEdit();
    const session: WheelSession = { noteId, changed: false, timer: undefined };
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
    this.gesture = {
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
    };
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

  private readonly handlePointerDown = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    this.ctrlHeld = e.ctrlKey || e.metaKey;
    this.altHeld = e.altKey;
    this.finishWheel();
    void resumeAudio();

    const p = this.localPoint(e);
    this.pointer = p;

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
        this.gesture = {
          kind: 'resize',
          noteId: note.id,
          startX: p.x,
          startWidth: note.width,
          group,
          stretch,
          changed: false,
        };
        this.canvas.style.cursor = 'ew-resize';
      } else {
        playNote(note.midi);
        this.frozenVLayout = layout.vLayout;
        const selected = this.selectedNotes();
        const group = selected.length > 1 && selected.some((n) => n.id === note.id)
          ? selected.map((n) => ({ id: n.id, startX: n.x }))
          : [{ id: note.id, startX: note.x }];
        this.gesture = {
          kind: 'move',
          noteId: note.id,
          grabOffsetX: p.x - note.x,
          group,
          primaryStartX: note.x,
          changed: false,
        };
        this.canvas.style.cursor = 'grabbing';
      }
      this.draw();
      return;
    }

    // Shift-drag on empty grid: a marquee that adds the notes it touches to the selection.
    if (e.shiftKey) {
      this.gesture = { kind: 'marquee', origin: p, current: p, base: [...this.host.getSelectedIds()] };
      this.canvas.setPointerCapture(e.pointerId);
      this.draw();
      return;
    }

    // Empty grid: create a note at the active octave and let the pointer drag it.
    const slot = yToPitchSlotInLayout(p.y, layout.vLayout);
    const midi = midiForSlot(slot, this.host.getActiveOctave());
    const note: NoteSpan = {
      id: makeNoteId(),
      midi,
      x: snapX(p.x, this.host.getSnapDivision(), e.altKey),
      width: this.creationWidth(),
      accidental: this.host.getActiveAccidental(),
      hand: this.host.getActiveHand(midi),
    };

    this.host.beginEdit();
    this.frozenVLayout = layout.vLayout;
    line.notes.push(note);
    this.setSelection([note.id]);
    this.canvas.setPointerCapture(e.pointerId);
    playNote(midi);
    this.gesture = {
      kind: 'move',
      noteId: note.id,
      grabOffsetX: 0,
      group: [{ id: note.id, startX: note.x }],
      primaryStartX: note.x,
      changed: true,
    };
    this.canvas.style.cursor = 'grabbing';
    this.commit();
  };

  private readonly handlePointerMove = (e: PointerEvent): void => {
    this.ctrlHeld = e.ctrlKey || e.metaKey;
    this.altHeld = e.altKey;
    this.shiftHeld = e.shiftKey;
    const p = this.localPoint(e);
    this.pointer = p;

    if (this.gesture) {
      this.applyGesture(p);
      return;
    }

    const line = this.host.getLine();
    const layout = this.computeLayout(line);
    const onLyric = this.segmentAt(p, line, layout) !== null;
    const hit = this.hitTest(p, line, layout);
    this.canvas.style.cursor = onLyric ? 'grab' : cursorFor(hit, p, layout.vLayout.gridHeight);
    const tooltip = onLyric ? LYRIC_TOOLTIP : this.reasonAt(p, line);
    if (this.canvas.title !== tooltip) this.canvas.title = tooltip;
    this.draw();
  };

  /** Tooltip for the status band: the playability reason of the cluster under the pointer (SPEC-v3 §6.4). */
  private reasonAt(p: Point, line: SheetLine): string {
    if (p.y >= HEADER_BAND_H) return '';
    for (const a of analyzeLinePlayability(line.notes)) {
      if (p.x >= a.x && p.x <= a.rightX) return `${a.badge}: ${a.reason}`;
    }
    return '';
  }

  private readonly handlePointerUp = (e: PointerEvent): void => {
    if (this.canvas.hasPointerCapture(e.pointerId)) {
      this.canvas.releasePointerCapture(e.pointerId);
    }
    if (!this.gesture) return;
    this.endGesture();
    this.canvas.style.cursor = '';
    this.draw();
  };

  private readonly handlePointerLeave = (): void => {
    if (this.gesture) return;
    this.pointer = null;
    this.canvas.style.cursor = '';
    this.canvas.title = '';
    this.draw();
  };

  /** Applies the drag offset of the active gesture to the live line. */
  private applyGesture(p: Point): void {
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
      // §7 + SPEC-v3 §5.1: move in X on the rhythmic grid (Alt bypasses); snap in Y, keeping the octave.
      // The frozen layout is used here, so the pitch under the pointer does not shift while dragging.
      const layout = this.computeLayout(line);
      const nextX = snapX(p.x - g.grabOffsetX, this.host.getSnapDivision(), this.altHeld);
      if (g.group.length > 1) {
        // A multi-selection moves in time only, keeping its spacing and pitches.
        const delta = nextX - g.primaryStartX;
        for (const entry of g.group) {
          const member = line.notes.find((n) => n.id === entry.id);
          if (!member) continue;
          const x = Math.max(CONTENT_X, entry.startX + delta);
          if (x !== member.x) g.changed = true;
          member.x = x;
        }
      } else {
        const nextMidi = withPitchClass(note.midi, yToPitchSlotInLayout(p.y, layout.vLayout).pitchClass);
        if (nextX !== note.x || nextMidi !== note.midi) g.changed = true;
        note.x = nextX;
        if (nextMidi !== note.midi) {
          note.midi = nextMidi;
          playNote(nextMidi);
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
    const hit = this.hitTest(p, line, this.computeLayout(line));
    if (hit.kind === 'empty') return;

    const note = line.notes.find((n) => n.id === hit.noteId);
    if (!note) return;
    e.preventDefault();
    if (e.deltaY === 0) return;

    if (this.wheel && this.wheel.noteId !== note.id) this.finishWheel();
    const session = this.wheel ?? this.startWheel(note.id);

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
