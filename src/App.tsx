import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AudioHost, type RecordedAudio } from './audio/audioHost';
import {
  DEFAULT_PATCH,
  REFERENCE_PHRASE,
  REFERENCE_PHRASE_DURATION_S,
  decodeWav,
  encodeWav,
  isSamplerPatch,
  loadSampleSource,
  renderPatch,
  type AnyPatch,
  type MidiEvent,
  type SamplerSource,
} from './audio/engineAdapter';
import { InstrumentHeader } from './components/InstrumentHeader';
import { CheckIcon } from './components/Icons';
import { Keyboard } from './components/Keyboard';
import { NewInstrument } from './components/NewInstrument';
import { RefinePanel } from './components/RefinePanel';
import { Sidebar } from './components/Sidebar';
import { Timeline } from './components/Timeline';
import { Transport } from './components/Transport';
import {
  PatchApiError,
  createDataProvider,
  type Budget,
  type DataProvider,
  type PatchRequest,
  type PatchResponse,
  type PatchVersion,
  type Snapshot,
} from './data';
import { noteForCode } from './midi/keyboardMap';
import { useMidi } from './midi/useMidi';

type TransportState = 'idle' | 'playing' | 'recording' | 'saving';
type SaveStatus = 'saved' | 'saving' | 'error' | null;

const MAX_TAKE_S = 120;
const RECORD_TAIL_S = 1.2;
const PRESENTER_KEY = 'soundbench.presenterCode';

