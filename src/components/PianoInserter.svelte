<script lang="ts">
  import { store } from '../lib/store.svelte';
  import { playNote, resumeAudio } from '../lib/audio';
  import { isBlackKey, midiLabel } from '../lib/music';

  /** Two-octave spans from SPEC-v3 §8.2. Each base is the MIDI number of its first C. */
  const RANGES = [
    { label: 'C1–B2', base: 24 },
    { label: 'C3–B4', base: 48 },
    { label: 'C5–B6', base: 72 },
  ] as const;
  const SPAN_SEMITONES = 24;
  /** Fourteen white keys fill the width; a black key is 60% of a white key, centred on its seam. */
  const WHITE_W = 100 / 14;
  const BLACK_W = WHITE_W * 0.6;
  /** A note within this many px of the playhead lights its key during playback. */
  const PLAYHEAD_TOLERANCE_PX = 6;
  const FLASH_MS = 180;

  interface PianoKey {
    midi: number;
    label: string;
    /** Left edge in percent of the keyboard width. */
    left: number;
  }

  let rangeIndex = $state(1);
  /** Direct Insert is on by default; off means Audition only. */
  let directInsert = $state(true);
  let chordStack = $state(false);
  /** Key clicked most recently, lit briefly so the click reads as a selection. */
  let pressed = $state<number | null>(null);
  let flashTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => () => clearTimeout(flashTimer));

  const layout = $derived.by(() => {
    const base = RANGES[rangeIndex].base;
    const whites: PianoKey[] = [];
    const blacks: PianoKey[] = [];
    for (let midi = base; midi < base + SPAN_SEMITONES; midi++) {
      const label = midiLabel(midi, store.activeAccidental);
      if (isBlackKey(midi)) {
        blacks.push({ midi, label, left: whites.length * WHITE_W - BLACK_W / 2 });
      } else {
        whites.push({ midi, label, left: whites.length * WHITE_W });
      }
    }
    return { whites, blacks };
  });

  /** Notes on the playing line that the playhead is passing right now. */
  const playingMidis = $derived.by((): Set<number> => {
    const lit = new Set<number>();
    const ph = store.playhead;
    if (ph === null) return lit;
    const line = store.lines[ph.lineIndex];
    if (!line) return lit;
    for (const note of line.notes) {
      if (Math.abs(note.x - ph.playheadX) <= PLAYHEAD_TOLERANCE_PX) lit.add(note.midi);
    }
    return lit;
  });

  /** MIDI of the note selected on the sheet, so its key lights up while it is selected. */
  const selectedMidi = $derived(
    store.findLine(store.selectedLineId ?? '')?.notes.find((n) => n.id === store.selectedNoteId)?.midi ?? null,
  );

  function isLit(midi: number): boolean {
    return pressed === midi || playingMidis.has(midi) || selectedMidi === midi;
  }

  function press(midi: number): void {
    void resumeAudio();
    playNote(midi);
    pressed = midi;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => (pressed = null), FLASH_MS);
    if (directInsert) store.placeNote(midi, chordStack);
  }

  const targetLine = $derived(String(store.activeLineIndex + 1).padStart(2, '0'));
</script>

<section class="piano" aria-label="Piano keyboard">
  <div class="controls">
    <div class="group">
      <span class="toolbar-label" id="range-label">Octaves</span>
      <div class="segmented" role="group" aria-labelledby="range-label">
        {#each RANGES as range, i (range.label)}
          <button type="button" aria-pressed={rangeIndex === i} onclick={() => (rangeIndex = i)}>{range.label}</button>
        {/each}
      </div>
    </div>

    <div class="group">
      <span class="toolbar-label" id="click-label">Click</span>
      <div class="segmented" role="group" aria-labelledby="click-label">
        <button type="button" aria-pressed={directInsert} onclick={() => (directInsert = true)}>Insert</button>
        <button type="button" aria-pressed={!directInsert} onclick={() => (directInsert = false)}>Audition</button>
      </div>
    </div>

    <label class="toggle">
      <input type="checkbox" bind:checked={chordStack} disabled={!directInsert} />
      Chord Stack
    </label>
  </div>

  <div class="keyboard" role="group" aria-label="Keys {RANGES[rangeIndex].label}">
    {#each layout.whites as key (key.midi)}
      <button
        type="button"
        class="key white"
        class:lit={isLit(key.midi)}
        style:left="{key.left}%"
        style:width="{WHITE_W}%"
        aria-label="Play {key.label}"
        onclick={() => press(key.midi)}
      >
        <span class="key-label mono">{key.label}</span>
      </button>
    {/each}
    {#each layout.blacks as key (key.midi)}
      <button
        type="button"
        class="key black"
        class:lit={isLit(key.midi)}
        style:left="{key.left}%"
        style:width="{BLACK_W}%"
        aria-label="Play {key.label}"
        onclick={() => press(key.midi)}
      >
        <span class="key-label mono">{key.label}</span>
      </button>
    {/each}
  </div>

  <p class="hint">
    {#if directInsert}
      Click a key to play it and add it to LINE {targetLine}{chordStack ? ', stacked on the last note.' : ', after the last note.'}
    {:else}
      Click a key to hear it. Nothing is added to the sheet.
    {/if}
  </p>
</section>

<style>
  .piano {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px 14px;
  }

  .controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 14px;
  }

  .group {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font: 600 12px/1 var(--font-ui);
  }

  .keyboard {
    position: relative;
    width: 100%;
    height: 160px;
    box-sizing: border-box;
    background: var(--bg-surface);
    border: var(--border-ink);
    border-radius: var(--radius-control);
    box-shadow: var(--shadow-control);
    overflow: hidden;
  }

  .key {
    position: absolute;
    top: 0;
    box-sizing: border-box;
    margin: 0;
    padding: 0 0 8px;
    display: flex;
    align-items: flex-end;
    justify-content: center;
    cursor: pointer;
    border: var(--border-ink);
    font: 600 9px/1 var(--font-mono);
  }

  .key.white {
    bottom: 0;
    background: var(--note-white-rh);
    color: var(--ink-primary);
    border-radius: 0 0 6px 6px;
    box-shadow: inset 0 -4px 0 var(--bg-subtle);
  }

  .key.black {
    height: 62%;
    z-index: 2;
    padding-bottom: 6px;
    background: var(--note-black-rh);
    color: var(--bg-surface);
    border-radius: 0 0 4px 4px;
  }

  .key.lit {
    background: var(--accent);
    color: var(--bg-surface);
  }

  .key-label {
    pointer-events: none;
  }

  .hint {
    margin: 0;
    font: 500 12px/1.5 var(--font-ui);
    color: var(--ink-muted);
  }
</style>
