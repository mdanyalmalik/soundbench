// Soundbench patch schema (pure TS: no DOM, no Node; imported by the browser, Node and Deno).

export const PATCH_SCHEMA_VERSION = 1 as const;
export const ENGINE_ID = 'soundbench-fm/1' as const;

export type ParamKey =
  | 'attack_s'
  | 'release_s'
  | 'body_decay_s'
  | 'fm_ratio'
  | 'fm_index'
  | 'strike_decay_s'
  | 'velocity_to_brightness'
  | 'detune_cents'
  | 'tone_hz'
  | 'tremolo_rate_hz'
  | 'tremolo_depth'
  | 'reverb_mix'
  | 'reverb_size_s'
  | 'gain_db';

export type PatchParams = Record<ParamKey, number>;

export interface Patch {
  schema_version: typeof PATCH_SCHEMA_VERSION;
  engine: typeof ENGINE_ID;
  name: string;
  description: string;
  params: PatchParams;
}

export interface ParamSpec {
  min: number;
  max: number;
  default: number;
  unit: string;
  description: string;
}

export const PARAM_SPECS: Record<ParamKey, ParamSpec> = {
  attack_s: { min: 0.001, max: 0.2, default: 0.007, unit: 's', description: 'Exponential time constant of the amplitude attack. Small = sharp hammer strike, large = soft swell.' },
  release_s: { min: 0.02, max: 2, default: 0.48, unit: 's', description: 'Exponential time constant of the decay after key-up (damper). Small = notes stop quickly when released.' },
  body_decay_s: { min: 0.4, max: 8, default: 1.8, unit: 's', description: 'Time constant of the natural decay while the key is held (how long the tone rings).' },
  fm_ratio: { min: 0.5, max: 8, default: 2, unit: 'x', description: 'Modulator:carrier frequency ratio. Integers sound harmonic (2 = classic tine), non-integers sound bell-like/inharmonic.' },
  fm_index: { min: 0, max: 8, default: 2.8, unit: '', description: 'Peak FM modulation index at the strike: brightness and bite of the attack.' },
  strike_decay_s: { min: 0.015, max: 0.5, default: 0.14, unit: 's', description: 'How fast the strike brightness fades toward a pure tone.' },
  velocity_to_brightness: { min: 0, max: 1, default: 0.8, unit: '', description: 'How much harder playing makes the strike brighter (touch response).' },
  detune_cents: { min: 0, max: 25, default: 4, unit: 'cents', description: 'Detune of a second carrier layer, spread in stereo; adds width and shimmer.' },
  tone_hz: { min: 500, max: 18000, default: 9000, unit: 'Hz', description: 'Output low-pass filter cutoff. Lower = darker, warmer.' },
  tremolo_rate_hz: { min: 0, max: 10, default: 4.5, unit: 'Hz', description: 'Rate of stereo tremolo / auto-pan.' },
  tremolo_depth: { min: 0, max: 1, default: 0, unit: '', description: 'Depth of stereo tremolo / auto-pan. 0 = off.' },
  reverb_mix: { min: 0, max: 0.6, default: 0.18, unit: '', description: 'Wet level of the room reverb.' },
  reverb_size_s: { min: 0.3, max: 6, default: 1.8, unit: 's', description: 'Reverb decay time (RT60-ish).' },
  gain_db: { min: -18, max: 6, default: 0, unit: 'dB', description: 'Output trim.' },
};

export const PARAM_KEYS = Object.keys(PARAM_SPECS) as ParamKey[];

export const DEFAULT_PARAMS: PatchParams = Object.fromEntries(
  PARAM_KEYS.map((k) => [k, PARAM_SPECS[k].default]),
) as PatchParams;

export const DEFAULT_PATCH: Patch = {
  schema_version: PATCH_SCHEMA_VERSION,
  engine: ENGINE_ID,
  name: 'Glass Tines',
  description: 'Soft electric piano with a glassy attack.',
  params: { ...DEFAULT_PARAMS },
};

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

export type ValidateResult = { ok: true; patch: Patch } | { ok: false; errors: string[] };

