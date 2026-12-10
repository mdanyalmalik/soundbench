// Reference MIDI phrase: the same 5-second phrase as the audio test kit
// (two repeated C4 strikes at different velocities, G4–A4, then a held C major triad that rings out).

export interface MidiEvent {
  /** seconds from phrase/take start */
  t: number;
  type: 'on' | 'off';
  note: number;
  /** 0–1 */
  velocity: number;
}

/** [onset s, MIDI note, held s, velocity] */
const NOTES: [number, number, number, number][] = [
  [0.1, 60, 0.22, 0.35],
  [0.72, 60, 0.22, 0.9],
  [1.45, 67, 0.14, 0.72],
  [1.73, 69, 0.13, 0.76],
  [2.18, 60, 0.65, 0.56],
  [2.18, 64, 0.65, 0.51],
  [2.18, 67, 0.65, 0.57],
];

export const REFERENCE_PHRASE_DURATION_S = 5;

export const REFERENCE_PHRASE: MidiEvent[] = NOTES.flatMap(([t, note, held, velocity]) => [
  { t, type: 'on' as const, note, velocity },
  { t: t + held, type: 'off' as const, note, velocity: 0 },
]).sort((a, b) => a.t - b.t || (a.type === 'off' ? -1 : 1));
