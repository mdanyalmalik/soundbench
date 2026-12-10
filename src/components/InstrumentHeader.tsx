import type { PatchVersion } from '../data';
import { RedoIcon, SparkleIcon } from './Icons';

type Props = {
  name: string;
  version: PatchVersion | null;
  busy: boolean;
  compact: boolean;
  onRedo: () => void;
  onRefine: () => void;
};

export function VersionMeta({ v }: { v: PatchVersion }) {
  const secs = v.latency_ms >= 1000 ? `${(v.latency_ms / 1000).toFixed(1)} s` : `${v.latency_ms} ms`;
  return (
    <span className="vmeta" title={`v${v.version_number} · ${v.action}${v.instruction ? `: ${v.instruction}` : ''}`}>
      {v.provider === 'fixture' ? <span className="fixture-chip">fixture</span> : <span>{v.provider === 'astra+stable-audio' ? 'Astra + Stable Audio' : v.provider}</span>}
      <span>{v.model}</span>
      <span>{secs}</span>
      {v.cost_usd != null && v.cost_usd > 0 && <span>${v.cost_usd.toFixed(4)}</span>}
    </span>
  );
}

export function InstrumentHeader({ name, version, busy, compact, onRedo, onRefine }: Props) {
  return (
    <section className={`inst-header ${compact ? 'compact' : ''}`}>
      <div className="inst-title">
        <div className="title-row">
          <h1>{name}</h1>
          {version && !compact && <span className="vbadge">v{version.version_number}</span>}
        </div>
        {!compact && version && <p className="desc">{version.patch.description}</p>}
        {!compact && version && <VersionMeta v={version} />}
      </div>
      {!compact && (
        <div className="inst-actions">
          <button className="obtn" onClick={onRedo} disabled={busy} title="Re-run the original brief for a fresh candidate">
            <RedoIcon /> Redo
          </button>
          <button className="obtn" onClick={onRefine} disabled={busy} title="Describe a change to the sound">
            <SparkleIcon /> Refine
          </button>
        </div>
      )}
    </section>
  );
}
