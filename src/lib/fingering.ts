// Keyline — finger numbers for Practice mode (SPEC-v4 §4). Pure module: no DOM or Svelte imports.
//
// Each hand is solved on its own by dynamic programming over its onsets: a state is the set of
// fingers on one onset, and the cost is how awkward that shape is plus how awkward it is to get
// there from the onset before. The model is written for the right hand only. The left hand is its
// mirror image around D, where the keyboard's black and white keys are symmetric.

import { PX_PER_BEAT, isBlackKey } from './music';
import type { Hand } from './types';

const MAX_KEYS = 5;
const MAX_SPAN = 15;
/** Reflection around D4: mirror(midi) = MIRROR - midi. */
const MIRROR = 124;

/** Finger pair: comfortable distance in semitones [from, to], and the widest usable distance. */
type Reach = readonly [from: number, to: number, max: number];

const REACH: Readonly<Record<number, Reach>> = {
  12: [1, 5, 10],
  13: [3, 5, 12],
  14: [5, 9, 14],
  15: [7, 12, 15],
  23: [1, 3, 5],
  24: [2, 5, 7],
  25: [5, 8, 10],
  34: [1, 2, 4],
  35: [3, 5, 7],
  45: [1, 3, 5],
};

/** Semitones from the thumb to each finger when the hand rests over five neighbouring white keys. */
const REST_OFFSET = [0, 0, 2, 4, 5, 7];

/** Cost per semitone outside the comfortable distance. */
const STRETCH = 1;
/** Small pull towards the resting shape, so that of two comfortable fingerings the natural one wins. */
const SHAPE = 0.08;
/** Lifting the hand to a new position: a fixed cost plus the distance; past an octave it hardly grows. */
const MOVE = 5;
const MOVE_PER_SEMITONE = 0.3;
const MOVE_DISTANCE_CAP = 12;
const MOVE_PER_FAR_SEMITONE = 0.05;
/** One finger hopping to a key close by, where another finger could simply have played it. */
const SLIDE = 2;
const SLIDE_DISTANCE = 4;
/** Thumb passing under 2, 3 or 4 (or that finger over the thumb). Under 3 is the usual one. */
const CROSS: Readonly<Record<number, number>> = { 2: 2.5, 3: 2, 4: 2.8 };
/** A wider pass is harder, and past a whole step much harder: scales cross, arpeggios only if need be. */
const CROSS_PER_SEMITONE = 0.25;
const CROSS_PER_WIDE_SEMITONE = 0.25;
const CROSS_STEP = 2;
const CROSS_REACH = 5;
/** A different finger on the key just played. */
const CHANGE_FINGER = 2;
/** Black keys, in single lines; in chords only a fraction of it. */
const BLACK_THUMB = 1.5;
const BLACK_LITTLE = 0.7;
const BLACK_IN_CHORD = 0.08;
/** 1, 2 and 3 before 4 and 5 when nothing else decides. The ring finger is the weakest. */
const WEAK = [0, 0, 0, 0, 0.2, 0.12];
/**
 * A chord hand moving. Shifting a shape is ordinary, so this is far below MOVE and too small to
 * make an unusual shape worth holding just to stay put.
 */
const CHORD_SHIFT_PER_SEMITONE = 0.05;
/** All held keys of a chord change changing finger. Inversions often must, so this is small. */
const CHORD_REFINGER = 0.3;
/** After this gap between onsets the hand is free to reposition, and movement costs a fraction. */
const REST_PX = 4 * PX_PER_BEAT;
const REST_FACTOR = 0.2;

interface Shape {
  /** Keys as the right hand sees them, ascending and distinct. */
  keys: number[];
  fingers: number[];
}

/** Every ascending choice of `count` fingers, in a fixed order. */
function fingerSets(count: number, from = 1): number[][] {
  if (count === 0) return [[]];
  const out: number[][] = [];
  for (let f = from; f <= 6 - count; f++) {
    for (const rest of fingerSets(count - 1, f + 1)) out.push([f, ...rest]);
  }
  return out;
}

const FINGER_SETS = [0, 1, 2, 3, 4, 5].map((n) => fingerSets(n));

/** How far the distance `apart` between a lower and a higher finger is from comfortable. */
function stretch(lower: number, higher: number, apart: number): number {
  const [from, to] = REACH[lower * 10 + higher];
  const outside = apart < from ? from - apart : apart > to ? apart - to : 0;
  return STRETCH * outside + SHAPE * Math.abs(apart - (REST_OFFSET[higher] - REST_OFFSET[lower]));
}

/** Cost of holding one onset: the shape of the hand, black keys and weak fingers. */
function holdCost({ keys, fingers }: Shape): number {
  const single = keys.length === 1;
  let cost = 0;
  keys.forEach((key, i) => {
    const finger = fingers[i];
    cost += WEAK[finger];
    if (isBlackKey(key)) {
      const black = finger === 1 ? BLACK_THUMB : finger === 5 ? BLACK_LITTLE : 0;
      cost += single ? black : black * BLACK_IN_CHORD;
    }
    if (i > 0) {
      const apart = key - keys[i - 1];
      cost += stretch(fingers[i - 1], finger, apart);
      // Beyond the widest reach the shape is all but impossible.
      cost += 4 * Math.max(0, apart - REACH[fingers[i - 1] * 10 + finger][2]);
    }
  });
  // The outer pair sets how wide the hand has to open.
  const last = keys.length - 1;
  if (last > 1) cost += stretch(fingers[0], fingers[last], keys[last] - keys[0]);
  return cost;
}

