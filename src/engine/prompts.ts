// Prompt builders shared by the Edge Function and the audition harness.
import { PARAM_KEYS, PARAM_SPECS, type Patch } from './patch.ts';

export type FeedbackMedia = 'audio' | 'spectrogram' | 'none';

const ENGINE_DOC = [
  'Synth engine "soundbench-fm/1": a two-operator FM electric-piano voice (sine carrier phase-modulated by a sine modulator),',
  'with a second carrier detuned and spread in stereo, then a low-pass tone filter, stereo tremolo, and a room reverb.',
  'Amplitude envelope = (1 - e^(-t/attack_s)) · e^(-t/body_decay_s) · e^(-max(0, t - held)/release_s).',
  'Strike brightness = fm_index · touch · e^(-t/strike_decay_s), where touch = 1 - velocity_to_brightness + velocity_to_brightness · velocity.',
  '',
  'Parameters (all required, numbers, inside the range):',
  ...PARAM_KEYS.map((k) => {
    const s = PARAM_SPECS[k];
    return `- ${k} (${s.min}–${s.max}${s.unit ? ' ' + s.unit : ''}): ${s.description}`;
  }),
].join('\n');

export const SYSTEM_PROMPT = [
  'You are a sound designer programming a software synthesizer. You answer only with JSON matching the requested schema.',
  ENGINE_DOC,
].join('\n\n');

const OUTPUT_SPEC =
  'Return only JSON: {"name": string (1–3 words), "description": string (one sentence), "params": {all ' +
  `${PARAM_KEYS.length} parameters}}. No extra text.`;

export function buildGeneratePrompt(brief: string): string {
  return [
    `Design a patch for this brief: "${brief.trim()}".`,
    'Aim for a polished, musical, playable instrument: clean attack, no harshness, tasteful effects.',
    OUTPUT_SPEC,
  ].join('\n\n');
}

export function buildRefinePrompt(patch: Patch, instruction: string, media: FeedbackMedia): string {
  const mediaLine =
    media === 'audio'
      ? 'Attached: a WAV render of the CURRENT patch playing the reference phrase (C4 soft, C4 hard, G4, A4, then a C-major chord held 0.65 s and left to ring; 5 s, fixed playback gain).'
      : media === 'spectrogram'
        ? 'Attached: a labeled spectrogram image of the CURRENT patch playing the reference phrase (C4 soft, C4 hard, G4, A4, then a C-major chord held 0.65 s and left to ring; 5 s, fixed playback gain). Time runs left to right, frequency bottom to top.'
        : '';
  return [
    `CURRENT patch:\n${JSON.stringify({ name: patch.name, description: patch.description, params: patch.params }, null, 2)}`,
    mediaLine,
    `Revision request: "${instruction.trim()}".`,
    'Change only the parameters needed to satisfy the request and preserve everything that already sounds right. ' +
      'Keep the name unless the character changes; update the description if it no longer fits.',
    OUTPUT_SPEC,
  ].filter(Boolean).join('\n\n');
}

// ---- Hybrid: a language model prompts Stable Audio for one note, then shapes it with the sampler. ----
import { SAMPLER_KEYS, SAMPLER_SPECS, type SamplerParams } from './sampler.ts';

const SAMPLER_DOC = [
  'Playback: the generated recording is pitch-detected and played as a one-shot sampler across the keyboard',
  '(re-pitched from its recorded note), then shaped by these sampler parameters (all required, numbers, in range):',
  ...SAMPLER_KEYS.map((k) => `- ${k} (${SAMPLER_SPECS[k].min}–${SAMPLER_SPECS[k].max}): ${SAMPLER_SPECS[k].description}`),
].join('\n');

export const HYBRID_SYSTEM_PROMPT = [
  'You are a sound designer. You write text prompts for Stable Audio 3 (a text-to-audio model) and set up a sampler that plays the result.',
  'Stable Audio must return ONE isolated, sustained note of the instrument (no melody, no repeated notes, no chords, no accompaniment),',
  'about 8 seconds long, clean and dry, in a comfortable mid register for the instrument. Name a single specific pitch (e.g. "a single sustained A4").',
  'Describe the timbre precisely (instrument, playing technique, tone colour, room). Avoid words that invite music, rhythm or other instruments.',
  SAMPLER_DOC,
  'You answer only with JSON.',
].join('\n\n');

export function buildHybridGeneratePrompt(brief: string): string {
  return [
    `Brief: "${brief.trim()}".`,
    'Return only JSON: {"name": string (1–3 words), "description": string (one sentence), "stable_prompt": string (≤ 60 words),',
    ' "sampler": {all sampler parameters}}. No extra text.',
  ].join('\n');
}

export function buildHybridRefinePrompt(current: { name: string; description: string; stable_prompt: string; sampler: SamplerParams }, instruction: string): string {
  return [
    `CURRENT instrument (the recording is fixed; you can only change the sampler parameters):\n${JSON.stringify(current, null, 2)}`,
    'Attached: a labeled spectrogram of the CURRENT sampler playing the reference phrase (C4 soft, C4 hard, G4, A4, then a C-major chord held 0.65 s; 5 s, fixed playback gain). Time runs left to right, frequency bottom to top.',
    `Revision request: "${instruction.trim()}".`,
    'Change only the sampler parameters needed and preserve what already sounds right.',
    'Return only JSON: {"name": string, "description": string, "sampler": {all sampler parameters}}. No extra text.',
  ].join('\n\n');
}
