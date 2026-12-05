<script lang="ts">
  import { untrack } from 'svelte';
  import { store } from '../lib/store.svelte';

  let draft = $state(store.lyricsText);

  // Follow changes made elsewhere (import, undo) without overwriting the user's own typing.
  $effect(() => {
    const external = store.lyricsText;
    untrack(() => {
      if (external !== draft) draft = external;
    });
  });

  const lineCount = $derived(store.lines.length);

  function onInput(event: Event): void {
    const value = (event.currentTarget as HTMLTextAreaElement).value;
    draft = value;
    store.setLyrics(value);
  }
</script>

<section class="card lyric-panel">
  <button
    type="button"
    class="lyric-toggle"
    aria-expanded={store.lyricsOpen}
    aria-controls="lyric-editor"
    onclick={() => store.toggleLyrics()}
  >
    <span class="section-title">Lyric editor</span>
    <span class="toolbar-label">
      {lineCount} {lineCount === 1 ? 'line' : 'lines'} · {store.lyricsOpen ? 'Hide' : 'Show'}
    </span>
  </button>

  {#if store.lyricsOpen}
    <div id="lyric-editor" class="lyric-body">
      <textarea
        class="lyric-textarea"
        value={draft}
        oninput={onInput}
        spellcheck="false"
        rows="3"
        aria-label="Lyrics, one line per row"
      ></textarea>
      <p class="hint">
        Each row becomes one sheet lane. A line keeps its notes while its row index stays the same.
      </p>
    </div>
  {/if}
</section>

<style>
  .lyric-toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    width: 100%;
    padding: 12px 14px;
    background: transparent;
    border: 0;
    cursor: pointer;
    text-align: left;
    color: var(--ink-primary);
  }

  .lyric-toggle[aria-expanded='true'] {
    border-bottom: var(--border-ink);
  }

  .lyric-body {
    padding: 12px 14px 14px;
  }

  .hint {
    margin: 8px 0 0;
    font: 500 12px/1.5 var(--font-ui);
    color: var(--ink-muted);
  }
</style>
