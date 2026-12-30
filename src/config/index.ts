/**
 * Config module — re-exports verbosity configuration system.
 */
export type { ConfigOptions, PresetName, VerbosityConfig } from './verbosity.js';
export { getPreset, loadConfig, mergeConfig, resolveConfig, VerbosityConfigSchema } from './verbosity.js';
