<script lang="ts">
  import Toolbar from './components/Toolbar.svelte';
  import StudioDock from './components/StudioDock.svelte';
  import SheetLane from './components/SheetLane.svelte';
  import Practice from './components/Practice.svelte';
  import { store } from './lib/store.svelte';

  /** Practice replaces the editor and has its own keys (SPEC-v4 §2). */
  let mode = $state<'edit' | 'practice'>('edit');

  function setMode(next: 'edit' | 'practice'): void {
    store.stopPlayback();
    mode = next;
  }

  /** Space and the toolbar button share one playback: from the active line to the end, or stop (§8, §7 Space). */
  function togglePlay(): void {
    if (store.playing) store.stopPlayback();
    else store.playFrom(store.activeLineIndex);
  }

  // Flush the debounced save when the page is hidden or closed.
  $effect(() => store.attachPersistence());

  // Silence any sound still scheduled when the app unmounts.
  $effect(() => () => store.stopPlayback());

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
    // Editing shortcuts do nothing in Practice.
    if (mode === 'practice' || isTextEntry(event.target)) return;

    const modifier = event.ctrlKey || event.metaKey;
    if (modifier && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      store.undo();
      return;
    }

    // Note clipboard and select-all (SPEC-v3 §4): handled only when there is something to act on.
    if (modifier && !event.altKey && !event.shiftKey) {
      const key = event.key.toLowerCase();
      const handled =
        (key === 'a' && store.selectAllNotes()) ||
        (key === 'c' && store.copySelectedNotes()) ||
        (key === 'v' && store.pasteNotes());
      if (handled) {
        event.preventDefault();
        return;
      }
    }

    if (event.key === ' ' && !modifier && !event.altKey && !isActivatable(event.target)) {
      event.preventDefault();
      togglePlay();
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="app">
  <Toolbar {mode} onModeChange={setMode} playing={store.playing} onTogglePlay={togglePlay} />

  {#if mode === 'practice'}
    <Practice onExit={() => setMode('edit')} />

    <footer class="legend mono">→ Next · ← Previous · Space: Play or Stop Section</footer>
  {:else}
    <main class="workspace" class:docked={store.dockOpen}>
      <section class="sheet-stack" aria-label="Sheet lines">
        {#each store.lines as line (line.id)}
          <SheetLane lineId={line.id} />
        {/each}

        <button type="button" class="btn add-line" onclick={() => store.addLine()}>+ Add New Line</button>
      </section>

      <StudioDock />
    </main>

    <footer class="legend mono">
      Click a Row: Add that pitch · Drag Note: Time and Pitch · Drag Edge: Resize · Ctrl + Edge: Stretch Lyric · Drag Lyric Word: Move (Shift: with the rest) · Scroll on Note: Octave · A: #/b · H: Hand · Space: Play · Ctrl+Z: Undo
    </footer>
  {/if}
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

  /* With the dock open, the sheet keeps the left of the screen clear of the fixed card (SPEC-v3 §8.1). */
  @media (min-width: 1024px) {
    .workspace.docked {
      width: auto;
      max-width: none;
      margin: 0 432px 0 0;
    }
  }

  @media (max-width: 1023px) {
    .workspace.docked {
      padding-bottom: 56vh;
    }
  }

  .sheet-stack {
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  .add-line {
    align-self: flex-start;
  }

  .legend {
    margin-top: auto;
    padding: 10px 20px;
    background: var(--bg-subtle);
    border-top: var(--border-ink);
    line-height: 1.6;
  }
</style>
