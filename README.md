# Soundbench

A browser studio for designing instruments in words. Describe a sound ("glassy electric piano"),
play it with Web MIDI or the computer keyboard, record a take, refine the sound in plain language,
A/B the original against the candidate on the same phrase, and export the performance as WAV.

- **Frontend:** React + TypeScript + Vite, Web Audio (AudioWorklet engine in `src/engine`).
- **Backend:** Supabase (anonymous auth, Postgres + RLS, private Storage, Edge Functions).
- **Hosting:** Vercel (static SPA).

The shared contract (patch schema, API, takes) is in [`docs/CONTRACT.md`](docs/CONTRACT.md).

## Run locally (no credentials needed)

```bash
npm install
npm run dev          # http://localhost:5173
```

With no env file the app runs in **local mode** (`VITE_DATA_MODE=local`): instruments, versions,
takes and WAVs live in IndexedDB, and patches come from the deterministic **fixture** provider
(labeled `FIXTURE` in the UI). Local mode uses the same credit and idempotency rules as the
server (3 demo credits; any non-empty presenter code unlocks the presenter pool locally).

### Using the studio
| | |
|---|---|
| White keys | `A S D F G H J K L ;` then `Q W E R T Y U I O P` (C up to A, 20 keys from the selected octave) |
| Black keys | `Z X · V B N · , .` for the A-row group, `2 3 4 · 6 7 · 9 0` for the Q-row group |
| MIDI | Every connected input; velocity and the sustain pedal (CC64) are supported |
| Mouse/touch | Click or tap keys; striking lower on a key plays louder; drag for glissando |
| ● Record | Captures post-effects audio from the engine output (raw PCM via an AudioWorklet tap) plus timestamped MIDI |
| ▶ Play | Replays the selected take's MIDI through the patch version it was recorded with. In Refine it plays the take, or the reference phrase if no take is selected, through whichever side is toggled |
| Redo / Refine | Each creates an immutable **candidate** version. Use Original · vN / Candidate · vM to A/B it, then choose Keep version or Discard |
| Export WAV | Downloads the take's recorded audio. If none is stored, it renders an offline bounce of the take's MIDI |

Playback, recording and export never use credits. When credits run out the studio says so and
everything else keeps working.

## Scripts

```bash
npm run typecheck      # tsc
npm run build          # production build -> dist/
npm test               # vitest: budget ledger, local data provider, keyboard map, SQL (PGlite) budget/RLS tests
npm run check:function # deno check both Edge Functions
npm run test:function  # deno tests: provider payloads (mocked fetch), Stability client, fixture audio
```

`supabase/tests/budget.pglite.test.ts` applies the real migrations to PGlite (Postgres in WASM)
with a small Supabase shim. It covers reserve/finalize/release, idempotent dedup, in-flight 409,
guest/global/presenter exhaustion, stale reservations, RLS, and patch/sample immutability.

## Supabase setup

