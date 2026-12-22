<script lang="ts" module>
  import type { Arrangement, HandFilter } from '../lib/practice';

  /** Practice settings live in memory only, so they survive a trip back to Edit. */
  const settings = $state({
    current: 0,
    hand: 'both' as HandFilter,
    arrangement: 'written' as Arrangement,
    tempo: 100,
    loopStart: null as number | null,
    loopEnd: null as number | null,
  });
</script>

<script lang="ts">
  import { onDestroy } from 'svelte';
  import { store } from '../lib/store.svelte';
  import { lineWidthFromNotes, playNote, resumeAudio, startPlayback, stopAllNotes, PX_PER_BEAT } from '../lib/audio';
  import { CONTENT_X, createLyricMeasurer } from '../lib/layout';
  import { isBlackKey, midiLabel, octaveFromMidi, pitchClassLabel } from '../lib/music';
  import {
    addFingers,
    buildSection,
    buildSteps,
    keyboardRange,
    loopSteps,
    nextStep,
    notesFor,
    previousStep,
    simplify,
    stepTitle,
    visibleSteps,
    type PracticeNote,
  } from '../lib/practice';
  import type { PlaybackHandle } from '../lib/types';

  let { onExit }: { onExit: () => void } = $props();

  const HANDS: ReadonlyArray<{ value: HandFilter; label: string }> = [
    { value: 'both', label: 'Both' },
    { value: 'RH', label: 'Right' },
    { value: 'LH', label: 'Left' },
  ];
  const ARRANGEMENTS: ReadonlyArray<{ value: Arrangement; label: string }> = [
    { value: 'written', label: 'As written' },
    { value: 'simple', label: 'Simple' },
  ];
  /** Shortest sound of a single Listen, so a short note can still be heard. */
  const LISTEN_MIN_SEC = 0.6;

  function measurer() {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) throw new Error('Keyline: 2D canvas context is unavailable');
    return createLyricMeasurer(ctx);
  }
  const measure = measurer();

  const written = $derived(buildSteps(store.lines, measure));
  const lineWidths = $derived(store.lines.map((l) => lineWidthFromNotes(l.notes)));
  // Fingered before the hand filter and the loop, so neither changes a note's finger.
  const steps = $derived(addFingers(settings.arrangement === 'simple' ? simplify(written) : written, lineWidths));
  const visible = $derived(visibleSteps(steps, settings.hand));
  const loop = $derived(loopSteps(visible, settings.loopStart, settings.loopEnd));

  /** Index into `steps` of the step on screen: the chosen one, or the nearest the filter keeps. */
  const at = $derived(visible.find((i) => i >= settings.current) ?? visible[visible.length - 1] ?? -1);
  const step = $derived(at >= 0 ? steps[at] : null);
  const position = $derived(visible.indexOf(at) + 1);
  const upcoming = $derived.by(() => {
    if (at < 0) return null;
    const i = nextStep(visible, loop, at);
    return i === at ? null : steps[i];
  });
  const current = $derived(step ? notesFor(step, settings.hand) : []);

  const lyric = $derived.by(() => {
    const text = step ? (store.lines[step.lineIndex]?.text ?? '') : '';
    const word = step?.word;
    if (!word) return { before: text, word: '', after: '' };
    return { before: text.slice(0, word.start), word: text.slice(word.start, word.end), after: text.slice(word.end) };
  });

  // ---- Keyboard drawing -------------------------------------------------------

  const range = $derived(keyboardRange(steps));

  interface Key {
    midi: number;
    black: boolean;
    /** White keys to the left of this key. */
    before: number;
  }

  const keys = $derived.by(() => {
    const out: Key[] = [];
    let whites = 0;
    for (let midi = range.low; midi <= range.high; midi++) {
      const black = isBlackKey(midi);
      out.push({ midi, black, before: whites });
      if (!black) whites++;
    }
    return { list: out, whites };
  });

  const pressed = $derived.by(() => {
    const map = new Map<number, PracticeNote[]>();
    for (const n of current) map.set(n.midi, [...(map.get(n.midi) ?? []), n]);
    return map;
  });
  const hinted = $derived(
    new Map((upcoming ? notesFor(upcoming, settings.hand) : []).map((n) => [n.midi, n.hand])),
  );

  /** One entry per hand pressing a key, left first. */
  function byHand(notes: readonly PracticeNote[]): PracticeNote[] {
    return (['LH', 'RH'] as const).flatMap((hand) => notes.find((n) => n.hand === hand) ?? []);
  }

  function spoken(n: PracticeNote): string {
    const finger = n.finger ? ` finger ${n.finger}` : '';
    return `${midiLabel(n.midi, n.accidental)} ${n.hand}${finger}`;
  }

  /** `C#`, or `Db` when the song spells it that way. */
  function keyName(note: PracticeNote): string {
    return pitchClassLabel(note.midi % 12, note.accidental);
  }

  let scroller: HTMLDivElement | undefined = $state();

  // Bring the keys to press into view on a narrow screen; the lowest one wins when they do not all fit.
  $effect(() => {
    void current;
    const box = scroller;
    if (!box) return;
    const active = [...box.querySelectorAll<HTMLElement>('[data-active]')];
    if (active.length === 0) return;
    const left = Math.min(...active.map((k) => k.offsetLeft));
    const right = Math.max(...active.map((k) => k.offsetLeft + k.offsetWidth));
    if (left >= box.scrollLeft && right <= box.scrollLeft + box.clientWidth) return;
    box.scrollLeft = right - left <= box.clientWidth ? (left + right - box.clientWidth) / 2 : left - 8;
  });

  // ---- Playback ---------------------------------------------------------------

  let playing = $state(false);
  let handle: PlaybackHandle | null = null;
  /** Identifies the current run, so a stopped one's late callbacks do nothing. */
  let run = 0;

  const bpm = $derived((store.song.bpm * settings.tempo) / 100);

  function stop(): void {
    run++;
    handle?.stop();
    handle = null;
    stopAllNotes();
    playing = false;
  }

  function playSection(): void {
    stop();
    const indices = loop ?? visible;
    if (indices.length === 0) return;
    void resumeAudio();
    const token = run;
    const section = buildSection(steps, indices, settings.hand, lineWidths);
    const repeats = loop !== null;
    let starting = true;
    let ended = false;
    settings.current = indices[0];
    playing = true;
    const next = startPlayback([section.line], {
      bpm,
      lineWidths: [section.width],
      onFrame: (frame) => {
        if (token !== run) return;
        const elapsed = frame.playheadX - CONTENT_X;
        let k = 0;
        while (k + 1 < indices.length && section.offsets[k + 1] <= elapsed) k++;
        settings.current = indices[k];
      },
      onEnd: () => {
        if (token !== run) return;
        ended = true;
        handle = null;
        // Without audio the end arrives at once; repeating would never return.
        if (repeats && !starting) playSection();
        else playing = false;
      },
    });
    starting = false;
    if (!ended && token === run) handle = next;
  }

  function togglePlay(): void {
    if (playing) stop();
    else playSection();
  }

  function listen(): void {
    stop();
    void resumeAudio();
    const pxPerSec = (bpm / 60) * PX_PER_BEAT;
    for (const n of current) playNote(n.midi, Math.max(LISTEN_MIN_SEC, n.width / pxPerSec));
  }

  function go(direction: 1 | -1): void {
    stop();
    if (at < 0) return;
    settings.current = direction === 1 ? nextStep(visible, loop, at) : previousStep(visible, loop, at);
  }

  /** Every setting change stops playback. */
  function change(update: Partial<typeof settings>): void {
    stop();
    Object.assign(settings, update);
  }

  function setLoop(end: 'loopStart' | 'loopEnd', select: HTMLSelectElement): void {
    change({ [end]: select.value === '' ? null : Number(select.value) });
    if (loop && !loop.includes(at)) settings.current = loop[0];
    // Give the arrow keys and Space back to the steps.
    select.blur();
  }

  // The mode switch stops editor playback; leaving Practice stops this one.
  onDestroy(stop);

  // ---- Keys -------------------------------------------------------------------

  function isField(target: EventTarget | null): boolean {
    return target instanceof HTMLInputElement || target instanceof HTMLSelectElement;
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey || isField(event.target)) return;
    if (event.key === ' ') {
      // Also keeps a focused button from being pressed by the same Space.
      event.preventDefault();
      if (!event.repeat) togglePlay();
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      go(1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      go(-1);
    }
  }

  function onKeyup(event: KeyboardEvent): void {
    if (event.key === ' ' && !isField(event.target)) event.preventDefault();
  }
