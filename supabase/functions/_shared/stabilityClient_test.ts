// deno test --allow-env supabase/functions/stable-audio/stabilityClient_test.ts
import { encodeWav } from '../../../src/engine/offline.ts';
import { StabilityError, audioToAudio, textToAudio, wavDurationS } from './stabilityClient.ts';
import { fixtureAudio } from './fixtureAudio.ts';

function assert(c: unknown, msg = 'assertion failed'): asserts c {
  if (!c) throw new Error(msg);
}
const wav = new Uint8Array(encodeWav([new Float32Array(44100), new Float32Array(44100)], 44100));
const noSleep = () => Promise.resolve();

Deno.test('async text-to-audio: submit 202 then poll until 200', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  let polls = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith('/text-to-audio')) return new Response(JSON.stringify({ id: 'gen1' }), { status: 202 });
    if (++polls < 3) return new Response('{}', { status: 202 });
    return new Response(wav, { status: 200, headers: { 'content-type': 'audio/wav', seed: '42', 'finish-reason': 'SUCCESS' } });
  }) as typeof fetch;
  const out = await textToAudio({ prompt: 'glassy note', durationS: 8, seed: 7 }, { apiKey: 'k', model: 'stable-audio-3', fetchImpl, sleep: noSleep });
  assert(calls[0].url === 'https://api.stability.ai/v2beta/audio/stable-audio/text-to-audio');
  const form = calls[0].init!.body as FormData;
  assert(form.get('model') === 'stable-audio-3' && form.get('output_format') === 'wav' && form.get('duration') === '8');
  assert((calls[0].init!.headers as Record<string, string>).authorization === 'Bearer k');
  assert(calls[1].url === 'https://api.stability.ai/v2beta/audio/results/gen1');
  assert(out.seed === 42 && out.costUsd === 0.08 && out.costCredits === 8 && out.ext === 'wav');
  assert(Math.abs(wavDurationS(out.bytes)! - 1) < 1e-6);
});

Deno.test('sync fallback model and audio-to-audio fields', async () => {
  let form: FormData | null = null;
  let url = '';
  const fetchImpl = (async (u: string, init?: RequestInit) => {
    url = u;
    form = init!.body as FormData;
    return new Response(wav, { status: 200, headers: { 'content-type': 'audio/wav' } });
  }) as typeof fetch;
  const out = await audioToAudio(
    { prompt: 'shorter', audio: new Blob([wav]), filename: 'source.wav', strength: 0.5, seed: 9 },
    { apiKey: 'k', model: 'stable-audio-2.5', fetchImpl, sleep: noSleep },
  );
  assert(url.endsWith('/v2beta/audio/stable-audio-2/audio-to-audio'));
  assert(form!.get('strength') === '0.5' && form!.get('audio') instanceof Blob);
  assert(out.seed === 9);
});

Deno.test('errors surface as StabilityError with status', async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ id: 'x', name: 'payment_required', errors: ['insufficient credits'] }), { status: 402 })) as typeof fetch;
  try {
    await textToAudio({ prompt: 'x', durationS: 8, seed: 1 }, { apiKey: 'k', fetchImpl, sleep: noSleep });
    throw new Error('should fail');
  } catch (e) {
    assert(e instanceof StabilityError && e.status === 402 && e.message.includes('insufficient'));
  }
});

Deno.test('fixture audio is a valid 8 s wav', () => {
  const a = fixtureAudio({ durationS: 8, seed: 1 });
  assert(Math.abs(wavDurationS(a.bytes)! - 8) < 1e-3 && a.costUsd === 0);
});
