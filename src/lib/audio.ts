// Keyline — zero-dependency Web Audio piano synth and playback scheduler (SPEC.md §8).

import type { PlaybackFrame, PlaybackHandle, PlaybackOptions, SheetLine, NoteSpan } from './types';
import { CONTENT_X } from './layout';

// ---- Constants (§8) --------------------------------------------------------

/** pxPerBeat from §5; playback speed = (bpm / 60) * PX_PER_BEAT px/sec. */
export const PX_PER_BEAT = 80;
export const DEFAULT_DURATION_SEC = 0.45;

const ATTACK_SEC = 0.008; // 8ms
const DECAY_SEC = 0.25; // decay to SUSTAIN_LEVEL over 250ms
const RELEASE_SEC = 0.18; // gentle release 180ms
const SUSTAIN_LEVEL = 0.25;
const MASTER_GAIN = 0.25;
const SINE_GAIN = 0.18;
const MIN_DURATION_SEC = 0.01;

const LOOKAHEAD_SEC = 0.15;
const START_DELAY_SEC = 0.05;
const STOP_FADE_SEC = 0.01;

// ---- Audio graph -----------------------------------------------------------

interface Voice {
  env: GainNode;
  oscs: OscillatorNode[];
}

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
const voices = new Set<Voice>();

/**
 * Lazily creates the single AudioContext and its master gain.
 * Returns null when Web Audio is unavailable (e.g. during SSR).
 */
export function getAudioContext(): AudioContext | null {
  if (ctx) return ctx;
  if (typeof window === 'undefined') return null;

  const Ctor: typeof AudioContext | undefined =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;

  ctx = new Ctor();
  master = ctx.createGain();
  master.gain.value = MASTER_GAIN;
  master.connect(ctx.destination);
  return ctx;
}

/** Resumes the context. Call from the first pointer or key gesture. */
export async function resumeAudio(): Promise<void> {
  const c = getAudioContext();
  if (c && c.state === 'suspended') {
    await c.resume();
  }
}

