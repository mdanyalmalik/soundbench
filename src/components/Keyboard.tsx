import { useRef } from 'react';
import { BLACK_KEYS, MAX_OCTAVE, MIN_OCTAVE, WHITE_KEYS, baseNote } from '../midi/keyboardMap';
import type { MidiStatus } from '../midi/useMidi';

type Props = {
  octave: number;
  onOctave: (o: number) => void;
  active: Set<number>;
  midi: MidiStatus;
  onNoteOn: (note: number, velocity: number) => void;
  onNoteOff: (note: number) => void;
};

const midiLabel = (m: MidiStatus) =>
  m.kind === 'connected'
    ? `MIDI connected${m.names.length ? ` · ${m.names[0]}` : ''}`
    : m.kind === 'none'
      ? 'No MIDI device'
      : m.kind === 'pending'
        ? 'MIDI…'
        : m.kind === 'denied'
          ? 'MIDI blocked'
          : 'MIDI unsupported in this browser';

export function Keyboard({ octave, onOctave, active, midi, onNoteOn, onNoteOff }: Props) {
  const base = baseNote(octave);
  const pointerNote = useRef(new Map<number, number>());
  const whiteW = 100 / WHITE_KEYS.length;

  const press = (pid: number, note: number, e: React.PointerEvent) => {
    const prev = pointerNote.current.get(pid);
    if (prev === note) return;
    if (prev != null) onNoteOff(prev);
    // Velocity from where the key is struck: nearer the front edge = louder.
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const v = Math.min(1, Math.max(0.25, 0.35 + 0.65 * ((e.clientY - r.top) / r.height)));
    pointerNote.current.set(pid, note);
    onNoteOn(note, v);
  };
  const release = (pid: number) => {
    const prev = pointerNote.current.get(pid);
    if (prev != null) onNoteOff(prev);
    pointerNote.current.delete(pid);
  };

  const keyProps = (note: number) => ({
    onPointerDown: (e: React.PointerEvent) => {
      e.preventDefault();
      (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
      press(e.pointerId, note, e);
    },
    onPointerEnter: (e: React.PointerEvent) => {
      if (e.buttons & 1 && pointerNote.current.has(e.pointerId)) press(e.pointerId, note, e);
    },
    onPointerUp: (e: React.PointerEvent) => release(e.pointerId),
    onPointerCancel: (e: React.PointerEvent) => release(e.pointerId),
  });

  return (
    <section className="keyboard" onPointerLeave={() => [...pointerNote.current.keys()].forEach(release)}>
      <div className="kb-head">
        <strong>Keyboard</strong>
        <span className="kb-sep" />
        <label className="octave">
          Octave
          <select
            value={octave}
            onChange={(e) => {
              onOctave(Number(e.target.value));
              e.currentTarget.blur(); // hand computer keys back to the piano
            }}
          >
            {Array.from({ length: MAX_OCTAVE - MIN_OCTAVE + 1 }, (_, i) => MIN_OCTAVE + i).map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </label>
        <span className="kb-sep" />
        <span className={`midi-status ${midi.kind}`}>
          <i />
          {midiLabel(midi)}
        </span>
      </div>
      <div className="keys" onContextMenu={(e) => e.preventDefault()}>
        {WHITE_KEYS.map((k) => (
          <div key={k.code} className={`wkey ${active.has(base + k.semitone) ? 'on' : ''}`} {...keyProps(base + k.semitone)}>
            <span>{k.label}</span>
          </div>
        ))}
        {BLACK_KEYS.map((k) => {
          const whiteIndex = WHITE_KEYS.findIndex((w) => w.semitone === k.semitone - 1);
          return (
            <div
              key={k.code}
              className={`bkey ${active.has(base + k.semitone) ? 'on' : ''}`}
              style={{ left: `calc(${(whiteIndex + 1) * whiteW}% - ${whiteW * 0.29}%)`, width: `${whiteW * 0.58}%` }}
              {...keyProps(base + k.semitone)}
            >
              <span>{k.label}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}