/** Strict validation: every param present, finite, in range; no unknown keys. */
export function validatePatch(x: unknown): ValidateResult {
  const errors: string[] = [];
  if (!isObj(x)) return { ok: false, errors: ['patch must be an object'] };
  if (x.schema_version !== PATCH_SCHEMA_VERSION) errors.push(`schema_version must be ${PATCH_SCHEMA_VERSION}`);
  if (x.engine !== ENGINE_ID) errors.push(`engine must be "${ENGINE_ID}"`);
  if (typeof x.name !== 'string' || !x.name.trim() || x.name.length > 60) errors.push('name must be a 1–60 char string');
  if (typeof x.description !== 'string' || x.description.length > 200) errors.push('description must be a string ≤200 chars');
  for (const k of Object.keys(x)) {
    if (!['schema_version', 'engine', 'name', 'description', 'params'].includes(k)) errors.push(`unknown key "${k}"`);
  }
  if (!isObj(x.params)) {
    errors.push('params must be an object');
  } else {
    const p = x.params;
    for (const k of Object.keys(p)) if (!(k in PARAM_SPECS)) errors.push(`unknown param "${k}"`);
    for (const k of PARAM_KEYS) {
      const v = p[k];
      const s = PARAM_SPECS[k];
      if (typeof v !== 'number' || !Number.isFinite(v)) errors.push(`${k} must be a number`);
      else if (v < s.min || v > s.max) errors.push(`${k}=${v} outside ${s.min}–${s.max}`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, patch: x as unknown as Patch };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Lenient repair: fills missing params with defaults (or `base`), clamps ranges, drops unknown keys. */
export function clampPatch(x: unknown, base: Patch = DEFAULT_PATCH): Patch {
  const o = isObj(x) ? x : {};
  const p = isObj(o.params) ? o.params : {};
  const params = {} as PatchParams;
  for (const k of PARAM_KEYS) {
    const v = typeof p[k] === 'number' && Number.isFinite(p[k]) ? (p[k] as number) : base.params[k];
    params[k] = clamp(v, PARAM_SPECS[k].min, PARAM_SPECS[k].max);
  }
  return {
    schema_version: PATCH_SCHEMA_VERSION,
    engine: ENGINE_ID,
    name: (typeof o.name === 'string' && o.name.trim() ? o.name.trim() : base.name).slice(0, 60),
    description: (typeof o.description === 'string' ? o.description : base.description).slice(0, 200),
    params,
  };
}

/** Upgrade older schema versions. v1 is the first; unknown versions are clamped onto v1. */
export function migratePatch(x: unknown): Patch {
  const v = validatePatch(x);
  return v.ok ? v.patch : clampPatch(x);
}

/** Which params differ (beyond float noise) between two patches. */
export function changedParams(a: Patch, b: Patch): ParamKey[] {
  return PARAM_KEYS.filter((k) => Math.abs(a.params[k] - b.params[k]) > 1e-9 * Math.max(1, Math.abs(a.params[k])));
}

/** JSON Schema for structured LLM output (OpenAI strict mode & Gemini responseSchema compatible subset). */
export function patchJsonSchema(): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const k of PARAM_KEYS) {
    const s = PARAM_SPECS[k];
    params[k] = { type: 'number', description: `${s.description} Range ${s.min}–${s.max}${s.unit ? ' ' + s.unit : ''}.` };
  }
  return {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'description', 'params'],
    properties: {
      name: { type: 'string', description: 'Short evocative instrument name, 1–3 words.' },
      description: { type: 'string', description: 'One sentence describing the sound.' },
      params: { type: 'object', additionalProperties: false, required: [...PARAM_KEYS], properties: params },
    },
  };
}

/** Turn a model's {name, description, params} answer into a full Patch, validating strictly. */
export function patchFromModel(x: unknown): ValidateResult {
  if (!isObj(x)) return { ok: false, errors: ['model output must be an object'] };
  return validatePatch({ schema_version: PATCH_SCHEMA_VERSION, engine: ENGINE_ID, ...x });
}
