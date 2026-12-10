import { PlayIcon, RecordIcon, StopIcon } from './Icons';

type Props = {
  state: 'idle' | 'playing' | 'recording' | 'saving';
  bpm: number;
  timeSig: string;
  canPlay: boolean;
  canRecord: boolean;
  onPlay: () => void;
  onStop: () => void;
  onRecord: () => void;
  onBpm: (bpm: number) => void;
  onTimeSig: (ts: string) => void;
};

export const TIME_SIGNATURES = ['4/4', '3/4', '6/8'];

export function Transport(p: Props) {
  return (
    <header className="transport">
      <button className={`tbtn ${p.state === 'playing' ? 'on' : ''}`} aria-label="Play" onClick={p.onPlay} disabled={!p.canPlay || p.state === 'recording' || p.state === 'saving'}>
        <PlayIcon />
      </button>
      <button className="tbtn" aria-label="Stop" onClick={p.onStop}>
        <StopIcon />
      </button>
      <button className={`tbtn rec ${p.state === 'recording' ? 'on' : ''}`} aria-label="Record" onClick={p.onRecord} disabled={!p.canRecord || p.state === 'saving'}>
        <RecordIcon />
      </button>
      <span className="tsep" />
      <label className="tfield">
        <input
          type="number"
          min={40}
          max={240}
          value={p.bpm}
          onChange={(e) => p.onBpm(Math.max(40, Math.min(240, Number(e.target.value) || 92)))}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          aria-label="Tempo"
        />
        <span>BPM</span>
      </label>
      <label className="tfield">
        <select
          value={p.timeSig}
          onChange={(e) => {
            p.onTimeSig(e.target.value);
            e.currentTarget.blur();
          }} aria-label="Time signature">
          {TIME_SIGNATURES.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
      </label>
      {p.state === 'recording' && <span className="rec-badge">● Recording</span>}
      {p.state === 'saving' && <span className="rec-badge muted">Saving take…</span>}
    </header>
  );
}
