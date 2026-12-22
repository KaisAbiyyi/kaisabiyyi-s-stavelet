<script lang="ts">
  import { store, BPM_MIN, BPM_MAX, OCTAVE_MIN, OCTAVE_MAX } from '../lib/store.svelte';
  import type { HandAssignMode, SnapDivision } from '../lib/types';

  let {
    mode,
    onModeChange,
    playing,
    onTogglePlay,
  }: {
    mode: 'edit' | 'practice';
    onModeChange: (mode: 'edit' | 'practice') => void;
    playing: boolean;
    onTogglePlay: () => void;
  } = $props();

  // The header wraps to a second row on narrower screens, so the studio dock is placed below its
  // measured height (StudioDock reads --toolbar-h).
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

  const snapTitle = $derived(SNAP_OPTIONS.find((o) => o.value === store.snapDivision)?.title);

  // The More menu: Accidental, Export and Import (SPEC-v4 §5.1).
  let menuOpen = $state(false);
  let menu: HTMLDivElement | undefined = $state();
  let menuButton: HTMLButtonElement | undefined = $state();
  let importInput: HTMLInputElement | undefined = $state();

  $effect(() => {
    if (mode !== 'edit') menuOpen = false;
  });

  /** Closes the menu after an action. Nothing keeps the focus, so Space plays again. */
  function finishMenu(): void {
    menuOpen = false;
    (document.activeElement as HTMLElement | null)?.blur();
  }

  function onWindowPointerDown(event: PointerEvent): void {
    if (menuOpen && !menu?.contains(event.target as Node)) menuOpen = false;
  }

  function onWindowKeyDown(event: KeyboardEvent): void {
    if (!menuOpen || event.key !== 'Escape') return;
    event.preventDefault();
    menuOpen = false;
    menuButton?.focus();
  }

  /** A dropdown gives up focus once a value is chosen, so the keyboard shortcuts work again. */
  function onSnapChange(event: Event): void {
    const select = event.currentTarget as HTMLSelectElement;
    store.setSnapDivision(select.value as SnapDivision);
    select.blur();
  }

  function onHandChange(event: Event): void {
    const select = event.currentTarget as HTMLSelectElement;
    store.setHandMode(select.value as HandAssignMode);
    select.blur();
  }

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
    finishMenu();
  }

  async function importSong(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    finishMenu();
    try {
      const text = await file.text();
      store.importJson(text);
    } catch {
      store.notice = 'The file could not be read.';
    }
  }
</script>

<svelte:window onpointerdown={onWindowPointerDown} onkeydown={onWindowKeyDown} />

