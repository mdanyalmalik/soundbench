import type { PatchVersion } from '../data';
import { VersionMeta } from './InstrumentHeader';

type Props = {
  instruction: string;
  onInstruction: (s: string) => void;
  original: PatchVersion | null;
  candidate: PatchVersion | null;
  side: 'original' | 'candidate';
  onSide: (s: 'original' | 'candidate') => void;
  busy: boolean;
  blocked: React.ReactNode;
  onSubmit: () => void;
  onDiscard: () => void;
  onKeep: () => void;
  onClose: () => void;
};

export function RefinePanel(p: Props) {
  const isRedo = p.candidate?.action === 'redo';
  return (
    <section className="refine card">
      <div className="refine-head">
        <h2>{isRedo ? 'Redo candidate' : 'Refine sound'}</h2>
        {!p.candidate && (
          <button className="link dark" onClick={p.onClose}>
            Close
          </button>
        )}
      </div>
      {isRedo ? (
        <p className="refine-note">A fresh take on the original brief. Audition it against the current version.</p>
      ) : (
        <form
          className="refine-form"
          onSubmit={(e) => {
            e.preventDefault();
            p.onSubmit();
          }}
        >
          <textarea
            value={p.instruction}
            onChange={(e) => p.onInstruction(e.target.value)}
            placeholder="Soften the attack and shorten the tail."
            rows={2}
            disabled={!!p.candidate || p.busy}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) p.onSubmit();
            }}
          />
          {!p.candidate && (
            <button className="pbtn" type="submit" disabled={p.busy || !p.instruction.trim() || !!p.blocked}>
              {p.busy ? 'Refining…' : 'Make candidate'}
            </button>
          )}
        </form>
      )}
      {p.blocked && !p.candidate && <div className="blocked">{p.blocked}</div>}
      <div className="refine-row">
        <div className="seg" role="group" aria-label="Audition">
          <button className={p.side === 'original' ? 'on' : ''} onClick={() => p.onSide('original')} disabled={!p.candidate}>
            Original · v{p.original?.version_number ?? '–'}
          </button>
          <button
            className={p.side === 'candidate' ? 'on' : ''}
            onClick={() => p.onSide('candidate')}
            disabled={!p.candidate}
          >
            Candidate · {p.candidate ? `v${p.candidate.version_number}` : p.busy ? '…' : '–'}
          </button>
        </div>
        {p.candidate && <VersionMeta v={p.side === 'candidate' ? p.candidate : p.original ?? p.candidate} />}
        <div className="spacer" />
        <button className="obtn" onClick={p.onDiscard} disabled={!p.candidate}>
          Discard
        </button>
        <button className="dbtn" onClick={p.onKeep} disabled={!p.candidate}>
          Keep version
        </button>
      </div>
    </section>
  );
}
