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

## 5. Stable Audio (Stability AI) — sampler entry

Source: https://docs.stability.ai/api-reference (read 2026-12-10). Base `https://api.stability.ai`,
`Authorization: Bearer $STABILITY_API_KEY` (Edge Function secret only), multipart/form-data, `Accept: audio/*`.

- Model `stable-audio-3` (default; env `STABLE_AUDIO_MODEL`), async:
  - `POST /v2beta/audio/stable-audio/text-to-audio` fields: `prompt`, `model`, `duration` (1–380 s),
    `seed` (0=random), `steps` (4–8, default 8), `cfg_scale` (1–25, default 1), `output_format` `wav`.
  - `POST /v2beta/audio/stable-audio/audio-to-audio` same + `audio` (file; mp3/wav, **6–380 s long**),
    `strength` (0–1; 0 = identical to input, 1 = ignore input).
  - Both return `202 {"id"}` → poll `GET /v2beta/audio/results/{id}` (202 in-progress, 200 audio bytes,
    404 expired; results kept 24 h, same key).
  - Fallback `stable-audio-2.5` is synchronous at `/v2beta/audio/stable-audio-2/{text-to-audio,audio-to-audio}`
    (input 6–190 s, strength min 0.01).
- Cost: 8 credits per successful call, 1 credit = $0.01 → **$0.08/call**. Failed generations are not charged.
  Balance: `GET /v1/user/balance` → `{"credits": n}`.
- Errors: 400 bad_request, 401, 402 insufficient credits, 403 content_moderation, 413, 422, 429 (150 req/10 s), 500.
  Body `{"id","name","errors":[...]}`. Map to our 502 provider_error and release the reservation.
- Soundbench usage: text-to-audio `duration: 8` with prompt
  "One isolated glassy electric-piano note, warm body, dry, no chords or accompaniment." → original sample.
  audio-to-audio on that full 8 s original with prompt "Keep the glassy strike, shorten the ringing.",
  `strength` 0.5 (env `STABLE_AUDIO_A2A_STRENGTH`) → refined sample.
  The client/harness detects the root pitch (src/engine/pitch.ts) and plays it with the sampler (src/engine/sampler.ts).

## Proposed changes (app agent)

Additive; already implemented in the app and the Edge Functions:
1. **Presenter code:** requests may include `presenter_code: string` together with
   `use_presenter_credit: true`. The server compares it with the `PRESENTER_CODE` secret, and a
   mismatch returns **403 `presenter_denied`**.
2. **`budget` also returns `guest_limit`**, so the client can show "Demo credits n / m".
3. **Read-only credits RPC:** `rpc('get_my_budget')` returns the same `budget` object, for use at page load.
4. **Keep / discard RPC:** `rpc('set_version_status', { p_version_id, p_status: 'kept'|'discarded' })`.
   It is owner-checked, works only on candidates, and on keep it moves `instruments.current_version_id`.
   Clients have no direct UPDATE on versions.
5. **Reused idempotency key, different body:** reusing an `idempotency_key` with a different request
   returns 400 `invalid_request`. The key is bound to a hash of the request.
6. **402 details:** the 402 body includes `error.pool` (`guest|global|presenter`) and `error.budget`.
7. **`stable-audio` response:** `{ sample, signed_url, expires_in, latency_ms, cost_credits, cost_usd, model, seed, budget, deduplicated }`.
   Credits are shared with `patch`, one per call. With `STABLE_AUDIO_PROVIDER=fixture` it returns an engine-rendered WAV at no cost.

## 6. FINAL MODEL: Astra + Stable Audio sampler (chosen by the user in the blind audition, 2026-12-10)

Generate/Redo: Astra (`gpt-6.2-astra`, `HYBRID_SYSTEM_PROMPT` + `buildHybridGeneratePrompt(brief)`) returns
`{name, description, stable_prompt, sampler}` → Stable Audio 3 text-to-audio (`stable_prompt`, duration 8, wav; see §5)
→ WAV stored in private bucket `samples/{user_id}/{sample_id}.wav` → server runs `detectPitch` + `detectNextOnset`
(src/engine/pitch.ts; `fmin 50, fmax 2500`, next-onset `minGapS 0.3`) → patch v2 below.
Refine: Astra with `buildHybridRefinePrompt(current, instruction)` + spectrogram PNG of `renderPatch(current, REFERENCE_PHRASE)`
→ new immutable version with the SAME `source`, new `params`. No Stability call on refine.
One demo credit per generate/redo/refine (reserve before both calls; release if either fails). cost_usd = Astra token cost + $0.08 per Stability call.

### Patch v2 (`schema_version: 2`, `engine: "soundbench-sampler/1"`)
```jsonc
{
  "schema_version": 2, "engine": "soundbench-sampler/1",
  "name": "Silver Breath", "description": "…",
  "source": {
    "sample_path": "samples/<uid>/<id>.wav",   // private Storage object (client downloads with its session)
    "stable_prompt": "…", "model": "stable-audio-3", "seed": "123",
    "root_midi": 81.0,      // fractional, from detectPitch
    "onset_s": 0.33,        // note start in the file
    "end_s": null           // usable end (next strike) or null
  },
  "params": { "attack_s", "hold_decay_s", "release_s", "tone_hz", "reverb_mix", "reverb_size_s", "gain_db" } // SAMPLER_SPECS
}
```
v1 (`soundbench-fm/1`) patches remain valid and playable (old takes, fixture provider). `Patch = FmPatch | SamplerPatch`.

### Engine API additions (src/engine, owned by main agent)
- `validatePatch` / `migratePatch` accept both engines; `isSamplerPatch(p)`.
- `loadSampleSource(patch: SamplerPatch, wav: ArrayBuffer): SamplerSource` (decode + apply source fields).
- `renderPatch(patch, events, {sampleRate, durationS}, source?)` offline for either engine (source required for sampler).
- Browser `SynthEngine.setPatch(patch, source?)`: pass the decoded SamplerSource for sampler patches.