/** freq = 440 * 2^((midi - 69) / 12) */
export function midiToFrequency(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Envelope level `elapsed` seconds after note-on: attack 0→1, decay 1→0.25, then sustain. */
function envelopeLevelAt(elapsed: number): number {
  if (elapsed <= 0) return 0;
  if (elapsed < ATTACK_SEC) return elapsed / ATTACK_SEC;
  if (elapsed < ATTACK_SEC + DECAY_SEC) {
    const p = (elapsed - ATTACK_SEC) / DECAY_SEC;
    return 1 + (SUSTAIN_LEVEL - 1) * p;
  }
  return SUSTAIN_LEVEL;
}

/**
 * Schedules one piano-like voice starting at `when` (AudioContext time).
 * Triangle + quiet sine at 2f → lowpass (min(4200, f*6) → f*1.8) → ADSR gain → master.
 * Returns the time at which the voice is silent.
 */
function scheduleVoice(c: AudioContext, out: AudioNode, midi: number, when: number, durationSec: number): number {
  const freq = midiToFrequency(midi);
  const dur = Math.max(MIN_DURATION_SEC, durationSec);
  const releaseStart = when + dur;
  const releaseEnd = releaseStart + RELEASE_SEC;

  const tri = c.createOscillator();
  tri.type = 'triangle';
  tri.frequency.setValueAtTime(freq, when);

  const sine = c.createOscillator();
  sine.type = 'sine';
  sine.frequency.setValueAtTime(freq * 2, when);

  const sineGain = c.createGain();
  sineGain.gain.value = SINE_GAIN;

  const filter = c.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(Math.min(4200, freq * 6), when);
  filter.frequency.exponentialRampToValueAtTime(freq * 1.8, releaseStart);

  const env = c.createGain();
  env.gain.setValueAtTime(0, when);
  env.gain.linearRampToValueAtTime(1, when + ATTACK_SEC);
  env.gain.linearRampToValueAtTime(SUSTAIN_LEVEL, when + ATTACK_SEC + DECAY_SEC);
  // Pin the level at release start (this also drops any ramp that would run past it), then release.
  env.gain.cancelScheduledValues(releaseStart);
  env.gain.setValueAtTime(envelopeLevelAt(releaseStart - when), releaseStart);
  env.gain.linearRampToValueAtTime(0, releaseEnd);

  tri.connect(filter);
  sine.connect(sineGain);
  sineGain.connect(filter);
  filter.connect(env);
  env.connect(out);

  const voice: Voice = { env, oscs: [tri, sine] };
  voices.add(voice);
  tri.onended = () => {
    voices.delete(voice);
  };

  tri.start(when);
  sine.start(when);
  tri.stop(releaseEnd);
  sine.stop(releaseEnd);
  return releaseEnd;
}

/** Plays a single note immediately. */
export function playNote(midi: number, durationSec: number = DEFAULT_DURATION_SEC): void {
  const c = getAudioContext();
  if (!c || !master) return;
  if (c.state === 'suspended') void c.resume();
  scheduleVoice(c, master, midi, c.currentTime, durationSec);
}

/** Fades out and stops every voice that is sounding or scheduled. */
export function stopAllNotes(): void {
  if (!ctx) return;
  const now = ctx.currentTime;
  for (const v of voices) {
    v.env.gain.cancelScheduledValues(now);
    v.env.gain.setTargetAtTime(0, now, STOP_FADE_SEC);
    for (const osc of v.oscs) osc.stop(now + STOP_FADE_SEC * 5);
  }
}

// ---- Playback scheduler (§8) -----------------------------------------------

interface ScheduledNote {
  /** Seconds after playback start. */
  time: number;
  midi: number;
  duration: number;
}

/** Content width of a line in px, measured from CONTENT_X to its right-most note edge. */
export function lineWidthFromNotes(notes: readonly NoteSpan[]): number {
  let right = CONTENT_X;
  for (const n of notes) right = Math.max(right, n.x + n.width);
  return right - CONTENT_X;
}

/**
 * Plays the song line by line on the AudioContext clock. Notes are scheduled
 * in a lookahead window from requestAnimationFrame; the playhead is derived
 * from ctx.currentTime, so visual and audio timing stay in step.
 *
 * Each note triggers once when the playhead reaches note.x and lasts
 * note.width / ((bpm / 60) * 80) seconds. Calling stop() silences the song.
 * onEnd fires when the last line finishes and its notes have been scheduled
 * (the release tail still rings out).
 */
export function startPlayback(lines: readonly SheetLine[], options: PlaybackOptions): PlaybackHandle {
  const c = getAudioContext();
  const out = master;
  if (!c || !out || typeof requestAnimationFrame === 'undefined') {
    options.onEnd?.();
    return { stop() {} };
  }
  if (c.state === 'suspended') void c.resume();

  const pxPerSec = (options.bpm / 60) * PX_PER_BEAT;

  // Line start times (seconds from playback start), sequential across lines.
  const lineStarts: number[] = [];
  let cursor = 0;
  lines.forEach((line, i) => {
    const widthPx = options.lineWidths?.[i] ?? lineWidthFromNotes(line.notes);
    lineStarts.push(cursor);
    cursor += Math.max(0, widthPx) / pxPerSec;
  });
  const totalSec = cursor;

  const events: ScheduledNote[] = [];
  lines.forEach((line, i) => {
    for (const n of line.notes) {
      events.push({
        time: lineStarts[i] + Math.max(0, n.x - CONTENT_X) / pxPerSec,
        midi: n.midi,
        duration: n.width / pxPerSec,
      });
    }
  });
  events.sort((a, b) => a.time - b.time);

  const t0 = c.currentTime + START_DELAY_SEC;
  let nextEvent = 0;
  let stopped = false;
  let rafId = 0;

  const lineAt = (elapsed: number): number => {
    let idx = 0;
    for (let i = 0; i < lineStarts.length; i++) {
      if (lineStarts[i] <= elapsed) idx = i;
      else break;
    }
    return idx;
  };

  const tick = () => {
    if (stopped) return;

    const elapsed = c.currentTime - t0;

    // Schedule notes that fall inside the lookahead window.
    const horizon = elapsed + LOOKAHEAD_SEC;
    while (nextEvent < events.length && events[nextEvent].time < horizon) {
      const ev = events[nextEvent++];
      const when = Math.max(c.currentTime, t0 + ev.time);
      scheduleVoice(c, out, ev.midi, when, ev.duration);
    }

    if (elapsed >= 0) {
      if (elapsed >= totalSec && nextEvent >= events.length) {
        stopped = true;
        options.onEnd?.();
        return;
      }
      if (elapsed < totalSec) {
        const idx = lineAt(elapsed);
        const frame: PlaybackFrame = {
          lineIndex: idx,
          playheadX: CONTENT_X + (elapsed - lineStarts[idx]) * pxPerSec,
        };
        options.onFrame?.(frame);
      }
    }

    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      cancelAnimationFrame(rafId);
      stopAllNotes();
    },
  };
}
