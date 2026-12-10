// Deterministic "fixture" patch provider: derives patches from the words in a brief or
// refine instruction. Free, offline, and labeled `provider: "fixture"` everywhere it is shown.
// Pure TS with no imports so both the browser (local mode) and the Deno Edge Function use it.
// Output params may be out of range; callers must run the engine's clampPatch/validatePatch.

export type FixtureParams = Record<string, number>;
export type FixtureDraft = { name: string; description: string; params: FixtureParams };

export const FIXTURE_MODEL = 'fixture-keywords/1';

const BASE: FixtureParams = {
  attack_s: 0.007,
  release_s: 0.48,
  body_decay_s: 1.8,
  fm_ratio: 2,
  fm_index: 2.8,
  strike_decay_s: 0.14,
  velocity_to_brightness: 0.8,
  detune_cents: 4,
  tone_hz: 9000,
  tremolo_rate_hz: 4.5,
  tremolo_depth: 0,
  reverb_mix: 0.18,
  reverb_size_s: 1.8,
  gain_db: 0,
};

/** FNV-1a 32-bit hash, stable across runtimes. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function rng(seed: number) {
  let a = seed || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Mod = Partial<Record<keyof typeof BASE, number>>; // multiplicative factors
type Rule = { words: string[]; mul?: Mod; add?: Mod; nameWord?: string };

const BRIEF_RULES: Rule[] = [
  { words: ['glass', 'glassy', 'crystal'], mul: { fm_index: 1.25, strike_decay_s: 0.8 }, add: { fm_ratio: 1.5 }, nameWord: 'Glass' },
  { words: ['bell', 'bells', 'chime'], add: { fm_ratio: 1.5, body_decay_s: 2 }, mul: { fm_index: 1.3 }, nameWord: 'Bell' },
  { words: ['felt', 'muted', 'soft', 'gentle', 'mellow'], mul: { fm_index: 0.5, tone_hz: 0.55, attack_s: 2.5 }, nameWord: 'Felt' },
  { words: ['warm', 'dark', 'round'], mul: { tone_hz: 0.5, fm_index: 0.7 }, nameWord: 'Amber' },
  { words: ['bright', 'sparkly', 'shiny'], mul: { tone_hz: 1.6, fm_index: 1.35 }, nameWord: 'Bright' },
  { words: ['airy', 'ambient', 'dreamy', 'pad', 'spacious'], add: { reverb_mix: 0.2, reverb_size_s: 2 }, mul: { attack_s: 4 }, nameWord: 'Drift' },
  { words: ['wide', 'chorus', 'shimmer', 'lush'], add: { detune_cents: 8 }, nameWord: 'Shimmer' },
  { words: ['tremolo', 'wobble', 'suitcase', 'rhodes', 'vintage'], add: { tremolo_depth: 0.35 }, nameWord: 'Suitcase' },
  { words: ['pluck', 'plucky', 'short', 'staccato', 'percussive'], mul: { body_decay_s: 0.4, release_s: 0.4 }, nameWord: 'Pluck' },
  { words: ['long', 'sustained', 'ringing'], mul: { body_decay_s: 2.2, release_s: 1.8 }, nameWord: 'Long' },
  { words: ['dry', 'close'], mul: { reverb_mix: 0.2 } },
  { words: ['ribbon', 'silk', 'smooth'], mul: { strike_decay_s: 1.6, fm_index: 0.8 }, nameWord: 'Ribbon' },
];

const NOUNS = ['Tines', 'Keys', 'Ribbon', 'Current', 'Reeds', 'Bars', 'Lantern', 'Harbor'];

function words(s: string) {
  return s.toLowerCase().match(/[a-z]+/g) ?? [];
}

function apply(params: FixtureParams, rule: { mul?: Mod; add?: Mod }, strength = 1) {
  for (const [k, f] of Object.entries(rule.mul ?? {})) params[k] *= Math.pow(f as number, strength);
  for (const [k, d] of Object.entries(rule.add ?? {})) params[k] += (d as number) * strength;
}

const round = (p: FixtureParams) => {
  for (const k of Object.keys(p)) p[k] = Math.round(p[k] * 1000) / 1000;
  return p;
};

/** Generate a patch from a brief. `variant` > 0 (redo) jitters the result deterministically. */
export function fixtureGenerate(brief: string, variant = 0): FixtureDraft {
  const ws = new Set(words(brief));
  const params = { ...BASE };
  const nameWords: string[] = [];
  for (const rule of BRIEF_RULES) {
    if (rule.words.some((w) => ws.has(w))) {
      apply(params, rule);
      if (rule.nameWord && nameWords.length < 1) nameWords.push(rule.nameWord);
    }
  }
  const r = rng(hashString(`${brief.trim().toLowerCase()}#${variant}`));
  if (variant > 0) {
    params.fm_index *= 0.75 + r() * 0.5;
    params.fm_ratio = [1, 2, 3, 3.5, 4][Math.floor(r() * 5)];
    params.body_decay_s *= 0.7 + r() * 0.6;
    params.detune_cents += r() * 6;
    params.reverb_mix *= 0.7 + r() * 0.6;
  }
  const noun = NOUNS[Math.floor(r() * NOUNS.length)];
  const name = `${nameWords[0] ?? 'Soft'} ${noun}`;
  const description = `Fixture patch for “${brief.trim().slice(0, 80)}”.`;
  return { name, description, params: round(params) };
}

