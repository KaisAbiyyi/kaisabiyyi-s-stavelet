// Keyline — pointer and keyboard state machine for one sheet lane (SPEC.md §6.3, §6.4, §7; SPEC-v2 A.7).
// Mutates the live SheetLine supplied by the host, redraws through renderer.ts, and reports
// each edit so the host can persist it and group it into one undo step.

import { playNote, resumeAudio } from '../audio';
import {
  CANVAS_HEIGHT,
  GUTTER_W,
  HEADER_BAND_H,
  assignSubLanes,
  buildCharLayout,
  computeCanvasWidth,
  computeStretchResize,
  computeVerticalLayout,
  createLyricMeasurer,
  isOnResizeHandle,
  removeNoteWithStretchCleanup,
  resolveStretchAnchor,
  snapshotDownstream,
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
  /** Reports the selected note's id, or null when the selection clears, so the lane inspector can follow it. */
  onSelectionChange?(noteId: string | null): void;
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
  changed: boolean;
}

interface ResizeGesture {
  kind: 'resize';
  noteId: string;
  startX: number;
  startWidth: number;
  /** Non-null when the drag started with Ctrl/Cmd held: the lyric stretch mode. */
  stretch: StretchResizeStart | null;
  changed: boolean;
}

type Gesture = MoveGesture | ResizeGesture;

interface WheelSession {
  noteId: string;
  changed: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** Only one lane can own a note selection, so keyboard shortcuts act on one lane. */
let selectionOwner: SheetController | null = null;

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

export class SheetController {
  private readonly canvas: HTMLCanvasElement;
  private readonly host: LaneHost;
  private readonly measure: TextMeasurer;
  private palette: Palette;
  private cssWidth = 0;
  private cssHeight = CANVAS_HEIGHT;
  /** Row bands held still while a move gesture runs, so rows never jitter mid-drag (SPEC-v2 A.7). */
  private frozenVLayout: VerticalLayout | null = null;
  private selectedId: string | null = null;
  private gesture: Gesture | null = null;
  private pointer: Point | null = null;
  private ctrlHeld = false;
  private playheadX: number | null = null;
  private wheel: WheelSession | null = null;
  /** Alt held: rhythmic snapping is bypassed for the current move, resize or placement (SPEC-v3 §5.1). */
  private altHeld = false;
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
    if (selectionOwner === this) selectionOwner = null;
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

  getSelectedId(): string | null {
    return this.selectedId;
  }

  /** Drops the selection without touching notes. */
  clearSelection(): void {
    const had = this.selectedId !== null;
    this.selectedId = null;
    if (selectionOwner === this) selectionOwner = null;
    if (had) {
      this.host.onSelectionChange?.(null);
      this.draw();
    }
  }

  /** Removes the selected note. Returns false when nothing is selected. */
  deleteSelected(): boolean {
    const line = this.host.getLine();
    const id = this.selectedId;
    if (id === null || !line.notes.some((n) => n.id === id)) return false;
    this.beginAction();
    // Removes the note and, when it was the last note owning a lyric stretch, the stretch too (SPEC-v3 §4.2).
    removeNoteWithStretchCleanup(line, id, this.measure);
    this.setSelection(null);
    this.host.endEdit(true);
    this.commit();
    return true;
  }