function isTypingTarget(t: EventTarget | null) {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'take';

export default function App() {
  const [provider, setProvider] = useState<DataProvider | Error | null>(null);
  useEffect(() => {
    createDataProvider().then(setProvider, (e: Error) => setProvider(e));
  }, []);
  if (provider instanceof Error) return <div className="fatal">{provider.message}</div>;
  if (!provider) return null;
  return <Studio provider={provider} />;
}

function Studio({ provider }: { provider: DataProvider }) {
  // ---------- data ----------
  const [snap, setSnap] = useState<Snapshot>({ instruments: [], versions: [], takes: [] });
  const [budget, setBudget] = useState<Budget | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  // ---------- selection / UI ----------
  const [selInst, setSelInst] = useState<string | null>(null);
  const [selTake, setSelTake] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [showNew, setShowNew] = useState(false);
  const [refineOpen, setRefineOpen] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [side, setSide] = useState<'original' | 'candidate'>('candidate');
  const [busy, setBusy] = useState<null | 'generate' | 'redo' | 'refine' | 'status'>(null);
  const [notice, setNotice] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);
  const [presenterCode, setPresenterCode] = useState(() => localStorage.getItem(PRESENTER_KEY) ?? '');

  // ---------- transport ----------
  const [bpm, setBpm] = useState(92);
  const [timeSig, setTimeSig] = useState('4/4');
  const [tstate, setTstate] = useState<TransportState>('idle');
  const [playheadS, setPlayheadS] = useState<number | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>(null);
  const [octave, setOctave] = useState(3);
  const [active, setActive] = useState<Set<number>>(new Set());

  // ---------- audio ----------
  const hostRef = useRef<AudioHost | null>(null);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [takeAudio, setTakeAudio] = useState<Map<string, RecordedAudio | 'missing'>>(new Map());
  const clockRef = useRef<{ t0: number; raf: number } | null>(null);
  const recRef = useRef<{ start: number; events: MidiEvent[]; versionId: string; instrumentId: string; timer: number } | null>(null);
  const intentKeys = useRef(new Map<string, string>());
  // Decoded Stable Audio sources per sample_path (same object reused so the worklet gets it once).
  const [sources, setSources] = useState<Map<string, SamplerSource | 'error'>>(new Map());
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;
  const sampleLoads = useRef(new Set<string>());
  const srcOf = (p: AnyPatch | undefined | null): SamplerSource | undefined => {
    if (!p || !isSamplerPatch(p)) return undefined;
    const s = sourcesRef.current.get(p.source.sample_path);
    return s && s !== 'error' ? s : undefined;
  };
  const needsSample = (p: AnyPatch | undefined | null) => !!p && isSamplerPatch(p) && !srcOf(p);

  // ---------- derived ----------
  const instrument = snap.instruments.find((i) => i.id === selInst) ?? null;
  const versions = useMemo(
    () => snap.versions.filter((v) => v.instrument_id === selInst).sort((a, b) => a.version_number - b.version_number),
    [snap.versions, selInst],
  );
  const current = versions.find((v) => v.id === instrument?.current_version_id) ?? null;
  const candidate = [...versions].reverse().find((v) => v.status === 'candidate') ?? null;
  const original = candidate ? (versions.find((v) => v.id === candidate.parent_version_id) ?? current) : current;
  const take = snap.takes.find((t) => t.id === selTake) ?? null;
  const takeVersion = take ? (snap.versions.find((v) => v.id === take.version_id) ?? null) : null;
  const auditioning = !!candidate;
  const auditionVersion: PatchVersion | null = candidate ? (side === 'candidate' ? candidate : original) : null;
  const livePatch: AnyPatch = auditionVersion?.patch ?? current?.patch ?? DEFAULT_PATCH;
  const livePatchRef = useRef(livePatch);
  livePatchRef.current = livePatch;
  const panelOpen = !!instrument && (refineOpen || auditioning);

  // ---------- boot ----------
  const refresh = useCallback(async () => {
    const [s, b] = await Promise.all([provider.loadAll(), provider.getBudget().catch(() => null)]);
    setSnap(s);
    if (b) setBudget(b);
    return s;
  }, [provider]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await provider.init();
        const s = await refresh();
        if (cancelled) return;
        const first = s.instruments[s.instruments.length - 1];
        if (first) {
          setSelInst(first.id);
          setExpanded(new Set([first.id]));
          const takes = s.takes.filter((t) => t.instrument_id === first.id);
          if (takes.length) setSelTake(takes[takes.length - 1].id);
        } else setShowNew(true);
        if (s.instruments.length) setSaveStatus('saved');
        setReady(true);
      } catch (e) {
        setLoadError(e instanceof Error ? e.message : String(e));
      }
    })();
    AudioHost.create()
      .then((h) => {
        if (cancelled) {
          void h.ctx.close();
          return;
        }
        hostRef.current = h;
        h.setPatch(livePatchRef.current, srcOf(livePatchRef.current));
      })
      .catch((e) => setAudioError(`Audio engine failed to start: ${e instanceof Error ? e.message : e}`));
    return () => {
      cancelled = true;
    };
  }, [provider, refresh]);

  // Keep the live engine on the patch being played/auditioned.
  useEffect(() => {
    hostRef.current?.setPatch(livePatch, srcOf(livePatch));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [livePatch, sources]);

  // Download + decode the Stable Audio samples of the patches in view (cached per sample_path).
  useEffect(() => {
    for (const p of [livePatch, takeVersion?.patch, original?.patch, candidate?.patch]) {
      if (!p || !isSamplerPatch(p)) continue;
      const path = p.source.sample_path;
      if (sources.has(path) || sampleLoads.current.has(path)) continue;
      sampleLoads.current.add(path);
      provider
        .loadSample(path)
        .then((buf) => loadSampleSource(p, buf))
        .then(
          (src) => setSources((m) => new Map(m).set(path, src)),
          (e) => {
            setSources((m) => new Map(m).set(path, 'error'));
            setNotice({ kind: 'error', text: `Couldn't load the instrument's sample: ${e instanceof Error ? e.message : e}` });
          },
        )
        .finally(() => sampleLoads.current.delete(path));
    }
  }, [livePatch, takeVersion?.patch, original?.patch, candidate?.patch, sources, provider]);
  const sampleLoading = needsSample(livePatch) && sources.get((livePatch as { source?: { sample_path: string } }).source?.sample_path ?? '') !== 'error';

  // Load + decode selected take's recorded audio (cached).
  useEffect(() => {
    if (!take || takeAudio.has(take.id)) return;
    let cancelled = false;
    provider.loadTakeAudio(take).then(async (blob) => {
      if (cancelled) return;
      let audio: RecordedAudio | 'missing' = 'missing';
      if (blob) {
        try {
          audio = decodeWav(await blob.arrayBuffer());
        } catch {
          /* fall through: missing */
        }
      }
      setTakeAudio((m) => new Map(m).set(take.id, audio));
    });
    return () => {
      cancelled = true;
    };
  }, [take, takeAudio, provider]);

  // ---------- notes ----------
  const sustainRef = useRef({ down: false, held: new Set<number>(), sustained: new Set<number>() });

  const noteOn = useCallback((note: number, velocity: number) => {
    const host = hostRef.current;
    if (!host) return;
    host.resume();
    host.engine.noteOn(note, velocity);
    sustainRef.current.held.add(note);
    sustainRef.current.sustained.delete(note);
    const rec = recRef.current;
    if (rec) rec.events.push({ t: Math.max(0, host.now() - rec.start), type: 'on', note, velocity });
    setActive((s) => new Set(s).add(note));
  }, []);

  const releaseNote = useCallback((note: number) => {
    const host = hostRef.current;
    if (!host) return;
    host.engine.noteOff(note);
    const rec = recRef.current;
    if (rec) rec.events.push({ t: Math.max(0, host.now() - rec.start), type: 'off', note, velocity: 0 });
  }, []);

  const noteOff = useCallback(
    (note: number) => {
      const s = sustainRef.current;
      s.held.delete(note);
      setActive((a) => {
        const n = new Set(a);
        n.delete(note);
        return n;
      });
      if (s.down) s.sustained.add(note);
      else releaseNote(note);
    },
    [releaseNote],
  );

  const sustain = useCallback(
    (down: boolean) => {
      const s = sustainRef.current;
      s.down = down;
      if (!down) {
        for (const n of s.sustained) if (!s.held.has(n)) releaseNote(n);
        s.sustained.clear();
      }
    },
    [releaseNote],
  );

  const midi = useMidi({ noteOn, noteOff, sustain });

  // Computer keyboard. Notes are remembered per physical key so an octave change can't strand them.
  const octaveRef = useRef(octave);
  octaveRef.current = octave;
  useEffect(() => {
    const held = new Map<string, number>();
    const down = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
      const note = noteForCode(e.code, octaveRef.current);
      if (note == null || held.has(e.code)) return;
      e.preventDefault();
      held.set(e.code, note);
      noteOn(note, 0.75);
    };
    const up = (e: KeyboardEvent) => {
      const note = held.get(e.code);
      if (note == null) return;
      held.delete(e.code);
      noteOff(note);
    };
    const blur = () => {
      for (const n of held.values()) noteOff(n);
      held.clear();
      hostRef.current?.engine.allNotesOff();
      setActive(new Set());
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, [noteOn, noteOff]);

  // ---------- transport ----------
  const stopClock = () => {
    if (clockRef.current) cancelAnimationFrame(clockRef.current.raf);
    clockRef.current = null;
  };
  const startClock = (t0: number) => {
    stopClock();
    const tick = () => {
      const h = hostRef.current;
      if (!h || !clockRef.current) return;
      setPlayheadS(Math.max(0, h.now() - t0));
      clockRef.current.raf = requestAnimationFrame(tick);
    };
    clockRef.current = { t0, raf: requestAnimationFrame(tick) };
  };

  /** What Play plays: in audition mode the shared phrase; otherwise the selected take. */
  const phrase: { events: MidiEvent[]; durationS: number; label: string } = take
    ? { events: take.midi_events, durationS: take.duration_s, label: take.name }
    : { events: REFERENCE_PHRASE, durationS: REFERENCE_PHRASE_DURATION_S, label: 'Reference phrase' };

  const play = () => {
    const host = hostRef.current;
    if (!host || tstate === 'recording' || tstate === 'saving') return;
    const patch = auditioning ? livePatch : take ? (takeVersion?.patch ?? livePatch) : livePatch;
    if (needsSample(patch)) {
      setNotice({ kind: 'info', text: 'Still loading the instrument sample…' });
      return;
    }
    const t0 = host.play(
      phrase.events,
      patch,
      () => {
        stopClock();
        setTstate('idle');
        setPlayheadS(null);
        host.setPatch(livePatchRef.current, srcOf(livePatchRef.current));
      },
      phrase.durationS,
      srcOf(patch),
    );
    setTstate('playing');
    startClock(t0);
  };

  const finishRecording = async () => {
    const host = hostRef.current;
    const rec = recRef.current;
    if (!host || !rec) return;
    window.clearTimeout(rec.timer);
    const end = host.now() - rec.start;
    // Close notes still held so the take's MIDI is balanced.
    const open = new Set<number>();
    for (const e of rec.events) e.type === 'on' ? open.add(e.note) : open.delete(e.note);
    for (const n of open) rec.events.push({ t: end, type: 'off', note: n, velocity: 0 });
    host.engine.allNotesOff();
    recRef.current = null;
    stopClock();
    setTstate('saving');
    const audio = await host.stopRecording(RECORD_TAIL_S);
    setPlayheadS(null);
    if (!rec.events.some((e) => e.type === 'on')) {
      setTstate('idle');
      setNotice({ kind: 'info', text: 'Nothing was played, so no take was saved.' });
      return;
    }
    setSaveStatus('saving');
    try {
      const wav = new Blob([encodeWav(audio.channels, audio.sampleRate)], { type: 'audio/wav' });
      const saved = await provider.saveTake({
        instrument_id: rec.instrumentId,
        version_id: rec.versionId,
        midi_events: rec.events,
        duration_s: audio.channels[0].length / audio.sampleRate,
        bpm,
        time_signature: timeSig,
        wav,
      });
      setTakeAudio((m) => new Map(m).set(saved.id, audio));
      setSnap((s) => ({ ...s, takes: [...s.takes, saved] }));
      setSelTake(saved.id);
      setExpanded((e) => new Set(e).add(rec.instrumentId));
      setSaveStatus('saved');
    } catch (e) {
      setSaveStatus('error');
      setNotice({ kind: 'error', text: `Couldn't save the take: ${e instanceof Error ? e.message : e}` });
    } finally {
      setTstate('idle');
    }
  };

  const stop = () => {
    if (tstate === 'recording') return void finishRecording();
    hostRef.current?.stop();
    hostRef.current?.setPatch(livePatchRef.current, srcOf(livePatchRef.current));
    stopClock();
    setTstate('idle');
    setPlayheadS(null);
  };

  const record = () => {
    if (tstate === 'recording') return void finishRecording();
    const host = hostRef.current;
    const version = auditionVersion ?? current;
    if (!host || !instrument || !version) return;
    if (needsSample(version.patch)) {
      setNotice({ kind: 'info', text: 'Still loading the instrument sample…' });
      return;
    }
    host.stop();
    host.setPatch(version.patch, srcOf(version.patch));
    const start = host.startRecording();
    recRef.current = {
      start,
      events: [],
      versionId: version.id,
      instrumentId: instrument.id,
      timer: window.setTimeout(() => void finishRecording(), MAX_TAKE_S * 1000),
    };
    setTstate('recording');
    setNotice(null);
    startClock(start);
  };

  // ---------- generation ----------
  const usePresenter = !!presenterCode && !!budget && (budget.guest_remaining === 0 || budget.global_remaining === 0);
  const exhausted = !!budget && !usePresenter && (budget.guest_remaining === 0 || budget.global_remaining === 0);
  const presenterOut = usePresenter && budget?.presenter_remaining === 0;

  const blocked =
    exhausted || presenterOut ? (
      <>
        <strong>{budget!.global_remaining === 0 ? 'The demo’s shared generation budget is used up.' : 'You’ve used all your demo credits.'}</strong>{' '}
        You can still play, record, replay and export everything you’ve made.{' '}
        {!presenterCode && (
          <button className="link dark" onClick={() => askPresenter()}>
            Have a presenter code?
          </button>
        )}
      </>
    ) : null;

  const askPresenter = () => {
    const code = window.prompt('Presenter code (leave empty to clear):', presenterCode);
    if (code == null) return;
    const v = code.trim();
    setPresenterCode(v);
    if (v) localStorage.setItem(PRESENTER_KEY, v);
    else localStorage.removeItem(PRESENTER_KEY);
  };

  /** One idempotency key per user intent; reused on retry until the intent succeeds. */
  const runPatch = async (intent: string, req: Omit<PatchRequest, 'idempotency_key'>): Promise<PatchResponse | null> => {
    let key = intentKeys.current.get(intent);
    if (!key) intentKeys.current.set(intent, (key = crypto.randomUUID()));
    setNotice(null);
    try {
      const res = await provider.requestPatch({
        ...req,
        idempotency_key: key,
        ...(usePresenter ? { use_presenter_credit: true, presenter_code: presenterCode } : {}),
      });
      intentKeys.current.delete(intent);
      setBudget(res.budget);
      return res;
    } catch (e) {
      const err = e instanceof PatchApiError ? e : new PatchApiError('network', String(e));
      if (err.code !== 'network' && err.code !== 'in_flight') intentKeys.current.delete(intent);
      if (err.code === 'budget_exhausted') provider.getBudget().then(setBudget).catch(() => {});
      else
        setNotice({
          kind: 'error',
          text:
            err.code === 'in_flight'
              ? 'That request is still running — try again in a moment.'
              : err.code === 'provider_error'
                ? `The sound model failed (${err.message}). No credit was used — try again.`
                : err.code === 'network'
                  ? `Network problem: ${err.message}. Retrying reuses the same request, so you won't be charged twice.`
                  : err.message,
        });
      return null;
    }
  };

  const mergeVersion = (res: PatchResponse) =>
    setSnap((s) => {
      const exists = s.instruments.some((i) => i.id === res.instrument.id);
      const instruments = exists
        ? s.instruments
        : [...s.instruments, { ...res.instrument, current_version_id: res.version.status === 'kept' ? res.version.id : null }];
      return {
        ...s,
        instruments,
        versions: s.versions.some((v) => v.id === res.version.id) ? s.versions : [...s.versions, res.version],
      };
    });

  const generate = async (brief: string) => {
    setBusy('generate');
    const res = await runPatch(`generate:${brief}`, { action: 'generate', brief });
    setBusy(null);
    if (!res) return;
    mergeVersion(res);
    setSelInst(res.instrument.id);
    setSelTake(null);
    setExpanded((e) => new Set(e).add(res.instrument.id));
    setShowNew(false);
    setSaveStatus('saved');
  };

  const redo = async () => {
    if (!instrument || candidate) return;
    setRefineOpen(true);
    setBusy('redo');
    const res = await runPatch(`redo:${instrument.id}:${current?.id}`, { action: 'redo', instrument_id: instrument.id });
    setBusy(null);
    if (res) {
      mergeVersion(res);
      setSide('candidate');
    }
  };

  const refine = async () => {
    if (!instrument || !current || !instruction.trim()) return;
    setBusy('refine');
    const text = instruction.trim();
    const res = await runPatch(`refine:${current.id}:${text}`, {
      action: 'refine',
      instrument_id: instrument.id,
      base_version_id: current.id,
      instruction: text,
    });
    setBusy(null);
    if (res) {
      mergeVersion(res);
      setSide('candidate');
    }
  };

  const decide = async (status: 'kept' | 'discarded') => {
    if (!candidate) return;
    setBusy('status');
    try {
      const v = await provider.setVersionStatus(candidate.id, status);
      setSnap((s) => ({
        ...s,
        versions: s.versions.map((x) => (x.id === v.id ? { ...x, status: v.status } : x)),
        instruments: s.instruments.map((i) => (i.id === v.instrument_id && status === 'kept' ? { ...i, current_version_id: v.id } : i)),
      }));
      setRefineOpen(false);
      setInstruction('');
      setSaveStatus('saved');
    } catch (e) {
      setNotice({ kind: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  // ---------- export ----------
  const exportWav = () => {
    if (!take) return;
    const audio = takeAudio.get(take.id);
    const name = `${slug(instrument?.name ?? 'soundbench')}-${slug(take.name)}.wav`;
    if (audio && audio !== 'missing') {
      downloadBlob(new Blob([encodeWav(audio.channels, audio.sampleRate)], { type: 'audio/wav' }), name);
      return;
    }
    // No stored audio: clean offline bounce of the MIDI through the take's version.
    const patch = takeVersion?.patch ?? livePatch;
    if (needsSample(patch)) {
      setNotice({ kind: 'info', text: 'Still loading the instrument sample…' });
      return;
    }
    const sr = 48000;
    const ch = renderPatch(patch, take.midi_events, { sampleRate: sr, durationS: take.duration_s }, srcOf(patch));
    downloadBlob(new Blob([encodeWav(ch, sr)], { type: 'audio/wav' }), name);
  };

  // ---------- timeline source ----------
  const timelineAudio = useMemo(() => {
    if (tstate === 'recording') return null;
    if (auditioning && auditionVersion) {
      // Same phrase rendered through original or candidate, so the edit is visible.
      const sr = 16000;
      if (needsSample(auditionVersion.patch)) return null;
      return { channels: renderPatch(auditionVersion.patch, phrase.events, { sampleRate: sr, durationS: phrase.durationS }, srcOf(auditionVersion.patch)), sampleRate: sr };
    }
    if (!take) return null;
    const a = takeAudio.get(take.id);
    if (a && a !== 'missing') return a;
    if (a === 'missing' && takeVersion) {
      const sr = 16000;
      if (needsSample(takeVersion.patch)) return null;
      return { channels: renderPatch(takeVersion.patch, take.midi_events, { sampleRate: sr, durationS: take.duration_s }, srcOf(takeVersion.patch)), sampleRate: sr };
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tstate, auditioning, auditionVersion?.id, take?.id, takeAudio, takeVersion?.id, sources]);

  // ---------- render ----------
  if (loadError)
    return (
      <div className="fatal">
        <h1>Couldn’t connect</h1>
        <p>{loadError}</p>
        <p className="muted">Set VITE_DATA_MODE=local to run without a backend.</p>
      </div>
    );

  const tlTitle = tstate === 'recording' ? 'Recording…' : auditioning ? phrase.label : take ? take.name : 'No take selected';

  return (
    <div className="app">
      <Sidebar
        instruments={snap.instruments}
        takes={snap.takes}
        expanded={expanded}
        selectedInstrumentId={showNew ? null : selInst}
        selectedTakeId={showNew ? null : selTake}
        budget={budget}
        presenterActive={!!presenterCode}
        mode={provider.mode}
        onNew={() => {
          stop();
          setShowNew(true);
        }}
        onToggle={(id) =>
          setExpanded((e) => {
            const n = new Set(e);
            if (n.has(id)) n.delete(id);
            else n.add(id);
            return n;
          })
        }
        onSelectInstrument={(id) => {
          if (tstate === 'recording') return;
          stop();
          setShowNew(false);
          setSelInst(id);
          setSelTake(null);
          setRefineOpen(false);
          setExpanded((e) => new Set(e).add(id));
        }}
        onSelectTake={(instId, takeId) => {
          if (tstate === 'recording') return;
          stop();
          setShowNew(false);
          setSelInst(instId);
          setSelTake(takeId);
        }}
        onPresenter={askPresenter}
      />
      <main className="main">
        <Transport
          state={tstate}
          bpm={bpm}
          timeSig={timeSig}
          canPlay={!!hostRef.current || !audioError}
          canRecord={!!instrument && !!current && !showNew}
          onPlay={play}
          onStop={stop}
          onRecord={record}
          onBpm={setBpm}
          onTimeSig={setTimeSig}
        />
        <div className="content">
          {audioError && <div className="notice error">{audioError}</div>}
          {sampleLoading && <div className="notice info">Loading the instrument sample…</div>}
          {notice && (
            <div className={`notice ${notice.kind}`} onClick={() => setNotice(null)}>
              {notice.text}
            </div>
          )}
          {!ready ? (
            <div className="loading">Loading studio…</div>
          ) : showNew || !instrument ? (
            <NewInstrument
              busy={busy === 'generate'}
              blocked={blocked}
              onGenerate={generate}
              onCancel={snap.instruments.length ? () => setShowNew(false) : undefined}
            />
          ) : (
            <>
              <InstrumentHeader
                name={instrument.name}
                version={current}
                busy={!!busy || auditioning || tstate === 'recording'}
                compact={panelOpen}
                onRedo={redo}
                onRefine={() => setRefineOpen(true)}
              />
              {panelOpen && (
                <RefinePanel
                  instruction={candidate?.action === 'refine' ? (candidate.instruction ?? instruction) : instruction}
                  onInstruction={setInstruction}
                  original={original}
                  candidate={candidate}
                  side={side}
                  onSide={setSide}
                  busy={busy === 'refine' || busy === 'redo' || busy === 'status'}
                  blocked={blocked}
                  onSubmit={refine}
                  onDiscard={() => decide('discarded')}
                  onKeep={() => decide('kept')}
                  onClose={() => setRefineOpen(false)}
                />
              )}
              <Timeline
                title={tlTitle}
                audio={timelineAudio}
                bpm={bpm}
                timeSig={timeSig}
                playheadS={playheadS}
                compact={panelOpen}
                minDurationS={auditioning ? phrase.durationS : (take?.duration_s ?? 0)}
                emptyText={
                  tstate === 'recording'
                    ? 'Play the keyboard — press ■ or ● to finish.'
                    : take
                      ? 'Loading audio…'
                      : 'No takes yet. Press ● Record and play the keyboard, or ▶ to hear the reference phrase.'
                }
              />
              <div className="status-row">
                <span className={`save ${saveStatus ?? ''}`}>
                  {saveStatus === 'saved' && (
                    <>
                      <CheckIcon /> Saved
                    </>
                  )}
                  {saveStatus === 'saving' && 'Saving…'}
                  {saveStatus === 'error' && 'Not saved'}
                </span>
                {take && takeVersion && !auditioning && (
                  <span className="take-meta">
                    {take.name} · recorded with v{takeVersion.version_number} · {take.duration_s.toFixed(1)} s · {take.midi_events.filter((e: MidiEvent) => e.type === 'on').length} notes
                  </span>
                )}
                <div className="spacer" />
                <button className="export" onClick={exportWav} disabled={!take || tstate !== 'idle'}>
                  Export WAV
                </button>
              </div>
            </>
          )}
        </div>
      </main>
      <Keyboard octave={octave} onOctave={setOctave} active={active} midi={midi} onNoteOn={noteOn} onNoteOff={noteOff} />
    </div>
  );
}