type RefineRule = { re: RegExp; mul?: Mod; add?: Mod };

const REFINE_RULES: RefineRule[] = [
  { re: /soft(en|er)?\b.*attack|slow(er)? attack|less (click|attack)/, mul: { attack_s: 3 } },
  { re: /(sharp(en|er)?|fast(er)?|snapp(y|ier)) attack|more (click|attack)/, mul: { attack_s: 0.35 } },
  { re: /short(en|er)?.*(tail|ring|ringing|decay|release|sustain)|less (ring|ringing|tail|sustain)|tighter/, mul: { release_s: 0.55, body_decay_s: 0.6, reverb_size_s: 0.75 } },
  { re: /long(er)?.*(tail|ring|ringing|decay|release|sustain)|more (ring|ringing|sustain)/, mul: { release_s: 1.6, body_decay_s: 1.6 } },
  { re: /bright(er|en)?|more (sparkle|air|top)|crisp/, mul: { tone_hz: 1.4, fm_index: 1.25 } },
  { re: /dark(er|en)?|warm(er)?|less (bright|harsh)|mellow(er)?|duller/, mul: { tone_hz: 0.65, fm_index: 0.75 } },
  { re: /more (reverb|space|room)|wetter|spacious|bigger room/, add: { reverb_mix: 0.12, reverb_size_s: 0.8 } },
  { re: /less (reverb|space|room)|drier|dry(er)?\b/, mul: { reverb_mix: 0.5, reverb_size_s: 0.7 } },
  { re: /wider|more (chorus|shimmer|width)|detune/, add: { detune_cents: 6 } },
  { re: /narrower|less (chorus|shimmer|width)|mono/, mul: { detune_cents: 0.4 } },
  { re: /more tremolo|wobble|auto-?pan/, add: { tremolo_depth: 0.3 } },
  { re: /(no|less|remove) tremolo/, mul: { tremolo_depth: 0.2 } },
  { re: /louder|more gain/, add: { gain_db: 3 } },
  { re: /quieter|softer overall|less gain/, add: { gain_db: -3 } },
  { re: /more (bell|metal|metallic)|bell-?like/, add: { fm_ratio: 1.5 }, mul: { fm_index: 1.2 } },
  { re: /(more|harder) strike|more bite|punch(ier)?/, mul: { fm_index: 1.3, strike_decay_s: 0.8 } },
];

/** Apply an instruction to existing params. "keep the X" clauses are ignored (no change). */
export function fixtureRefine(
  base: { name: string; description: string; params: FixtureParams },
  instruction: string,
): FixtureDraft {
  const clauses = instruction
    .toLowerCase()
    .split(/[,.;]|\band\b|\bbut\b/)
    .map((c) => c.trim())
    .filter((c) => c && !/^(keep|preserve|retain|don'?t change)\b/.test(c));
  const params = { ...base.params };
  let changed = false;
  for (const clause of clauses) {
    for (const rule of REFINE_RULES) {
      if (rule.re.test(clause)) {
        apply(params, rule);
        changed = true;
      }
    }
  }
  if (!changed) {
    // Unknown wording: make a small deterministic nudge so the candidate is audibly different.
    const r = rng(hashString(instruction));
    params.fm_index *= 0.85 + r() * 0.3;
    params.tone_hz *= 0.85 + r() * 0.3;
  }
  return {
    name: base.name,
    description: `${base.description.replace(/\s*Refined:.*$/, '')} Refined: ${instruction.trim().slice(0, 80)}`.trim(),
    params: round(params),
  };
}
