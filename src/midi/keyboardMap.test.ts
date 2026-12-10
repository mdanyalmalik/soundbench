import { describe, expect, it } from 'vitest';
import { ALL_KEYS, BLACK_KEYS, WHITE_KEYS, isBlackSemitone, noteForCode, noteName } from './keyboardMap';

describe('keyboard map', () => {
  it('has 20 white keys labeled like the mockup', () => {
    expect(WHITE_KEYS.map((k) => k.label).join(' ')).toBe('A S D F G H J K L ; Q W E R T Y U I O P');
    expect(WHITE_KEYS.every((k) => !isBlackSemitone(k.semitone))).toBe(true);
  });

  it('maps every black key to a black semitone between two whites', () => {
    const top = WHITE_KEYS[WHITE_KEYS.length - 1].semitone;
    for (const k of BLACK_KEYS) {
      expect(isBlackSemitone(k.semitone)).toBe(true);
      expect(k.semitone).toBeLessThan(top);
    }
    // all black semitones in range are covered
    const expected = Array.from({ length: top }, (_, s) => s).filter(isBlackSemitone);
    expect(BLACK_KEYS.map((k) => k.semitone).sort((a, b) => a - b)).toEqual(expected);
  });

  it('is chromatic with unique codes', () => {
    expect(ALL_KEYS.map((k) => k.semitone)).toEqual(Array.from({ length: 34 }, (_, i) => i));
    expect(new Set(ALL_KEYS.map((k) => k.code)).size).toBe(ALL_KEYS.length);
  });

  it('respects octave', () => {
    expect(noteForCode('KeyA', 3)).toBe(48);
    expect(noteForCode('KeyA', 4)).toBe(60);
    expect(noteForCode('KeyQ', 4)).toBe(77); // F5
    expect(noteForCode('Digit2', 4)).toBe(78); // F#5
    expect(noteForCode('KeyZ', 4)).toBe(61);
    expect(noteForCode('Space', 4)).toBeNull();
    expect(noteName(60)).toBe('C4');
  });
});
