<script lang="ts">
  import { store, BPM_MIN, BPM_MAX, OCTAVE_MIN, OCTAVE_MAX } from '../lib/store.svelte';
  import type { HandAssignMode, SnapDivision } from '../lib/types';

  let { playing, onTogglePlay }: { playing: boolean; onTogglePlay: () => void } = $props();

  // The header is two rows tall, so the studio dock is placed below it (StudioDock reads --toolbar-h).
  let header: HTMLElement | undefined = $state();
  $effect(() => {
    const el = header;
    if (!el) return;
    const sync = (): void => {
      document.documentElement.style.setProperty('--toolbar-h', `${el.offsetHeight}px`);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  });

  /**
   * Snap options in the order of SPEC-v3 §8.3. Each label is the musical value; the value is the
   * SnapDivision it selects (SPEC-v3 §5.1, where 1/4 is the 20 px sixteenth grid).
   */
  const SNAP_OPTIONS: ReadonlyArray<{ value: SnapDivision; label: string; title: string }> = [
    { value: '1/1', label: '1/4', title: 'Quarter note: one beat (80 px)' },
    { value: '1/2', label: '1/8', title: 'Eighth note (40 px)' },
    { value: '1/4', label: '1/16', title: 'Sixteenth note (20 px), the default' },
    { value: '1/3', label: '1/3', title: 'Triplet eighth (26.7 px)' },
    { value: 'free', label: 'Free', title: 'No snapping (1 px)' },
  ];

  const HAND_OPTIONS: ReadonlyArray<{ value: HandAssignMode; label: string }> = [
    { value: 'auto', label: 'Auto' },
    { value: 'RH', label: 'RH' },
    { value: 'LH', label: 'LH' },
  ];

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

<header class="toolbar" bind:this={header}>
  <div class="zone">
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
  </div>

  <div class="zone">
    <div class="group">
      <span class="toolbar-label" id="snap-label">Snap</span>
      <div class="segmented" role="group" aria-labelledby="snap-label">
        {#each SNAP_OPTIONS as option (option.value)}
          <button
            type="button"
            title={option.title}
            aria-pressed={store.snapDivision === option.value}
            onclick={() => store.setSnapDivision(option.value)}
          >{option.label}</button>
        {/each}
      </div>
    </div>

    <div class="group">
      <span class="toolbar-label" id="hand-label">Hand</span>
      <div class="segmented" role="group" aria-labelledby="hand-label">
        {#each HAND_OPTIONS as option (option.value)}
          <button
            type="button"
            aria-pressed={store.handMode === option.value}
            onclick={() => store.setHandMode(option.value)}
          >{option.label}</button>
        {/each}
      </div>
    </div>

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

    <div class="group actions">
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
  </div>

  {#if store.notice}
    <p class="notice full" role="alert">{store.notice}</p>
  {/if}
</header>

<style>
  /* Two balanced rows. Each row wraps its groups instead of overflowing, so no control is clipped. */
  .toolbar {
    position: sticky;
    top: 0;
    z-index: 10;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 10px 16px;
    background: var(--bg-subtle);
    border-bottom: var(--border-ink);
  }

  .zone {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 16px;
    min-width: 0;
  }

  .group {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .group.actions {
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
