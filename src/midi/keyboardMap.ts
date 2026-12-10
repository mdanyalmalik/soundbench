// Computer-keyboard → note mapping for the on-screen piano (20 white keys from C).
// White keys:  A S D F G H J K L ;  then  Q W E R T Y U I O P   (C … A, 2⅔ octaves)
// Black keys:  the A-row group uses the Z row below (Z X · V B N · , .),
//              the Q-row group uses the number row above (2 3 4 · 6 7 · 9 0).

export type PianoKey = { semitone: number; black: boolean; code: string; label: string };

const WHITE: [string, string][] = [
  ['KeyA', 'A'], ['KeyS', 'S'], ['KeyD', 'D'], ['KeyF', 'F'], ['KeyG', 'G'],
  ['KeyH', 'H'], ['KeyJ', 'J'], ['KeyK', 'K'], ['KeyL', 'L'], ['Semicolon', ';'],
  ['KeyQ', 'Q'], ['KeyW', 'W'], ['KeyE', 'E'], ['KeyR', 'R'], ['KeyT', 'T'],
  ['KeyY', 'Y'], ['KeyU', 'U'], ['KeyI', 'I'], ['KeyO', 'O'], ['KeyP', 'P'],
];

const BLACK: Record<number, [string, string]> = {
  1: ['KeyZ', 'Z'], 3: ['KeyX', 'X'], 6: ['KeyV', 'V'], 8: ['KeyB', 'B'], 10: ['KeyN', 'N'],
  13: ['Comma', ','], 15: ['Period', '.'],
  18: ['Digit2', '2'], 20: ['Digit3', '3'], 22: ['Digit4', '4'],
  25: ['Digit6', '6'], 27: ['Digit7', '7'], 30: ['Digit9', '9'], 32: ['Digit0', '0'],
};

const WHITE_STEPS = [0, 2, 4, 5, 7, 9, 11];
export const isBlackSemitone = (s: number) => [1, 3, 6, 8, 10].includes(((s % 12) + 12) % 12);

export const WHITE_KEYS: PianoKey[] = WHITE.map(([code, label], i) => ({
  semitone: Math.floor(i / 7) * 12 + WHITE_STEPS[i % 7],
  black: false,
  code,
  label,
}));

export const BLACK_KEYS: PianoKey[] = Object.entries(BLACK).map(([s, [code, label]]) => ({
  semitone: Number(s),
  black: true,
  code,
  label,
}));

export const ALL_KEYS = [...WHITE_KEYS, ...BLACK_KEYS].sort((a, b) => a.semitone - b.semitone);

const BY_CODE = new Map(ALL_KEYS.map((k) => [k.code, k]));

export const MIN_OCTAVE = 0;
export const MAX_OCTAVE = 6;

/** MIDI note for the lowest C at a given octave (C3 = 48, C4 = 60). */
export const baseNote = (octave: number) => 12 * (octave + 1);

export function noteForCode(code: string, octave: number): number | null {
  const k = BY_CODE.get(code);
  return k ? baseNote(octave) + k.semitone : null;
}

const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export const noteName = (note: number) => `${NAMES[note % 12]}${Math.floor(note / 12) - 1}`;
