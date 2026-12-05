<script lang="ts">
  import Toolbar from './components/Toolbar.svelte';
  import LyricInput from './components/LyricInput.svelte';
  import TabConverter from './components/TabConverter.svelte';
  import SheetLane from './components/SheetLane.svelte';
  import { store } from './lib/store.svelte';
  import { resumeAudio, startPlayback } from './lib/audio';
  import type { PlaybackHandle } from './lib/types';

  let handle: PlaybackHandle | null = null;

  /** Plays from the active line to the end of the song (§8, §7 Space). */
  function startFromActiveLine(): void {
    const start = store.activeLineIndex;
    const lines = store.lines.slice(start);
    if (lines.length === 0) return;

    void resumeAudio();
    store.beginPlayback();

    let ended = false;
    const started = startPlayback(lines, {
      bpm: store.song.bpm,
      onFrame: (frame) =>
        store.setPlayhead({ lineIndex: frame.lineIndex + start, playheadX: frame.playheadX }),
      onEnd: () => {
        ended = true;
        handle = null;
        store.endPlayback();
      },
    });
    if (!ended) handle = started;
  }

  function stopPlayback(): void {
    handle?.stop();
    handle = null;
    store.endPlayback();
  }

  function togglePlay(): void {
    if (store.playing) stopPlayback();
    else startFromActiveLine();
  }

  // Flush the debounced save when the page is hidden or closed.
  $effect(() => store.attachPersistence());

  // Silence any sound still scheduled when the app unmounts.
  $effect(() => () => stopPlayback());

  /** Keys typed into a field belong to that field. */
  function isTextEntry(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    if (target.isContentEditable) return true;
    return target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.tagName === 'SELECT';
  }

  /** Focused buttons and links keep their own Space behaviour. */
  function isActivatable(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    return target.tagName === 'BUTTON' || target.tagName === 'A' || target.tagName === 'LABEL';
  }

  function onKeydown(event: KeyboardEvent): void {
    if (isTextEntry(event.target)) return;

    const modifier = event.ctrlKey || event.metaKey;
    if (modifier && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      store.undo();
      return;
    }

    if (event.key === ' ' && !modifier && !event.altKey && !isActivatable(event.target)) {
      event.preventDefault();
      togglePlay();
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="app">
  <Toolbar playing={store.playing} onTogglePlay={togglePlay} />

  <main class="workspace">
    <LyricInput />

    {#if store.converterOpen}
      <TabConverter />
    {/if}

    <section class="sheet-stack" aria-label="Sheet lines">
      {#each store.lines as line (line.id)}
        <SheetLane lineId={line.id} />
      {/each}
    </section>
  </main>

  <footer class="legend mono">
    Click: Add · Drag Edge: Resize · Ctrl + Edge: Stretch Lyric · Scroll on Note: Octave · A: #/b · H: Hand · Space: Play · Ctrl+Z: Undo
  </footer>
</div>

<style>
  .app {
    display: flex;
    flex-direction: column;
    min-height: 100vh;
  }

  .workspace {
    display: flex;
    flex-direction: column;
    gap: 24px;
    width: 100%;
    max-width: 1200px;
    box-sizing: border-box;
    margin: 0 auto;
    padding: 24px 20px 32px;
  }

  .sheet-stack {
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  .legend {
    margin-top: auto;
    padding: 10px 20px;
    background: var(--bg-subtle);
    border-top: var(--border-ink);
    line-height: 1.6;
  }
</style>
