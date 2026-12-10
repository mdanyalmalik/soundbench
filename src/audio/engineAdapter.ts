// Single import point for the audio engine (CONTRACT §1).
// TEMPORARY: until src/engine/index.ts lands, the browser SynthEngine comes from a dev stub.
// When it lands this file becomes: export * from '../engine';
export * from '../engine/patch.ts';
export * from '../engine/phrase.ts';
export { renderOffline, encodeWav, decodeWav } from '../engine/offline.ts';
export { SynthEngine } from './devEngineStub';
