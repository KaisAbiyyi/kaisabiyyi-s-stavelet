<script lang="ts">
  import { store, BPM_MIN, BPM_MAX, OCTAVE_MIN, OCTAVE_MAX } from '../lib/store.svelte';

  let { playing, onTogglePlay }: { playing: boolean; onTogglePlay: () => void } = $props();

  function onTitleChange(event: Event): void {
    store.setTitle((event.currentTarget as HTMLInputElement).value);
  }

  function onBpmChange(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    store.setBpm(Number(input.value));
    // Show the clamped value, so an out-of-range entry visibly snaps to the limit.
    input.value = String(store.song.bpm);
  }

  function exportSong(): void {
    const blob = new Blob([store.exportJson()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = store.exportFilename();
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  async function importSong(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      store.importJson(text);
    } catch {
      store.notice = 'The file could not be read.';
    }
  }
</script>

<header class="toolbar">
  <div class="group">
    <span class="toolbar-label" id="title-label">Title</span>
    <input
      class="input input-title"
      type="text"
      aria-labelledby="title-label"
      value={store.song.title}
      onchange={onTitleChange}
    />
  </div>

  <div class="group">
    <label class="toolbar-label" for="bpm-input">BPM</label>
    <input
      id="bpm-input"
      class="input input-mono input-bpm"
      type="number"
      min={BPM_MIN}
      max={BPM_MAX}
      step="1"
      value={store.song.bpm}
      onchange={onBpmChange}
    />
  </div>

  <button
    type="button"
    class="btn btn-primary"
    onclick={onTogglePlay}
    aria-keyshortcuts="Space"
    aria-label={playing ? 'Stop playback' : 'Play from active line'}
  >
    {playing ? '■ Stop' : '▶ Play'}
  </button>

  <div class="group" role="group" aria-label="Octave for new notes">
    <span class="toolbar-label">Octave</span>
    <button
      type="button"
      class="btn btn-icon"
      aria-label="Octave down"
      disabled={store.activeOctave <= OCTAVE_MIN}
      onclick={() => store.setActiveOctave(store.activeOctave - 1)}
    >−</button>
    <span class="octave-value mono" aria-live="polite">{store.activeOctave}</span>
    <button
      type="button"
      class="btn btn-icon"
      aria-label="Octave up"
      disabled={store.activeOctave >= OCTAVE_MAX}
      onclick={() => store.setActiveOctave(store.activeOctave + 1)}
    >+</button>
  </div>

  <div class="group">
    <span class="toolbar-label" id="hand-label">Hand</span>
    <div class="segmented" role="group" aria-labelledby="hand-label">
      <button
        type="button"
        aria-pressed={store.activeHand === 'RH'}
        onclick={() => store.setActiveHand('RH')}
      >RH</button>
      <button
        type="button"
        aria-pressed={store.activeHand === 'LH'}
        onclick={() => store.setActiveHand('LH')}
      >LH</button>
    </div>
  </div>

  <div class="group">
    <span class="toolbar-label" id="accidental-label">Accidental</span>
    <div class="segmented" role="group" aria-labelledby="accidental-label">
      <button
        type="button"
        aria-pressed={store.activeAccidental === 'sharp'}
        onclick={() => store.setActiveAccidental('sharp')}
      >#</button>
      <button
        type="button"
        aria-pressed={store.activeAccidental === 'flat'}
        onclick={() => store.setActiveAccidental('flat')}
      >b</button>
    </div>
  </div>

  <div class="group">
    <button
      type="button"
      class="btn"
      class:btn-primary={store.dockOpen && store.dockTab === 'guitar'}
      aria-pressed={store.dockOpen && store.dockTab === 'guitar'}
      onclick={() => store.openDockTab('guitar')}
    >Tab → Piano</button>
  </div>

  <div class="group end">
    <button
      type="button"
      class="btn"
      disabled={!store.canUndo}
      onclick={() => store.undo()}
      title="Undo (Ctrl+Z)"
    >Undo</button>
    <button type="button" class="btn" onclick={exportSong}>Export</button>
    <label class="btn file-btn">
      Import
      <input type="file" accept="application/json,.json" hidden onchange={importSong} />
    </label>
  </div>

  {#if store.notice}
    <p class="notice full" role="alert">{store.notice}</p>
  {/if}
</header>

<style>
  .toolbar {
    position: sticky;
    top: 0;
    z-index: 10;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px 20px;
    padding: 12px 20px;
    background: var(--bg-subtle);
    border-bottom: var(--border-ink);
  }

  .group {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .group.end {
    margin-left: auto;
  }

  .octave-value {
    min-width: 22px;
    text-align: center;
    font-size: 14px;
    font-weight: 700;
  }

  .file-btn {
    position: relative;
  }

  .notice.full {
    flex-basis: 100%;
  }
</style>