<header class="toolbar" class:editing={mode === 'edit'} bind:this={header}>
  <div class="zone">
    <div class="segmented" role="group" aria-label="Mode">
      <button type="button" aria-pressed={mode === 'edit'} onclick={() => onModeChange('edit')}>Edit</button>
      <button type="button" aria-pressed={mode === 'practice'} onclick={() => onModeChange('practice')}>Practice</button>
    </div>

    {#if mode === 'practice'}
      <span class="song-title">{store.song.title}</span>
    {:else}
      <input
        class="input input-title"
        type="text"
        aria-label="Song title"
        value={store.song.title}
        onchange={onTitleChange}
      />

      <button
        type="button"
        class="btn btn-primary play"
        onclick={onTogglePlay}
        aria-keyshortcuts="Space"
        aria-label={playing ? 'Stop playback' : 'Play from active line'}
      >
        {playing ? '■ Stop' : '▶ Play'}
      </button>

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

      <div class="group">
        <label class="toolbar-label" for="snap-select">Snap</label>
        <select
          id="snap-select"
          class="input input-mono dropdown"
          title={snapTitle}
          value={store.snapDivision}
          onchange={onSnapChange}
        >
          {#each SNAP_OPTIONS as option (option.value)}
            <option value={option.value} title={option.title}>{option.label}</option>
          {/each}
        </select>
      </div>

      <div class="group">
        <label class="toolbar-label" for="hand-select">Hand</label>
        <select id="hand-select" class="input input-mono dropdown" value={store.handMode} onchange={onHandChange}>
          {#each HAND_OPTIONS as option (option.value)}
            <option value={option.value}>{option.label}</option>
          {/each}
        </select>
      </div>

      <div class="group" role="group" aria-label="Octave shown on every line" title="Shows this octave on every line: RH for 4 and up, LH below">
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

      <button
        type="button"
        class="btn"
        disabled={!store.canUndo}
        onclick={() => store.undo()}
        title="Undo (Ctrl+Z)"
      >Undo</button>

      <button
        type="button"
        class="btn"
        class:btn-primary={store.dockOpen && store.dockTab === 'guitar'}
        aria-pressed={store.dockOpen && store.dockTab === 'guitar'}
        onclick={() => store.openDockTab('guitar')}
      >Tab → Piano</button>

      <div class="more" bind:this={menu}>
        <button
          type="button"
          class="btn"
          aria-expanded={menuOpen}
          aria-controls="more-menu"
          bind:this={menuButton}
          onclick={() => (menuOpen = !menuOpen)}
        >More</button>

        <div id="more-menu" class="card menu" role="group" aria-label="More" hidden={!menuOpen}>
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
          <button type="button" class="btn" onclick={exportSong}>Export</button>
          <button type="button" class="btn" onclick={() => importInput?.click()}>Import</button>
          <input bind:this={importInput} type="file" accept="application/json,.json" hidden onchange={importSong} />
        </div>
      </div>
    {/if}
  </div>

  {#if store.notice}
    <p class="notice full" role="alert">{store.notice}</p>
  {/if}
</header>

<style>
  /*
   * One row on a wide screen; the controls wrap instead of overflowing, so none is clipped. The
   * toolbar stacks above the studio dock (25), because the More menu drops down over it.
   */
  .toolbar {
    position: sticky;
    top: 0;
    z-index: 30;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 10px 16px;
    background: var(--bg-subtle);
    border-bottom: var(--border-ink);
  }

  .toolbar.editing {
    padding: 10px 12px;
  }

  .zone {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 16px;
    min-width: 0;
  }

  .editing .zone {
    gap: 10px 8px;
  }

  .group {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  /* The title takes the room that is left over, and is the first to give it up. */
  .input-title {
    flex: 1 1 100px;
    min-width: 0;
    width: auto;
    max-width: 260px;
  }

  /* A fixed width, so Play and Stop do not shift the controls after it. */
  .play {
    min-width: 80px;
  }

  .toolbar .input-bpm {
    width: 60px;
  }

  .toolbar .dropdown {
    padding: 4px;
    font-size: 13px;
    cursor: pointer;
  }

  /* Pushed to the right end, so the menu opens inside the screen. */
  .more {
    position: relative;
    margin-left: auto;
  }

  .menu {
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
  }

  .menu[hidden] {
    display: none;
  }

  .song-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 700;
  }

  .octave-value {
    min-width: 18px;
    text-align: center;
    font-size: 14px;
    font-weight: 700;
  }

  .notice.full {
    flex-basis: 100%;
  }

  /* Phones: tighter spacing, so More does not end up alone on a row of its own. */
  @media (max-width: 479px) {
    .editing .zone {
      gap: 10px 6px;
    }

    .editing .group {
      gap: 4px;
    }

    .editing .btn:not(.btn-icon) {
      padding-inline: 8px;
    }
  }

  /* Just narrower than the full row: tighter, so More does not end up alone on a second row. */
  @media (min-width: 1000px) and (max-width: 1199px) {
    .editing .zone {
      gap: 10px 5px;
    }

    .editing .btn:not(.btn-icon) {
      padding-inline: 8px;
    }

    .play {
      min-width: 72px;
    }
  }
</style>