</script>

<svelte:window onkeydown={onKeydown} onkeyup={onKeyup} />

<main class="practice">
  {#if !step}
    <section class="card empty">
      {#if written.length === 0}
        <p>There are no notes to practise yet.</p>
        <button type="button" class="btn btn-primary" onclick={onExit}>Back to Edit</button>
      {:else}
        <p>No notes for this hand.</p>
        <button type="button" class="btn btn-primary" onclick={() => change({ hand: 'both' })}>Show both hands</button>
      {/if}
    </section>
  {:else}
    <section class="stage" aria-live={playing ? 'off' : 'polite'}>
      <p class="quiet mono">Step {position} of {visible.length}</p>
      <h1 class="chord" class:long={!step.chord && current.length > 3}>{stepTitle(step, settings.hand)}</h1>
      <p class="lyric">{lyric.before}{#if lyric.word}<mark>{lyric.word}</mark>{/if}{lyric.after}</p>
      <p class="quiet">Next: <strong>{upcoming ? stepTitle(upcoming, settings.hand) : '—'}</strong></p>
    </section>

    <div class="keys-scroll card" bind:this={scroller}>
      <div
        class="keyboard"
        role="img"
        aria-label={`Press ${current.map(spoken).join(', ')}`}
        style:--whites={keys.whites}
      >
        {#each keys.list as key (key.midi)}
          {@const notes = pressed.get(key.midi)}
          {@const hint = hinted.get(key.midi)}
          <div
            class="key"
            class:black={key.black}
            class:rh={notes?.[0].hand === 'RH'}
            class:lh={notes && notes[0].hand === 'LH'}
            class:hint-rh={hint === 'RH'}
            class:hint-lh={hint === 'LH'}
            data-active={notes ? '' : undefined}
            style:--before={key.before}
          >
            {#if notes}
              <span>{keyName(notes[0])}</span>
              {#each byHand(notes) as n (n.hand)}
                <span class="hand-finger">
                  {#if n.finger}<span class="finger">{n.finger}</span>{/if}
                  <span class="tag">{n.hand === 'RH' ? 'R' : 'L'}</span>
                </span>
              {/each}
            {:else if key.midi % 12 === 0}
              <span class="octave">C{octaveFromMidi(key.midi)}</span>
            {/if}
          </div>
        {/each}
      </div>
    </div>

    <div class="transport">
      <button type="button" class="btn" disabled={previousStep(visible, loop, at) === at} onclick={() => go(-1)}>← Previous</button>
      <button type="button" class="btn" onclick={listen}>Listen</button>
      <button type="button" class="btn btn-primary" onclick={togglePlay}>{playing ? '■ Stop' : '▶ Play section'}</button>
      <button type="button" class="btn" disabled={!upcoming} onclick={() => go(1)}>Next →</button>
    </div>

    <div class="settings">
      <div class="setting">
        <span class="toolbar-label" id="practice-hand">Hand</span>
        <div class="segmented" role="group" aria-labelledby="practice-hand">
          {#each HANDS as option (option.value)}
            <button type="button" aria-pressed={settings.hand === option.value} onclick={() => change({ hand: option.value })}>{option.label}</button>
          {/each}
        </div>
      </div>

      <div class="setting">
        <span class="toolbar-label" id="practice-arrangement">Arrangement</span>
        <div class="segmented" role="group" aria-labelledby="practice-arrangement">
          {#each ARRANGEMENTS as option (option.value)}
            <button type="button" aria-pressed={settings.arrangement === option.value} onclick={() => change({ arrangement: option.value })}>{option.label}</button>
          {/each}
        </div>
      </div>

      <label class="setting">
        <span class="toolbar-label">Tempo</span>
        <input
          type="range"
          min="25"
          max="100"
          step="5"
          value={settings.tempo}
          oninput={(e) => change({ tempo: Number(e.currentTarget.value) })}
          onpointerup={(e) => e.currentTarget.blur()}
        />
        <span class="mono tempo">{settings.tempo}% · {Math.round(bpm)} BPM</span>
      </label>

      <div class="setting">
        <span class="toolbar-label">Loop</span>
        {#each [{ end: 'loopStart', label: 'Loop start', none: 'from…' }, { end: 'loopEnd', label: 'Loop end', none: 'to…' }] as const as side (side.end)}
          <select
            class="input"
            aria-label={side.label}
            value={String(settings[side.end] ?? '')}
            onchange={(e) => setLoop(side.end, e.currentTarget)}
          >
            <option value="">{side.none}</option>
            {#each steps as s, i (i)}
              <option value={String(i)}>{i + 1}. {stepTitle(s)}</option>
            {/each}
          </select>
        {/each}
      </div>
    </div>
  {/if}
</main>

<style>
  .practice {
    display: flex;
    flex-direction: column;
    gap: 20px;
    width: 100%;
    max-width: 1100px;
    box-sizing: border-box;
    margin: 0 auto;
    padding: 24px 12px 32px;
  }

  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    padding: 32px 16px;
    text-align: center;
  }

  .stage {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    text-align: center;
  }

  .stage p {
    margin: 0;
  }

  .quiet {
    font-size: 13px;
    color: var(--ink-muted);
  }

  .chord {
    margin: 0;
    font-size: clamp(44px, 12vw, 88px);
    font-weight: 800;
    line-height: 1.1;
    overflow-wrap: anywhere;
  }

  .chord.long {
    font-size: clamp(28px, 7vw, 48px);
  }

  .lyric {
    min-height: 1.5em;
    font-size: 20px;
    white-space: pre-wrap;
  }

  .lyric mark {
    background: var(--accent);
    color: var(--bg-surface);
    border-radius: var(--radius-note);
    padding: 0 3px;
  }

  .keys-scroll {
    overflow-x: auto;
    padding: 10px;
  }

  /* White keys share the width and never shrink below --white-min; black keys sit on their seams. */
  .keyboard {
    --white-min: 28px;
    position: relative;
    display: flex;
    min-width: calc(var(--whites) * var(--white-min));
    height: 180px;
  }

  .key {
    display: flex;
    flex: 1;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    gap: 2px;
    box-sizing: border-box;
    min-width: 0;
    padding-bottom: 6px;
    background: var(--bg-surface);
    color: var(--ink-primary);
    border: 1px solid var(--ink-primary);
    border-radius: 0 0 var(--radius-note) var(--radius-note);
    font: 700 11px/1 var(--font-mono);
  }

  .key.black {
    position: absolute;
    top: 0;
    left: calc((var(--before) - 0.32) * 100% / var(--whites));
    width: calc(64% / var(--whites));
    height: 62%;
    z-index: 1;
    background: var(--ink-primary);
    color: var(--bg-surface);
  }

  .key.hint-rh {
    outline: 2px dashed var(--rh-badge);
    outline-offset: -5px;
  }

  .key.hint-lh {
    outline: 2px dashed var(--lh-badge);
    outline-offset: -5px;
  }

  .key.rh {
    background: var(--rh-badge);
    color: var(--bg-surface);
  }

  .key.lh {
    background: var(--lh-badge);
    color: var(--bg-surface);
  }

  .hand-finger {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1px;
  }

  .finger {
    font-size: 22px;
    font-weight: 800;
    line-height: 1;
  }

  .tag {
    font-size: 10px;
  }

  .octave {
    font-size: 9px;
    color: var(--ink-muted);
  }

  .transport {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 10px;
  }

  .settings {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 12px 24px;
    padding-top: 16px;
    border-top: 1px solid var(--grid-line);
  }

  .setting {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 8px;
  }

  .setting select {
    max-width: 130px;
  }

  .tempo {
    min-width: 110px;
    font-size: 12px;
    color: var(--ink-muted);
  }

  /* Phones: narrower keys, so three octaves show both hands at once, and one row of buttons. */
  @media (max-width: 640px) {
    .keys-scroll {
      padding: 6px;
    }

    .keyboard {
      --white-min: 15px;
    }

    .key.black {
      font-size: 8px;
    }

    .finger {
      font-size: 16px;
    }

    .key.black .finger {
      font-size: 14px;
    }

    .transport {
      gap: 6px;
    }

    .transport .btn {
      padding: 4px 8px;
      font-size: 12px;
    }
  }

  input[type='range'] {
    accent-color: var(--accent);
  }
</style>
