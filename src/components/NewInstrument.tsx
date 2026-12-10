import { useState } from 'react';

const EXAMPLES = ['glassy electric piano', 'warm felt piano', 'bell-like tines with a long shimmer', 'vintage suitcase keys with tremolo'];

type Props = { busy: boolean; blocked: React.ReactNode; onGenerate: (brief: string) => void; onCancel?: () => void };

export function NewInstrument({ busy, blocked, onGenerate, onCancel }: Props) {
  const [brief, setBrief] = useState('');
  return (
    <section className="new-inst">
      <h1>New instrument</h1>
      <p className="desc">Describe a sound. Soundbench designs a playable patch for it.</p>
      <form
        className="card brief-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (brief.trim()) onGenerate(brief.trim());
        }}
      >
        <textarea value={brief} onChange={(e) => setBrief(e.target.value)} placeholder="glassy electric piano" rows={2} autoFocus disabled={busy} />
        <div className="chips">
          {EXAMPLES.map((ex) => (
            <button type="button" key={ex} className="chip" onClick={() => setBrief(ex)} disabled={busy}>
              {ex}
            </button>
          ))}
        </div>
        {blocked && <div className="blocked">{blocked}</div>}
        <div className="refine-row">
          <div className="spacer" />
          {onCancel && (
            <button type="button" className="obtn" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
          )}
          <button className="pbtn" type="submit" disabled={busy || !brief.trim() || !!blocked}>
            {busy ? 'Designing…' : 'Generate'}
          </button>
        </div>
      </form>
    </section>
  );
}