  /**
   * Keyboard shortcuts for the selected note (§7): Delete/Backspace, ArrowUp/Down,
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
      selectedId: this.selectedId,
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

  private setSelection(id: string | null): void {
    if (id === null) {
      this.selectedId = null;
      if (selectionOwner === this) selectionOwner = null;
      this.host.onSelectionChange?.(null);
      return;
    }
    if (selectionOwner && selectionOwner !== this) selectionOwner.clearSelection();
    selectionOwner = this;
    this.selectedId = id;
    this.host.onSelectionChange?.(id);
  }

  private selectedNote(): NoteSpan | null {
    if (this.selectedId === null) return null;
    const id = this.selectedId;
    return this.host.getLine().notes.find((n) => n.id === id) ?? null;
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
    this.host.endEdit(g.changed);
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

  private snapshotStretch(line: SheetLine, note: NoteSpan, layout: LaneLayout): StretchResizeStart {
    const startRight = note.x + note.width;
    // The owned gap is remembered on the note, so later shrinks and deletes target the same character (SPEC-v3 §4.1).
    const anchorIndex = resolveStretchAnchor(line, note, layout.charLayout);
    if (anchorIndex >= 0) note.stretchAnchor = anchorIndex;
    return {
      startWidth: note.width,
      anchorIndex,
      initialStretch: anchorIndex >= 0 ? (line.stretches[anchorIndex] ?? 0) : 0,
      downstream: snapshotDownstream(line.notes, note.id, startRight),
    };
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
    // The status band above row C holds only difficulty pills, so clicks there place nothing.
    if (p.x < GUTTER_W || p.y < HEADER_BAND_H || p.y >= layout.vLayout.gridHeight) {
      this.setSelection(null);
      this.draw();
      return;
    }

    const hit = this.hitTest(p, line, layout);

    if (hit.kind !== 'empty') {
      const note = line.notes.find((n) => n.id === hit.noteId);
      if (!note) return;

      this.setSelection(note.id);
      this.host.beginEdit();
      this.canvas.setPointerCapture(e.pointerId);

      if (hit.kind === 'edge') {
        const stretch = this.ctrlHeld ? this.snapshotStretch(line, note, layout) : null;
        this.gesture = {
          kind: 'resize',
          noteId: note.id,
          startX: p.x,
          startWidth: note.width,
          stretch,
          changed: false,
        };
        this.canvas.style.cursor = 'ew-resize';
      } else {
        playNote(note.midi);
        this.frozenVLayout = layout.vLayout;
        this.gesture = { kind: 'move', noteId: note.id, grabOffsetX: p.x - note.x, changed: false };
        this.canvas.style.cursor = 'grabbing';
      }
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
    this.setSelection(note.id);
    this.canvas.setPointerCapture(e.pointerId);
    playNote(midi);
    this.gesture = { kind: 'move', noteId: note.id, grabOffsetX: 0, changed: true };
    this.canvas.style.cursor = 'grabbing';
    this.commit();
  };

  private readonly handlePointerMove = (e: PointerEvent): void => {
    this.ctrlHeld = e.ctrlKey || e.metaKey;
    this.altHeld = e.altKey;
    const p = this.localPoint(e);
    this.pointer = p;

    if (this.gesture) {
      this.applyGesture(p);
      return;
    }

    const line = this.host.getLine();
    const layout = this.computeLayout(line);
    const hit = this.hitTest(p, line, layout);
    this.canvas.style.cursor = cursorFor(hit, p, layout.vLayout.gridHeight);
    const tooltip = this.reasonAt(p, line);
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
      const nextMidi = withPitchClass(note.midi, yToPitchSlotInLayout(p.y, layout.vLayout).pitchClass);
      if (nextX !== note.x || nextMidi !== note.midi) g.changed = true;
      note.x = nextX;
      if (nextMidi !== note.midi) {
        note.midi = nextMidi;
        playNote(nextMidi);
      }
    } else {
      const dx = p.x - g.startX;
      if (dx !== 0) g.changed = true;

      if (g.stretch) {
        // §6.3 Ctrl-resize: note width and the lyric gap at the anchor move together,
        // and every downstream note shifts by the same applied delta.
        const r = computeStretchResize(g.stretch, dx);
        note.width = r.width;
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
        // Plain resize snaps to the rhythmic grid; the Ctrl stretch path keeps exact px so the gap stays exact.
        note.width = snapWidth(g.startWidth + dx, this.host.getSnapDivision(), this.altHeld);
      }
    }

    this.commit();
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

  /** Moves the selected note by whole octaves. Used by the ArrowUp/ArrowDown keys and the lane inspector. */
  shiftSelectedOctave(delta: number): boolean {
    const note = this.selectedNote();
    if (!note) return false;
    const next = shiftOctave(note.midi, delta);
    if (next !== note.midi) {
      this.beginAction();
      note.midi = next;
      playNote(next);
      this.host.endEdit(true);
      this.commit();
    }
    return true;
  }

  /** Switches the selected black key between sharp and flat. Used by the A key and the lane inspector. */
  toggleSelectedAccidental(): boolean {
    const note = this.selectedNote();
    if (!note || !isBlackKey(note.midi)) return false;
    this.beginAction();
    note.accidental = note.accidental === 'sharp' ? 'flat' : 'sharp';
    this.host.endEdit(true);
    this.commit();
    return true;
  }

  /** Switches the selected note between RH and LH. Used by the H key and the lane inspector. */
  toggleSelectedHand(): boolean {
    const note = this.selectedNote();
    if (!note) return false;
    this.beginAction();
    note.hand = note.hand === 'RH' ? 'LH' : 'RH';
    this.host.endEdit(true);
    this.commit();
    return true;
  }

  private readonly handleWindowKeyDown = (e: KeyboardEvent): void => {
    this.syncCtrl(e);
    if (selectionOwner !== this) return;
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
