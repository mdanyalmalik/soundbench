# Soundbench shared contract (v1)

Owners: **main agent** owns `src/engine/**` (DSP + patch schema) and `audition/**`.
**App agent** owns everything else (`src/**` except `src/engine`, `supabase/**`, `api/**`, config, README).

## 1. Patch schema (`soundbench.patch`, schema_version 1)

One engine: `soundbench-fm/1`, a two-operator FM electric piano voice + effects chain,
rendered by the same TypeScript DSP code in the browser (AudioWorklet) and offline (Node / OfflineAudioContext-free).

```jsonc
{
  "schema_version": 1,
  "engine": "soundbench-fm/1",
  "name": "Glass Tines",
  "description": "Soft electric piano with a glassy attack.",
  "params": {
    "attack_s": 0.007,              // 0.001–0.2   exp. amplitude attack time constant
    "release_s": 0.48,              // 0.02–2      exp. key-up decay time constant
    "body_decay_s": 1.8,            // 0.4–8       natural decay while held
    "fm_ratio": 2,                  // 0.5–8       modulator:carrier frequency ratio
    "fm_index": 2.8,                // 0–8         strike brightness (peak mod index)
    "strike_decay_s": 0.14,         // 0.015–0.5   how fast strike brightness fades
    "velocity_to_brightness": 0.8,  // 0–1         touch response of brightness
    "detune_cents": 4,              // 0–25        second detuned carrier (width/shimmer)
    "tone_hz": 9000,                // 500–18000   output low-pass cutoff
    "tremolo_rate_hz": 4.5,         // 0–10
    "tremolo_depth": 0.0,           // 0–1         stereo auto-pan/tremolo depth
    "reverb_mix": 0.18,             // 0–0.6
    "reverb_size_s": 1.8,           // 0.3–6       reverb decay time
    "gain_db": 0                    // -18–6       output trim
  }
}
```

Rules:
- All 14 params are required, numbers, within limits. Unknown keys rejected.
- Patches are **immutable**: a refine creates a new version row; never mutate an existing one.
- `schema_version` bumps on breaking change; `migratePatch()` upgrades older versions.
- Engine module exports (in `src/engine/index.ts`):
  - `PATCH_SCHEMA_VERSION`, `ENGINE_ID`, `PARAM_SPECS` (min/max/default/description per key), `DEFAULT_PATCH`
  - `validatePatch(x: unknown): { ok: true; patch: Patch } | { ok: false; errors: string[] }`
  - `clampPatch(x): Patch`, `migratePatch(x): Patch`
  - `patchJsonSchema()` – JSON Schema for LLM structured output
  - `type MidiEvent = { t: number; type: 'on' | 'off'; note: number; velocity: number /*0–1*/ }`
  - `renderOffline(patch, events, { sampleRate, durationS }): Float32Array[]` (stereo, post-effects)
  - `encodeWav(channels: Float32Array[], sampleRate): ArrayBuffer` (16-bit PCM)
  - `class SynthEngine` (browser): `static async create(ctx: AudioContext)`, `.output: AudioNode`
    (post-effects; connect it to destination AND to a recorder tap), `.setPatch(p)`,
    `.noteOn(note, velocity, when?)`, `.noteOff(note, when?)`, `.allNotesOff()`.

The edge function must not import browser-only code; it may import `src/engine/patch.ts`
(pure, no DOM) — or a copy kept in sync by a script — for validation.

## 2. Generate / Redo / Refine API

Supabase Edge Function `patch` — `POST /functions/v1/patch`, user JWT (anonymous auth) required.

```jsonc
// request
{
  "action": "generate" | "redo" | "refine",
  "idempotency_key": "uuid",          // client-generated per user intent; retries reuse it
  "instrument_id": "uuid",            // required for redo/refine
  "brief": "glassy electric piano",   // required for generate; redo reruns the instrument's brief
  "instruction": "keep the strike, shorten the ringing", // required for refine
  "base_version_id": "uuid",          // required for refine (the version being edited)
  "use_presenter_credit": false
}
// 200 response
{
  "instrument": { "id", "name", "brief", "created_at" },
  "version": {
    "id", "instrument_id", "version_number", "parent_version_id",
    "action", "instruction", "patch", "status": "candidate",
    "provider", "model", "latency_ms", "cost_usd", "created_at"
  },
  "budget": { "guest_remaining": 2, "global_remaining": 140, "presenter_remaining": 10 },
  "deduplicated": false
}
// errors: { "error": { "code", "message" } }
// 401 unauthenticated · 400 invalid_request · 402 budget_exhausted (guest|global)
// 409 in_flight (same idempotency_key still running) · 502 provider_error (reservation released) 
```

- `generate` creates instrument + version 1 (status `kept` immediately).
- `redo` produces a fresh candidate from the brief (parent = currently kept version).
- `refine` produces a candidate from `base_version_id` + instruction.
- Client then calls `keep` / `discard` via RLS-guarded update of `status` (or RPC).
- Budgets reserved atomically **before** the provider call (single SQL function), finalized or released after. Same idempotency_key returns the stored result without charging again.
- Provider chosen by secret `PATCH_PROVIDER` = `gemini | astra | qwen | fixture`. `fixture` is deterministic, free, labeled `provider: "fixture"` in the UI.

## 3. Takes

A take = timestamped MIDI events (`MidiEvent[]`, t relative to take start) + version_id used +
post-effects WAV in private Storage bucket `takes/{user_id}/{take_id}.wav`. Replaying a take
re-renders MIDI through that take's patch version. Export WAV = the recorded post-effects audio
(or `renderOffline` of the MIDI for a clean bounce). Playback/export never consume budget.

## 4. Model feedback media (refine)

Refine sends the model the current patch **plus a render of it**, produced server-side in the
Edge Function from pure engine code (no client upload):
- `renderOffline(patch, REFERENCE_PHRASE, { sampleRate: 24000, durationS: 5 })` → `encodeWav` → audio part
  (Gemini: inline audio/wav; Qwen: input_audio wav base64).
- Astra: `renderSpectrogramPng(channels, sampleRate, { label })` → labeled PNG (time axis s, freq axis kHz) → image part.
- `REFERENCE_PHRASE: MidiEvent[]` is exported from `src/engine/phrase.ts` (same phrase used in the audition).
- Prompt builders live in `src/engine/prompts.ts` (`buildGeneratePrompt(brief)`, `buildRefinePrompt(patch, instruction)`),
  shared by the Edge Function and the audition harness so the app uses exactly what was auditioned.
All of these modules are pure TS (no DOM, no Node APIs) so Deno can import them.