/** Cost of playing `key` with `finger` right after `previousKey` with `previousFinger`. */
function stepCost(previousKey: number, previousFinger: number, key: number, finger: number): number {
  const distance = key - previousKey;
  if (distance === 0) return finger === previousFinger ? 0 : CHANGE_FINGER;

  const displacement = Math.abs(key - REST_OFFSET[finger] - (previousKey - REST_OFFSET[previousFinger]));
  const move =
    MOVE +
    MOVE_PER_SEMITONE * Math.min(displacement, MOVE_DISTANCE_CAP) +
    MOVE_PER_FAR_SEMITONE * Math.max(0, displacement - MOVE_DISTANCE_CAP);

  if (finger === previousFinger) {
    return move + (Math.abs(distance) <= SLIDE_DISTANCE ? SLIDE : 0);
  }

  const lower = Math.min(finger, previousFinger);
  const higher = Math.max(finger, previousFinger);
  const apart = finger > previousFinger ? distance : -distance;
  if (apart > 0) {
    // Fingers stay in their natural order.
    return apart > REACH[lower * 10 + higher][2] ? move : Math.min(move, stretch(lower, higher, apart));
  }
  // Fingers cross: only the thumb passing under, or a finger passing over it.
  if (lower === 1 && higher < 5 && -apart <= CROSS_REACH) {
    return CROSS[higher] + CROSS_PER_SEMITONE * -apart + CROSS_PER_WIDE_SEMITONE * Math.max(0, -apart - CROSS_STEP);
  }
  return move;
}

/** Cost of getting from one onset to the next; `gap` is the distance in x between them. */
function transitionCost(from: Shape, to: Shape, gap: number): number {
  let cost: number;
  if (from.keys.length > 1 && to.keys.length > 1) {
    // Chord to chord: how far the hand travels, and whether a held key keeps its finger.
    const shift = Math.abs(anchor(to) - anchor(from));
    cost = CHORD_SHIFT_PER_SEMITONE * Math.min(shift, MOVE_DISTANCE_CAP);
    to.keys.forEach((key, i) => {
      const held = from.keys.indexOf(key);
      if (held >= 0 && from.fingers[held] !== to.fingers[i]) cost += CHORD_REFINGER / to.keys.length;
    });
  } else {
    let total = 0;
    from.keys.forEach((previousKey, i) => {
      to.keys.forEach((key, j) => {
        total += stepCost(previousKey, from.fingers[i], key, to.fingers[j]);
      });
    });
    cost = total / (from.keys.length * to.keys.length);
  }
  return gap > REST_PX ? cost * REST_FACTOR : cost;
}

/** Where the hand is: the key under the thumb, judged from the two outer fingers in use. */
function anchor({ keys, fingers }: Shape): number {
  const last = keys.length - 1;
  return (keys[0] - REST_OFFSET[fingers[0]] + keys[last] - REST_OFFSET[fingers[last]]) / 2;
}

interface State {
  shape: Shape;
  cost: number;
  previous: State | null;
}

/**
 * A finger (1 thumb .. 5 little finger) for every midi of every onset, chosen for the whole passage.
 * `midis` ascend and `x` grows with time. An onset with more than 5 different keys or a span over 15
 * semitones gets null, and the passage carries on around it.
 */
export function assignFingers(onsets: { midis: number[]; x: number }[], hand: Hand): (number[] | null)[] {
  const left = hand === 'LH';
  const result: (number[] | null)[] = onsets.map(() => null);
  /** The onsets that can be fingered, with their states. */
  const columns: { index: number; states: State[] }[] = [];
  let states: State[] = [];
  let previousX = 0;

  onsets.forEach((onset, index) => {
    const keys = [...new Set(onset.midis.map((m) => (left ? MIRROR - m : m)))].sort((a, b) => a - b);
    if (keys.length === 0) {
      result[index] = [];
      return;
    }
    if (keys.length > MAX_KEYS || keys[keys.length - 1] - keys[0] > MAX_SPAN) return;

    const gap = onset.x - previousX;
    const next = FINGER_SETS[keys.length].map((fingers): State => {
      const shape = { keys, fingers };
      let best: State | null = null;
      let bestCost = 0;
      for (const state of states) {
        const cost = state.cost + transitionCost(state.shape, shape, gap);
        if (best === null || cost < bestCost) {
          best = state;
          bestCost = cost;
        }
      }
      return { shape, cost: bestCost + holdCost(shape), previous: best };
    });
    states = next;
    previousX = onset.x;
    columns.push({ index, states });
  });

  let state: State | null = states.reduce<State | null>((a, b) => (a === null || b.cost < a.cost ? b : a), null);
  for (let i = columns.length - 1; i >= 0 && state; i--, state = state.previous) {
    const { index } = columns[i];
    const { keys, fingers } = state.shape;
    result[index] = onsets[index].midis.map((m) => fingers[keys.indexOf(left ? MIRROR - m : m)]);
  }
  return result;
}
