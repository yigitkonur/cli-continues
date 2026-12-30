import { resolve } from 'node:path';
import { InvalidArgumentError } from 'commander';
import { getPreset, loadConfig } from '../config/index.js';
import { UnknownSourceError } from '../errors.js';
import { isSessionSource, type SessionSource } from '../types/index.js';

export function positiveInteger(value: string): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    throw new InvalidArgumentError('Expected a positive integer.');
  }
  return number;
}

export function sourceName(value: string): SessionSource {
  if (!isSessionSource(value)) throw new InvalidArgumentError(new UnknownSourceError(value).message);
  return value;
}

export function presetName(value: string): string {
  return getPreset(value).preset;
}

/** Validate before discovery and anchor relative paths before resume changes cwd. */
export function configPath(value: string): string {
  const file = resolve(value);
  loadConfig(file);
  return file;
}
