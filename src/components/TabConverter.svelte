<script lang="ts">
  import { store } from '../lib/store.svelte';
  import { DEFAULT_NOTE_WIDTH } from '../lib/layout';
  import { clamp, isBlackKey, midiLabel } from '../lib/music';
  import {
    GUITAR_TUNINGS,
    fretToMidi,
    handForMidi,
    parseAsciiTab,
    parseQuickNotation,
    type TuningStrings,
  } from '../lib/guitar';
  import { playNote, resumeAudio, startPlayback } from '../lib/audio';
  import type { Hand, NoteSpan, PlaybackHandle, SheetLine } from '../lib/types';

  // ---- Constants --------------------------------------------------------------

  const FRETS = Array.from({ length: 16 }, (_, fret) => fret);
  const FRET_MARKERS: readonly number[] = [3, 5, 7, 9, 12, 15];
  const STRING_ROWS: readonly number[] = [1, 2, 3, 4, 5, 6];
  const STRING_MIN = 24;
  const STRING_MAX = 84;
  const CAPO_MAX = 12;
  const PX_MIN = 8;
  const PX_MAX = 32;
  const ARPEGGIO_STEP_PX = 48;
  const ARPEGGIO_DELAY_MS = 120;

  const SAMPLE_TAB = [
    'e|-----0-----|',
    'B|-----1-----|',
    'G|-----0-----|',
    'D|-----2-----|',
    'A|-3-----3---|',
    'E|-----------|',
  ].join('\n');

  // ---- Types ----------------------------------------------------------------

  interface Candidate {
    stringNumber: number;
    fret: number;
    midi: number;
    hand: Hand;
  }

  interface Entry {
    token: string;
    candidates: Candidate[];
  }

  interface Resolved {
    index: number;
    token: string;
    chosen: Candidate;
    others: Array<{ index: number; candidate: Candidate }>;
  }

  // ---- Tuning, capo, octave, hand -------------------------------------------

  let mode = $state<'quick' | 'tab'>('quick');
  let presetId = $state('standard');
  let strings = $state<number[]>([...GUITAR_TUNINGS[0].strings]);
  let capo = $state(0);
  let octaveShift = $state(0);
  let handMode = $state<'auto' | 'RH' | 'LH'>('auto');

  function toTuning(values: readonly number[]): TuningStrings {
    return [values[0], values[1], values[2], values[3], values[4], values[5]];
  }

  const tuning = $derived(toTuning(strings));

  function handFor(midi: number): Hand {
    return handMode === 'auto' ? handForMidi(midi) : handMode;
  }

  function labelOf(midi: number): string {
    return midiLabel(midi, store.activeAccidental);
  }

  function candidateAt(stringNumber: number, fret: number): Candidate {
    const midi = fretToMidi(tuning, stringNumber, fret, capo, octaveShift);
    return { stringNumber, fret, midi, hand: handFor(midi) };
  }

  function selectPreset(id: string): void {
    presetId = id;
    if (id === 'custom') return;
    const preset = GUITAR_TUNINGS.find((t) => t.id === id);
    if (preset) strings = [...preset.strings];
  }

  function onPresetChange(event: Event): void {
    selectPreset((event.currentTarget as HTMLSelectElement).value);
  }

  /** Steps one open string by ±1 semitone. Any manual change makes the tuning Custom. */
  function stepString(index: number, delta: number): void {
    const next = [...strings];
    next[index] = clamp(next[index] + delta, STRING_MIN, STRING_MAX);
    strings = next;
    presetId = 'custom';
  }

  function setCapo(value: number): void {
    capo = clamp(Math.round(value), 0, CAPO_MAX);
  }

  // ---- Quick lookup and fretboard -------------------------------------------

  let query = $state('');
  let picked = $state<{ stringNumber: number; fret: number } | null>(null);
  /** Chosen candidate per result entry, keyed by entry index. Reset whenever the input changes. */
  let choice = $state<Record<number, number>>({});
  let arpeggio = $state(false);

  const quickParse = $derived(parseQuickNotation(query, tuning, capo, octaveShift));

  const quickEntries = $derived(
    quickParse.matches.map(
      (m): Entry => ({
        token: m.token,
        candidates: [m, ...m.alternatives].map((c) => ({
          stringNumber: c.stringNumber,
          fret: c.fret,
          midi: c.midi,
          hand: handFor(c.midi),
        })),
      }),
    ),
  );

  const pickedEntry = $derived(
    picked
      ? {
          token: `S${picked.stringNumber}·f${picked.fret}`,
          candidates: [candidateAt(picked.stringNumber, picked.fret)],
        }
      : null,
  );

  const entries = $derived<Entry[]>(pickedEntry ? [pickedEntry] : quickEntries);

  const resolved = $derived.by((): Resolved[] =>
    entries.map((entry, index) => {
      const pick = Math.min(choice[index] ?? 0, entry.candidates.length - 1);
      const others = entry.candidates
        .map((candidate, k) => ({ index: k, candidate }))
        .filter((o) => o.index !== pick);
      return { index, token: entry.token, chosen: entry.candidates[pick], others };
    }),
  );

  function onQueryInput(): void {
    picked = null;
    choice = {};
  }

  function chooseAlternative(entryIndex: number, candidateIndex: number): void {
    choice = { ...choice, [entryIndex]: candidateIndex };
  }

  function pickFret(stringNumber: number, fret: number): void {
    const c = candidateAt(stringNumber, fret);
    picked = { stringNumber, fret };
    choice = {};
    query = '';
    void resumeAudio();
    playNote(c.midi);
  }

  function labelAt(stringNumber: number, fret: number): string {
    return labelOf(fretToMidi(tuning, stringNumber, fret, capo, octaveShift));
  }

  function playResolved(): void {
    void resumeAudio();
    resolved.forEach((r, i) => {
      if (!arpeggio || i === 0) playNote(r.chosen.midi);
      else setTimeout(() => playNote(r.chosen.midi), i * ARPEGGIO_DELAY_MS);
    });
  }

  function quickSpecs(): Array<Omit<NoteSpan, 'id'>> {
    return resolved.map((r, i) => ({
      midi: r.chosen.midi,
      x: arpeggio ? i * ARPEGGIO_STEP_PX : 0,
      width: DEFAULT_NOTE_WIDTH,
      accidental: store.activeAccidental,
      hand: r.chosen.hand,
    }));
  }

  // ---- ASCII tab ------------------------------------------------------------

  let tabText = $state(SAMPLE_TAB);
  let pxPerCol = $state(16);

  const tabParse = $derived(
    parseAsciiTab(tabText, {
      tuning,
      capo,
      octaveShift,
      pxPerCol,
      noteWidth: DEFAULT_NOTE_WIDTH,
      handMode,
      accidental: store.activeAccidental,
    }),
  );

  const tabSummary = $derived(
    `${tabParse.notes.length} notes · ${tabParse.blockCount} block${tabParse.blockCount === 1 ? '' : 's'} detected`,
  );

  function tabSpecs(): Array<Omit<NoteSpan, 'id'>> {
    return tabParse.notes.map((n) => ({
      midi: n.midi,
      x: n.x,
      width: n.width,
      accidental: n.accidental,
      hand: n.hand,
    }));
  }

  let previewHandle: PlaybackHandle | null = null;
  let previewing = $state(false);

  function stopPreview(): void {
    previewHandle?.stop();
    previewHandle = null;
    previewing = false;
  }

  /** Auditions the parsed tab through the normal playback engine, without touching the song. */
  function togglePreview(): void {
    if (previewing) {
      stopPreview();
      return;
    }
    const notes = tabParse.notes;
    if (notes.length === 0) return;

    const line: SheetLine = {
      id: 'tab-preview',
      text: '',
      stretches: {},
      notes: notes.map((n, i) => ({
        id: `tab-preview-${i}`,
        midi: n.midi,
        x: n.x,
        width: n.width,
        accidental: n.accidental,
        hand: n.hand,
      })),
    };

    void resumeAudio();
    previewing = true;
    let ended = false;
    const handle = startPlayback([line], {
      bpm: store.song.bpm,
      onEnd: () => {
        ended = true;
        previewHandle = null;
        previewing = false;
      },
    });
    if (!ended) previewHandle = handle;
  }

  $effect(() => () => stopPreview());