Prerequisites: the [Supabase CLI](https://supabase.com/docs/guides/cli) and a project.

```bash
supabase login
supabase link --project-ref <PROJECT_REF>
supabase db push                                  # applies supabase/migrations/*

# Edge Function secrets (provider keys never reach the browser)
cp supabase/functions/.env.example supabase/functions/.env   # fill in; never commit
supabase secrets set --env-file supabase/functions/.env

supabase functions deploy patch
supabase functions deploy stable-audio
```

Then in the dashboard, go to **Authentication → Sign In / Providers** and turn on
**Allow anonymous sign-ins**. `config.toml` already enables them for local `supabase start`.
Hosted projects limit anonymous sign-ins per IP per hour. If a demo room shares one network,
raise the limit under **Authentication → Rate Limits**.

Frontend env (`.env.local`, or Vercel project env):

```
VITE_DATA_MODE=supabase
VITE_SUPABASE_URL=https://<PROJECT_REF>.supabase.co
VITE_SUPABASE_ANON_KEY=<anon public key>
```

The Edge Functions import the pure engine modules from `src/engine/*.ts` and `src/shared/*.ts`
by relative path, so deploy from the repo root. This path has not been tested yet: if your CLI version
can't bundle files outside `supabase/`, try `supabase functions deploy patch --use-api`.

### Budgets and presenter credits
- Limits are stored in `public.budget_config`. The defaults are 3 per guest, 150 global and 10 for the presenter. To change them:
  `update public.budget_config set guest_limit = 3, global_limit = 150, presenter_limit = 10;`
- Every `patch` and `stable-audio` call reserves one credit atomically **before** the provider is
  called (`reserve_generation`). The credit is finalized together with the row it creates
  (`finalize_generation` / `finalize_sample`) and released if anything fails. Reusing an
  `idempotency_key` returns the stored result without a second charge. While the first call is
  still running, the same key gets 409. A reservation that stays open longer than 2 minutes is treated as a crash and refunded.
- **Presenter pool:** set the `PRESENTER_CODE` secret. The presenter clicks **Presenter** in the
  sidebar footer and enters the code; it stays in that browser's localStorage. Once guest credits
  run out, requests send `use_presenter_credit: true` with the code. The server checks the code
  and charges the separate presenter pool. A wrong code returns 403 `presenter_denied`.
- The client reads remaining credits with the `get_my_budget()` RPC, and every generation response
  also includes them.

### Patch providers
Set the `PATCH_PROVIDER` secret to `gemini` (`gemini-3.8-flash`, Generative Language API),
`astra` (`gpt-6.2-astra`, OpenAI Responses API), `qwen` (an OpenAI-compatible endpoint at
`QWEN_BASE_URL`, `Qwen/Qwen2.5-Omni-3B`, text-only output) or `fixture`. Model output is validated
with the engine's `patchFromModel`. A complete patch with out-of-range values is clamped, and an
incomplete one is rejected with 502 and the credit is refunded. For refine, the function renders the
current patch on the reference phrase on the server and sends it to the model (CONTRACT §4):
a WAV for Gemini and Qwen, a labeled spectrogram PNG for Astra.

### Calling the functions directly (e.g. from Node)

```js
import { createClient } from '@supabase/supabase-js';
const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const { data: { session } } = await sb.auth.signInAnonymously();
const call = (fn, body) =>
  fetch(`${SUPABASE_URL}/functions/v1/${fn}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${session.access_token}`, apikey: SUPABASE_ANON_KEY, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json());

// stable-audio: text_to_audio (duration_s defaults to 8; seed is optional)
const a = await call('stable-audio', {
  action: 'text_to_audio', idempotency_key: crypto.randomUUID(),
  prompt: 'One isolated glassy electric-piano note, warm body, dry, no chords or accompaniment.', duration_s: 8,
});
// -> { sample: {id, storage_path, duration_s, seed, model, latency_ms, cost_credits, cost_usd, ...},
//      signed_url, expires_in, latency_ms, cost_credits, cost_usd, model, seed, budget, deduplicated }

// stable-audio: audio_to_audio (source must be your own sample, 6–380 s long)
const b = await call('stable-audio', {
  action: 'audio_to_audio', idempotency_key: crypto.randomUUID(),
  source_sample_id: a.sample.id, prompt: 'Keep the glassy strike, shorten the ringing.', strength: 0.5,
});
```

Errors come back as `{ error: { code, message } }` with these statuses: 400 `invalid_request`,
401 `unauthenticated`, 402 `budget_exhausted` (with `pool`), 403 `presenter_denied`,
409 `in_flight`, and 502 `provider_error` (the reservation is released).
To test locally: `supabase start && supabase functions serve --env-file supabase/functions/.env`, then use
`http://127.0.0.1:54321` as the URL with the local anon key. `STABLE_AUDIO_PROVIDER=fixture`
exercises the credit and storage path without a Stability key.

## Deploy to Vercel

`vercel.json` configures the Vite build (`npm run build` → `dist/`) and SPA rewrites.

```bash
vercel link
vercel env add VITE_DATA_MODE        # supabase
vercel env add VITE_SUPABASE_URL
vercel env add VITE_SUPABASE_ANON_KEY
vercel --prod
```

Leave `VITE_DATA_MODE` unset (or set it to `local`) to deploy the credential-free fixture demo.
Only public values go in `VITE_*` variables. Provider keys, `STABILITY_API_KEY` and
`PRESENTER_CODE` are Supabase Edge Function secrets only.

## Layout

```
src/engine/        audio engine + patch schema (shared with Edge Functions; pure modules)
src/audio/         AudioHost: context, recorder tap worklet, lookahead MIDI scheduler
src/data/          DataProvider interface; LocalDataProvider (IndexedDB) + SupabaseDataProvider
src/shared/        fixture patch provider (browser + Deno)
src/midi/          computer-key mapping, Web MIDI hook
src/components/    studio UI
supabase/          migrations, Edge Functions (patch, stable-audio), SQL tests
```
