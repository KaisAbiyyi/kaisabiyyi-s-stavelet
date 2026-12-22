<script lang="ts">
  import { store, type DockTab } from '../lib/store.svelte';
  import PianoInserter from './PianoInserter.svelte';
  import TabConverter from './TabConverter.svelte';
  import LyricInput from './LyricInput.svelte';

  /** Dock tabs in display order (SPEC-v3 §8.1). */
  const TABS: ReadonlyArray<{ id: DockTab; label: string }> = [
    { id: 'piano', label: '🎹 Piano' },
    { id: 'guitar', label: '🎸 Guitar Tab' },
    { id: 'lyrics', label: '📝 Lyrics' },
  ];
</script>

{#if store.dockOpen}
  <aside class="dock card" aria-label="Studio dock">
    <header class="dock-head">
      <div class="segmented" role="group" aria-label="Studio tools">
        {#each TABS as tab (tab.id)}
          <button type="button" aria-pressed={store.dockTab === tab.id} onclick={() => store.setDockTab(tab.id)}>
            {tab.label}
          </button>
        {/each}
      </div>
      <button
        type="button"
        class="btn btn-icon"
        aria-label="Minimize studio dock"
        title="Minimize"
        onclick={() => store.toggleDock()}
      >_</button>
    </header>

    <div class="dock-body">
      {#if store.dockTab === 'piano'}
        <PianoInserter />
      {:else if store.dockTab === 'guitar'}
        <TabConverter />
      {:else}
        <LyricInput />
      {/if}
    </div>
  </aside>
{:else}
  <button type="button" class="btn btn-primary dock-pill" aria-label="Open studio dock" onclick={() => store.toggleDock()}>
    Open Studio Dock
  </button>
{/if}

<style>
  /*
   * Desktop: a fixed card on the right, clear of the sheet (SPEC-v3 §8.1). The top edge sits below
   * the measured toolbar (--toolbar-h, set by Toolbar), so the header is never covered, on one row or two.
   * With no measurement yet, the fallback gives the spec's 68px.
   */
  .dock {
    position: fixed;
    top: calc(var(--toolbar-h, 56px) + 12px);
    right: 20px;
    width: 400px;
    max-height: calc(100vh - var(--toolbar-h, 56px) - 32px);
    z-index: 25;
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    overflow: hidden;
  }

  .dock-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    background: var(--bg-subtle);
    border-bottom: var(--border-ink);
  }

  .dock-head .segmented {
    flex: 1;
    min-width: 0;
  }

  .dock-head .segmented > button {
    flex: 1;
    min-width: 0;
    padding: 4px 6px;
    font-size: 12px;
    white-space: nowrap;
  }

  .dock-body {
    min-height: 0;
    overflow-y: auto;
  }

  /* Tabs supply their own spacing, so their inner cards lose the second border and shadow. */
  .dock-body :global(.card) {
    border: 0;
    border-radius: 0;
    box-shadow: none;
  }

  .dock-body :global(.lyric-toggle[aria-expanded='true']) {
    border-bottom: var(--border-ink);
  }

  .dock-pill {
    position: fixed;
    bottom: 48px;
    right: 20px;
    z-index: 25;
  }

  /* Narrow screens: the dock becomes a bottom sheet (SPEC-v3 §8.1). */
  @media (max-width: 1023px) {
    .dock {
      top: auto;
      right: 12px;
      bottom: 12px;
      left: 12px;
      width: auto;
      max-height: 52vh;
    }

    .dock-pill {
      right: 12px;
      bottom: 12px;
    }
  }
</style>
