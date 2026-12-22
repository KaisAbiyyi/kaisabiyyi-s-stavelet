<script lang="ts">
  import { untrack } from 'svelte';
  import { store } from '../lib/store.svelte';
  import { SheetController } from '../lib/canvas/controller';
  import { analyzeLinePlayability } from '../lib/ergonomics';
  import { formatBeatDuration, midiLabel } from '../lib/music';

  let { lineId }: { lineId: string } = $props();

  let canvas: HTMLCanvasElement | undefined = $state();
  let scroller: HTMLDivElement | undefined = $state();

  const line = $derived(store.findLine(lineId));
  const index = $derived(store.indexOfLine(lineId));
  const noteCount = $derived(line?.notes.length ?? 0);
  const stretchCount = $derived(Object.keys(line?.stretches ?? {}).length);
  /** Align needs a lyric and at least one note to align it to. */
  const canAlign = $derived((line?.text.trim() ?? '') !== '' && noteCount > 0);

  /** Summary of the line's difficulty: shown only when a HARD or IMPOSSIBLE chord exists (SPEC-v3 §8.3). */
  const difficulty = $derived.by((): { label: string; impossible: boolean } | null => {
    if (!line) return null;
    const assessments = analyzeLinePlayability(line.notes);
    if (assessments.some((a) => a.level === 'impossible')) return { label: '! IMPOSSIBLE', impossible: true };
    if (assessments.some((a) => a.level === 'hard')) return { label: 'HARD', impossible: false };
    return null;
  });

  /** The note selected on this lane, for the inspector bar. */
  /** Number of selected notes on this lane (0 when the selection is on another lane). */
  const selectedCount = $derived(store.selectedLineId === lineId ? store.selectedNoteIds.length : 0);

  /** The inspected note: the single selected note, not a multi-selection. */
  const selected = $derived.by(() => {
    if (!line || selectedCount !== 1 || store.selectedNoteId === null) return null;
    return line.notes.find((n) => n.id === store.selectedNoteId) ?? null;
  });

  const isPlayingHere = $derived(store.playing && store.playhead?.lineIndex === index);

  function togglePlayLine(): void {
    if (isPlayingHere) store.stopPlayback();
    else store.playLine(lineId);
  }

  // Non-reactive: the controller and the scroller width are plain imperative state.
  let controller: SheetController | null = null;
  let containerWidth = 0;

  // Create the controller once per canvas; destroy it when the lane unmounts.
  $effect(() => {
    const el = canvas;
    const box = scroller;
    if (!el || !box) return;

    let observer: ResizeObserver | undefined;
    untrack(() => {
      containerWidth = box.clientWidth;
      const ctrl = new SheetController(el, store.lineHost(lineId, () => containerWidth));
      ctrl.attach();
      controller = ctrl;

      observer = new ResizeObserver(() => {
        const next = box.clientWidth;
        if (next === containerWidth) return;
        containerWidth = next;
        controller?.refresh();
      });
      observer.observe(box);
    });

    return () => {
      observer?.disconnect();
      controller?.destroy();
      controller = null;
    };
  });

  // Repaint after edits made outside this lane (undo, lyric changes, import).
  let seenRevision = -1;
  $effect(() => {
    const revision = store.revision;
    untrack(() => {
      if (revision === seenRevision) return;
      seenRevision = revision;
      controller?.refresh();
    });
  });

  // Every line shows the toolbar octave, so its rows change with it.
  $effect(() => {
    void store.activeOctave;
    untrack(() => controller?.refresh());
  });

  // Playhead: only the lane that holds the playing line shows it.
  let shownPlayhead: number | null = null;
  $effect(() => {
    const ph = store.playhead;
    const x = ph !== null && ph.lineIndex === index ? ph.playheadX : null;
    untrack(() => {
      if (x === shownPlayhead) return;
      shownPlayhead = x;
      controller?.setPlayhead(x);
    });
  });
</script>

<section
  class="card lane"
  class:is-active={store.activeLineId === lineId}
  aria-label={`Line ${index + 1}`}
  onpointerdown={() => store.setActiveLine(lineId)}
