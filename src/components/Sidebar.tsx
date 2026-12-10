import type { Budget, Instrument, Take } from '../data';
import { ChevronDown, ChevronRight, Logo, PlusIcon } from './Icons';

type Props = {
  instruments: Instrument[];
  takes: Take[];
  expanded: Set<string>;
  selectedInstrumentId: string | null;
  selectedTakeId: string | null;
  budget: Budget | null;
  presenterActive: boolean;
  mode: 'local' | 'supabase';
  onNew: () => void;
  onToggle: (id: string) => void;
  onSelectInstrument: (id: string) => void;
  onSelectTake: (instrumentId: string, takeId: string) => void;
  onPresenter: () => void;
};

export function Sidebar(p: Props) {
  return (
    <aside className="sidebar">
      <div className="brand">
        <Logo />
        <span>Soundbench</span>
      </div>
      <button className="new-btn" onClick={p.onNew}>
        <PlusIcon /> New instrument
      </button>
      <nav className="inst-list" aria-label="Instruments">
        {p.instruments.length === 0 && <p className="side-empty">No instruments yet. Describe a sound to start.</p>}
        {p.instruments.map((inst) => {
          const open = p.expanded.has(inst.id);
          const takes = p.takes.filter((t) => t.instrument_id === inst.id);
          const selected = inst.id === p.selectedInstrumentId;
          return (
            <div key={inst.id} className={`inst ${selected ? 'selected' : ''} ${selected && !p.selectedTakeId ? 'focus' : ''}`}>
              <div className="inst-row">
                <button className="chev" aria-label={open ? 'Collapse' : 'Expand'} onClick={() => p.onToggle(inst.id)}>
                  {open ? <ChevronDown /> : <ChevronRight />}
                </button>
                <button className="inst-name" onClick={() => p.onSelectInstrument(inst.id)}>
                  {inst.name}
                </button>
              </div>
              {open && (
                <ul className="take-list">
                  {takes.length === 0 && <li className="take-empty">No takes yet</li>}
                  {takes.map((t) => (
                    <li key={t.id}>
                      <button
                        className={`take ${t.id === p.selectedTakeId ? 'selected' : ''}`}
                        onClick={() => p.onSelectTake(inst.id, t.id)}
                      >
                        {t.name}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </nav>
      <footer className="side-foot">
        {/* Limits ≥ 1M mean "unlimited" in production: hide the counter and presenter controls. */}
        {!(p.budget && p.budget.guest_limit >= 1_000_000) && (
          <>
            <span>Demo credits</span>
            <span className="credits">{p.budget ? `${p.budget.guest_remaining} / ${p.budget.guest_limit}` : '–'}</span>
            <button className="link" onClick={p.onPresenter} title="Presenter credits">
              {p.presenterActive ? `Presenter · ${p.budget?.presenter_remaining ?? '–'}` : 'Presenter'}
            </button>
          </>
        )}
        {p.mode === 'local' && <span className="mode-chip" title="Local mode: data in this browser, fixture patches">local</span>}
      </footer>
    </aside>
  );
}
