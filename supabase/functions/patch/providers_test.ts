// deno test --allow-env supabase/functions/patch/providers_test.ts
import { DEFAULT_PATCH, validatePatch } from '../../../src/engine/patch.ts';
import { ProviderError, acceptModelPatch, callProvider } from './providers.ts';

function assert(c: unknown, msg = 'assertion failed'): asserts c {
  if (!c) throw new Error(msg);
}

const draft = { name: 'Glass Tines', description: 'test', params: { ...DEFAULT_PATCH.params, release_s: 0.3 } };

function mockFetch(handler: (url: string, body: any) => unknown) {
  const calls: { url: string; body: any }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body });
    return new Response(JSON.stringify(handler(url, body)), { status: 200 });
  }) as typeof fetch;
  return calls;
}

Deno.test('fixture generate/refine produce valid patches', async () => {
  const g = await callProvider('fixture', { kind: 'generate', brief: 'glassy electric piano', variant: 0 });
  const p = acceptModelPatch(g.draft, undefined);
  assert(validatePatch(p).ok);
  const r = await callProvider('fixture', { kind: 'refine', base: p, instruction: 'shorten the ringing' });
  assert(acceptModelPatch(r.draft, p).params.release_s < p.params.release_s);
});

Deno.test('gemini refine sends system prompt, WAV render and JSON schema', async () => {
  Deno.env.set('GEMINI_API_KEY', 'test');
  const calls = mockFetch(() => ({
    candidates: [{ content: { parts: [{ text: JSON.stringify(draft) }] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  }));
  const out = await callProvider('gemini', { kind: 'refine', base: DEFAULT_PATCH, instruction: 'shorten the ringing' });
  const b = calls[0].body;
  assert(calls[0].url.includes(':generateContent'));
  assert(b.systemInstruction.parts[0].text.length > 50);
  const audio = b.contents[0].parts[1].inlineData;
  assert(audio.mimeType === 'audio/wav' && atob(audio.data).startsWith('RIFF'), 'wav attached');
  assert(b.generationConfig.responseMimeType === 'application/json');
  assert(out.tokensIn === 10 && acceptModelPatch(out.draft, DEFAULT_PATCH).params.release_s === 0.3);
});

Deno.test('astra refine sends spectrogram PNG via Responses API strict schema', async () => {
  Deno.env.set('OPENAI_API_KEY', 'test');
  const calls = mockFetch(() => ({
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(draft) }] }],
    usage: { input_tokens: 3, output_tokens: 4 },
  }));
  const out = await callProvider('astra', { kind: 'refine', base: DEFAULT_PATCH, instruction: 'darker' });
  const b = calls[0].body;
  assert(calls[0].url.endsWith('/v1/responses'));
  assert(b.text.format.type === 'json_schema' && b.text.format.strict === true);
  const img = b.input[0].content[1];
  assert(img.type === 'input_image' && img.image_url.startsWith('data:image/png;base64,'), 'png attached');
  assert(atob(img.image_url.split(',')[1]).slice(1, 4) === 'PNG');
  assert(out.tokensOut === 4);
});

Deno.test('qwen refine sends input_audio, text-only modality; tolerates fenced JSON', async () => {
  Deno.env.set('QWEN_BASE_URL', 'https://example.test/v1/');
  const calls = mockFetch(() => ({ choices: [{ message: { content: '```json\n' + JSON.stringify(draft) + '\n```' } }] }));
  const out = await callProvider('qwen', { kind: 'refine', base: DEFAULT_PATCH, instruction: 'brighter' });
  const b = calls[0].body;
  assert(calls[0].url === 'https://example.test/v1/chat/completions');
  assert(b.modalities[0] === 'text' && b.messages[1].content[1].input_audio.format === 'wav');
  assert(validatePatch(acceptModelPatch(out.draft, DEFAULT_PATCH)).ok);
});

Deno.test('acceptModelPatch clamps out-of-range, rejects incomplete output', () => {
  const clamped = acceptModelPatch({ ...draft, params: { ...draft.params, fm_index: 99 } }, DEFAULT_PATCH);
  assert(clamped.params.fm_index === 8);
  let threw = false;
  try {
    acceptModelPatch({ name: 'x', description: 'y', params: { fm_index: 2 } }, DEFAULT_PATCH);
  } catch (e) {
    threw = e instanceof ProviderError;
  }
  assert(threw, 'incomplete patch must be rejected');
});