</script>

<section class="card converter" aria-label="Guitar tab to piano converter">
  <header class="card-head">
    <h2 class="section-title">Guitar Tab → Piano</h2>
    <div class="segmented" role="group" aria-label="Converter mode">
      <button type="button" aria-pressed={mode === 'quick'} onclick={() => (mode = 'quick')}>Quick / Fretboard</button>
      <button type="button" aria-pressed={mode === 'tab'} onclick={() => (mode = 'tab')}>Paste ASCII Tab</button>
    </div>
    <span class="spacer"></span>
    <button type="button" class="btn btn-icon" aria-label="Close converter" onclick={() => store.toggleConverter()}>×</button>
  </header>

  <div class="strip">
    <div class="group">
      <span class="toolbar-label" id="tuning-label">Tuning</span>
      <select class="input input-mono" aria-labelledby="tuning-label" value={presetId} onchange={onPresetChange}>
        {#each GUITAR_TUNINGS as t (t.id)}
          <option value={t.id}>{t.name}</option>
        {/each}
        <option value="custom">Custom</option>
      </select>
    </div>

    <div class="group chips" role="group" aria-label="Open strings">
      {#each strings as midi, i (i)}
        <span class="chip mono">
          S{6 - i}: {labelOf(midi)}
          <button type="button" aria-label="Lower S{6 - i}" onclick={() => stepString(i, -1)}>−</button>
          <button type="button" aria-label="Raise S{6 - i}" onclick={() => stepString(i, 1)}>+</button>
        </span>
      {/each}
    </div>

    <div class="group">
      <span class="toolbar-label" id="capo-label">Capo</span>
      <button type="button" class="btn btn-icon" aria-label="Capo down" disabled={capo <= 0} onclick={() => setCapo(capo - 1)}>−</button>
      <span class="mono value" aria-labelledby="capo-label">{capo}</span>
      <button type="button" class="btn btn-icon" aria-label="Capo up" disabled={capo >= CAPO_MAX} onclick={() => setCapo(capo + 1)}>+</button>
    </div>

    <div class="group">
      <span class="toolbar-label" id="shift-label">Octave</span>
      <div class="segmented" role="group" aria-labelledby="shift-label">
        <button type="button" aria-pressed={octaveShift === -1} onclick={() => (octaveShift = -1)}>-1</button>
        <button type="button" aria-pressed={octaveShift === 0} onclick={() => (octaveShift = 0)}>0</button>
        <button type="button" aria-pressed={octaveShift === 1} onclick={() => (octaveShift = 1)}>+1</button>
      </div>
    </div>

    <div class="group">
      <span class="toolbar-label" id="tab-hand-label">Hand</span>
      <div class="segmented" role="group" aria-labelledby="tab-hand-label">
        <button type="button" aria-pressed={handMode === 'auto'} onclick={() => (handMode = 'auto')}>Auto</button>
        <button type="button" aria-pressed={handMode === 'RH'} onclick={() => (handMode = 'RH')}>RH</button>
        <button type="button" aria-pressed={handMode === 'LH'} onclick={() => (handMode = 'LH')}>LH</button>
      </div>
    </div>
  </div>

  {#if mode === 'quick'}
    <div class="body">
      <input
        class="input input-mono quick-input"
        type="text"
        aria-label="Quick note lookup"
        placeholder="Try: E8, e8, 6:8, A5 D7 G7, or E0 A2 D2 G1 B0 e0"
        bind:value={query}
        oninput={onQueryInput}
      />

      <div class="results" aria-live="polite">
        {#if resolved.length === 0}
          <p class="hint mono">
            {#if quickParse.invalidTokens.length > 0 && picked === null}
              No match for {quickParse.invalidTokens.join(', ')} in this tuning.
            {:else}
              Type a note or click a fret below.
            {/if}
          </p>
        {/if}

        {#each resolved as r (r.index)}
          <div class="result">
            <button
              type="button"
              class="note-badge"
              class:black={isBlackKey(r.chosen.midi)}
              onclick={() => playNote(r.chosen.midi)}
              aria-label="Play {labelOf(r.chosen.midi)}"
            >
              <span class="note-name mono">{labelOf(r.chosen.midi)}</span>
              <span class="note-sub mono">S{r.chosen.stringNumber}·f{r.chosen.fret} · {r.chosen.hand}</span>
            </button>
            {#each r.others as alt (alt.index)}
              <button type="button" class="also-chip mono" onclick={() => chooseAlternative(r.index, alt.index)}>
                Also S{alt.candidate.stringNumber}·f{alt.candidate.fret} → {labelOf(alt.candidate.midi)}
              </button>
            {/each}
          </div>
        {/each}
      </div>

      <div class="actions">
        <button type="button" class="btn" disabled={resolved.length === 0} onclick={playResolved}>▶ Play</button>
        <label class="toggle">
          <input type="checkbox" bind:checked={arpeggio} />
          Arpeggio
        </label>
        <button
          type="button"
          class="btn btn-primary"
          disabled={resolved.length === 0}
          onclick={() => store.insertNotes(quickSpecs(), 'append')}
        >+ Insert to Active Line</button>
      </div>

      <div class="fretboard">
        <div class="fret-grid" role="group" aria-label="Mini fretboard">
          <div class="corner"></div>
          {#each FRETS as f (f)}
            <div class="fret-head mono">{f}</div>
          {/each}

          {#each STRING_ROWS as s (s)}
            <div class="string-label mono">S{s}</div>
            {#each FRETS as f (f)}
              <button
                type="button"
                class="fret-cell mono"
                class:picked={picked !== null && picked.stringNumber === s && picked.fret === f}
                onclick={() => pickFret(s, f)}
                aria-label="String {s} fret {f}, {labelAt(s, f)}"
              >{labelAt(s, f)}</button>
            {/each}
          {/each}

          <div class="corner"></div>
          {#each FRETS as f (f)}
            <div class="marker">{#if FRET_MARKERS.includes(f)}<span></span>{/if}</div>
          {/each}
        </div>
      </div>
    </div>
  {:else}
    <div class="body">
      <textarea
        class="tab-textarea mono"
        aria-label="ASCII tab"
        spellcheck="false"
        rows="8"
        bind:value={tabText}
      ></textarea>

      <div class="actions">
        <div class="group">
          <span class="toolbar-label" id="px-label">Spacing px/col</span>
          <input type="range" min={PX_MIN} max={PX_MAX} step="1" bind:value={pxPerCol} aria-labelledby="px-label" />
          <span class="mono value">{pxPerCol}</span>
        </div>
        <span class="pill mono">{tabSummary}</span>
      </div>

      {#if tabParse.warning}
        <p class="notice" role="alert">{tabParse.warning}</p>
      {/if}

      <div class="actions">
        <button type="button" class="btn" class:btn-primary={previewing} disabled={tabParse.notes.length === 0} onclick={togglePreview}>
          {previewing ? '■ Stop' : '▶ Preview'}
        </button>
        <button
          type="button"
          class="btn btn-primary"
          disabled={tabParse.notes.length === 0}
          onclick={() => store.insertNotes(tabSpecs(), 'append')}
        >+ Append to Active Line</button>
        <button
          type="button"
          class="btn"
          disabled={tabParse.notes.length === 0}
          onclick={() => store.insertNotes(tabSpecs(), 'newLine', 'Guitar tab')}
        >+ Insert as New Line</button>
      </div>
    </div>
  {/if}
</section>

<style>
  .converter {
    overflow: hidden;
  }

  .card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 12px;
    padding: 10px 14px;
    border-bottom: var(--border-ink);
  }

  .spacer {
    flex: 1;
  }

  .strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 16px;
    padding: 10px 14px;
    background: var(--bg-subtle);
    border-bottom: var(--border-ink);
  }

  .group {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .chips {
    flex-wrap: wrap;
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 3px 2px 8px;
    background: var(--bg-surface);
    border: var(--border-ink);
    border-radius: var(--radius-note);
    font: 600 12px/1 var(--font-mono);
  }

  .chip button {
    min-width: 22px;
    min-height: 22px;
    padding: 0;
    background: var(--bg-surface);
    color: var(--ink-primary);
    border: var(--border-ink);
    border-radius: var(--radius-note);
    font: 700 12px/1 var(--font-mono);
    cursor: pointer;
  }

  .value {
    min-width: 20px;
    text-align: center;
    font-weight: 700;
  }

  .body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px 14px;
  }

  .quick-input {
    width: 100%;
    box-sizing: border-box;
  }

  .hint {
    margin: 0;
    font-size: 12px;
    color: var(--ink-muted);
  }

  .results {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 10px;
    min-height: 48px;
  }

  .result {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
  }

  .note-badge {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 3px;
    padding: 5px 9px;
    background: var(--note-white-rh);
    color: var(--ink-primary);
    border: var(--border-ink);
    border-radius: var(--radius-note);
    box-shadow: var(--shadow-control);
    cursor: pointer;
    text-align: left;
  }

  .note-badge.black {
    background: var(--note-black-rh);
    color: var(--bg-surface);
  }

  .note-name {
    font: 700 15px/1 var(--font-mono);
  }

  .note-sub {
    font: 500 10px/1 var(--font-mono);
    opacity: 0.8;
  }

  .also-chip {
    padding: 4px 6px;
    background: var(--bg-subtle);
    color: var(--ink-primary);
    border: var(--border-ink);
    border-radius: var(--radius-control);
    font: 600 11px/1.2 var(--font-mono);
    cursor: pointer;
    text-align: left;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }

  .toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font: 600 12px/1 var(--font-ui);
  }

  .pill {
    padding: 4px 10px;
    background: var(--bg-surface);
    border: var(--border-ink);
    border-radius: 999px;
    font: 600 12px/1 var(--font-mono);
  }

  .fretboard {
    overflow-x: auto;
    background: var(--bg-surface);
    border: var(--border-ink);
    border-radius: var(--radius-control);
  }

  .fret-grid {
    display: grid;
    grid-template-columns: 40px repeat(16, minmax(40px, 1fr));
    min-width: 700px;
  }

  .corner {
    border-bottom: var(--border-ink);
  }

  .fret-head {
    padding: 4px 0;
    border-bottom: var(--border-ink);
    background: var(--bg-subtle);
    font: 600 10px/1 var(--font-mono);
    color: var(--ink-muted);
    text-align: center;
  }

  .string-label {
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--bg-subtle);
    border-right: var(--border-ink);
    font: 600 11px/1 var(--font-mono);
  }

  .fret-cell {
    height: 30px;
    padding: 0;
    background: transparent;
    color: var(--ink-muted);
    border: 0;
    border-right: 1px solid var(--grid-line);
    border-bottom: 1px solid var(--grid-line);
    font: 600 9px/1 var(--font-mono);
    cursor: pointer;
  }

  .fret-cell:hover {
    background: var(--bg-subtle);
  }

  .fret-cell.picked {
    background: var(--accent);
    color: var(--bg-surface);
  }

  .marker {
    height: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .marker span {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--ink-muted);
  }

  .tab-textarea {
    display: block;
    width: 100%;
    box-sizing: border-box;
    min-height: 160px;
    padding: 10px 12px;
    background: var(--bg-surface);
    color: var(--ink-primary);
    border: var(--border-ink);
    border-radius: var(--radius-control);
    font: 500 13px/1.5 var(--font-mono);
    white-space: pre;
    overflow-x: auto;
    resize: vertical;
  }
</style>
