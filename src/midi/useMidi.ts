import { useEffect, useRef, useState } from 'react';

export type MidiStatus =
  | { kind: 'unsupported' }
  | { kind: 'pending' }
  | { kind: 'denied' }
  | { kind: 'none' }
  | { kind: 'connected'; names: string[] };

type Handlers = {
  noteOn: (note: number, velocity: number) => void;
  noteOff: (note: number) => void;
  sustain: (down: boolean) => void;
};

/** Web MIDI input: all connected inputs, note on/off with velocity, sustain pedal (CC64). */
export function useMidi(handlers: Handlers): MidiStatus {
  const [status, setStatus] = useState<MidiStatus>(() =>
    typeof navigator !== 'undefined' && 'requestMIDIAccess' in navigator ? { kind: 'pending' } : { kind: 'unsupported' },
  );
  const ref = useRef(handlers);
  ref.current = handlers;

  useEffect(() => {
    if (!('requestMIDIAccess' in navigator)) return;
    let access: MIDIAccess | null = null;
    const onMessage = (e: MIDIMessageEvent) => {
      const d = e.data;
      if (!d || d.length < 2) return;
      const cmd = d[0] & 0xf0;
      if (cmd === 0x90 && d[2] > 0) ref.current.noteOn(d[1], d[2] / 127);
      else if (cmd === 0x80 || (cmd === 0x90 && d[2] === 0)) ref.current.noteOff(d[1]);
      else if (cmd === 0xb0 && d[1] === 64) ref.current.sustain(d[2] >= 64);
    };
    const refresh = () => {
      if (!access) return;
      const inputs = [...access.inputs.values()];
      for (const i of inputs) i.onmidimessage = onMessage;
      const live = inputs.filter((i) => i.state === 'connected');
      setStatus(live.length ? { kind: 'connected', names: live.map((i) => i.name ?? 'MIDI device') } : { kind: 'none' });
    };
    navigator
      .requestMIDIAccess()
      .then((a) => {
        access = a;
        a.onstatechange = refresh;
        refresh();
      })
      .catch(() => setStatus({ kind: 'denied' }));
    return () => {
      if (!access) return;
      access.onstatechange = null;
      for (const i of access.inputs.values()) i.onmidimessage = null;
    };
  }, []);

  return status;
}
