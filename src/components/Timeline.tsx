import { useEffect, useMemo, useRef, useState } from 'react';
import { computePeaks } from '../audio/audioHost';

type Props = {
  title: string;
  audio: { channels: Float32Array[]; sampleRate: number } | null;
  bpm: number;
  timeSig: string;
  playheadS: number | null;
  minDurationS: number;
  emptyText?: string;
  compact?: boolean;
};

export function secondsPerBar(bpm: number, timeSig: string) {
  const [num, den] = timeSig.split('/').map(Number);
  return num * (60 / bpm) * (4 / den);
}

export function Timeline({ title, audio, bpm, timeSig, playheadS, minDurationS, emptyText, compact }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(800);
  const [num] = timeSig.split('/').map(Number);
  const spb = secondsPerBar(bpm, timeSig);
  const audioDur = audio ? audio.channels[0].length / audio.sampleRate : 0;
  const bars = Math.max(4, Math.ceil(Math.max(audioDur, minDurationS, playheadS ?? 0) / spb - 1e-6));
  const totalS = bars * spb;

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const cols = Math.max(1, Math.round((audioDur / totalS) * width));
  const peaks = useMemo(() => (audio ? computePeaks(audio.channels, cols) : null), [audio, cols]);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const h = c.clientHeight;
    c.width = Math.round(width * dpr);
    c.height = Math.round(h * dpr);
    const g = c.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, h);
    const mid = h / 2;
    g.fillStyle = '#2f6150';
    g.fillRect(0, mid - 0.5, width, 1);
    if (!peaks) return;
    let max = 0.0001;
    for (let i = 0; i < peaks.length; i++) max = Math.max(max, Math.abs(peaks[i]));
    const scale = (mid - 6) / Math.max(max, 0.25);
    g.beginPath();
    for (let x = 0; x < cols; x++) g.lineTo(x, mid - peaks[x * 2 + 1] * scale);
    for (let x = cols - 1; x >= 0; x--) g.lineTo(x, mid - peaks[x * 2] * scale);
    g.closePath();
    g.fill();
  }, [peaks, width, cols]);

  const x = (s: number) => (s / totalS) * 100;
  const ticks = [];
  for (let b = 0; b < bars; b++)
    for (let beat = 0; beat < num; beat++) ticks.push({ s: (b + beat / num) * spb, bar: beat === 0 ? b + 1 : null });

  return (
    <section className={`timeline ${compact ? 'compact' : ''}`}>
      <h2>{title}</h2>
      <div className="tl-body" ref={wrap}>
        <div className="ruler">
          {ticks.map((t, i) => (
            <span key={i} className={`tick ${t.bar ? 'bar' : ''}`} style={{ left: `${x(t.s)}%` }}>
              {t.bar && <em>{t.bar}</em>}
            </span>
          ))}
          <span className="tick end" style={{ left: '100%' }} />
        </div>
        <div className="lane">
          <canvas ref={canvas} />
          {!audio && emptyText && <div className="lane-empty">{emptyText}</div>}
        </div>
        {playheadS != null && (
          <div className="playhead" style={{ left: `${x(Math.min(playheadS, totalS))}%` }}>
            <i />
          </div>
        )}
      </div>
    </section>
  );
}