>
  <header class="lane-head">
    <div class="head-left">
      <span class="line-name">LINE {String(index + 1).padStart(2, '0')}</span>
      <span class="lyric-pill" title={line?.text ?? ''}>{line?.text || 'No lyric'}</span>
      <span class="count mono">{noteCount} {noteCount === 1 ? 'note' : 'notes'}</span>
      {#if difficulty}
        <span class="difficulty" class:impossible={difficulty.impossible}>{difficulty.label}</span>
      {/if}
    </div>

    <div class="head-right">
      <button
        type="button"
        class="lane-btn"
        aria-label={isPlayingHere ? `Stop line ${index + 1}` : `Play line ${index + 1} only`}
        onclick={togglePlayLine}
      >{isPlayingHere ? '■ Stop' : '▶ Line'}</button>
      {#if noteCount > 0}
        <button
          type="button"
          class="lane-btn"
          title="Choose RH or LH for every note of this line again. With two or more notes selected, only those change."
          onclick={() => store.autoHands(lineId)}
        >Auto Hands</button>
      {/if}
      {#if canAlign}
        <button
          type="button"
          class="lane-btn"
          title="Start each word under the next melody note. Write syllables with a hyphen (Twin-kle) to give each one its own note. Notes do not move."
          onclick={() => store.alignLyricToNotes(lineId)}
        >Align Lyric</button>
      {/if}
      {#if stretchCount > 0}
        <button
          type="button"
          class="lane-btn"
          title="Remove the lyric gaps on this line. Notes that pushed a gap open with Ctrl+Resize move back."
          onclick={() => store.resetLineStretches(lineId)}
        >Reset Stretch</button>
      {/if}
    </div>
  </header>

  <div class="scroller" bind:this={scroller}>
    <canvas bind:this={canvas} aria-label={`Note sheet for line ${index + 1}`}></canvas>
  </div>

  {#if selected}
    <div class="inspector" role="group" aria-label="Selected note">
      <span class="note-chip mono">{midiLabel(selected.midi, selected.accidental)}</span>
      <button type="button" class="lane-btn" onclick={() => controller?.toggleSelectedHand()}>
        {selected.hand} → {selected.hand === 'RH' ? 'LH' : 'RH'}
      </button>
      <button type="button" class="lane-btn danger" onclick={() => controller?.deleteSelected()}>
        Delete {midiLabel(selected.midi, selected.accidental)} · {formatBeatDuration(selected.width)}
      </button>
    </div>
  {:else if selectedCount > 1}
    <div class="inspector" role="group" aria-label="Selected notes">
      <span class="note-chip mono">{selectedCount} notes</span>
      <button type="button" class="lane-btn" onclick={() => controller?.toggleSelectedHand()}>Swap RH / LH</button>
      <button type="button" class="lane-btn danger" onclick={() => controller?.deleteSelected()}>
        Delete {selectedCount} notes
      </button>
    </div>
  {/if}
</section>

<style>
  .lane.is-active .lane-head {
    background: var(--ink-primary);
    color: var(--bg-surface);
  }

  .lane-head {
    flex-wrap: wrap;
    gap: 6px 12px;
  }

  .head-left,
  .head-right {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    min-width: 0;
  }

  .line-name {
    white-space: nowrap;
  }

  .lyric-pill {
    max-width: 260px;
    padding: 3px 10px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    background: var(--bg-surface);
    color: var(--ink-primary);
    border: var(--border-ink);
    border-radius: 999px;
    font: 500 12px/1.2 var(--font-ui);
    text-transform: none;
    letter-spacing: 0;
  }

  .count {
    white-space: nowrap;
  }

  .difficulty {
    padding: 3px 8px;
    background: var(--diff-hard-bg);
    color: var(--diff-hard-ink);
    border: var(--border-ink);
    border-radius: var(--radius-control);
    font: 700 11px/1 var(--font-mono);
    white-space: nowrap;
  }

  .difficulty.impossible {
    background: var(--diff-impossible-bg);
    color: var(--diff-impossible-ink);
  }

  .lane-btn {
    min-height: 26px;
    padding: 2px 8px;
    background: var(--bg-surface);
    color: var(--ink-primary);
    border: var(--border-ink);
    border-radius: var(--radius-control);
    font: 600 11px/1 var(--font-ui);
    white-space: nowrap;
    cursor: pointer;
  }

  .lane-btn.danger {
    background: var(--accent);
    color: var(--bg-surface);
  }

  .inspector {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    background: var(--bg-surface);
    border-top: var(--border-ink);
  }

  .note-chip {
    padding: 3px 8px;
    background: var(--bg-subtle);
    border: var(--border-ink);
    border-radius: var(--radius-note);
    font: 700 12px/1 var(--font-mono);
  }
</style>
