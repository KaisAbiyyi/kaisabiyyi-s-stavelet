<script lang="ts">
  import { untrack } from 'svelte';
  import { store } from '../lib/store.svelte';
  import { SheetController } from '../lib/canvas/controller';

  let { lineId }: { lineId: string } = $props();

  let canvas: HTMLCanvasElement | undefined = $state();
  let scroller: HTMLDivElement | undefined = $state();

  const index = $derived(store.indexOfLine(lineId));
  const noteCount = $derived(store.findLine(lineId)?.notes.length ?? 0);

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
  onpointerdowncapture={() => store.setActiveLine(lineId)}
>
  <header class="lane-head">
    <span>LINE {String(index + 1).padStart(2, '0')}</span>
    <span>{noteCount} {noteCount === 1 ? 'note' : 'notes'}</span>
  </header>
  <div class="scroller" bind:this={scroller}>
    <canvas bind:this={canvas} aria-label={`Note sheet for line ${index + 1}`}></canvas>
  </div>
</section>

<style>
  .lane.is-active .lane-head {
    background: var(--ink-primary);
    color: var(--bg-surface);
  }
</style>
