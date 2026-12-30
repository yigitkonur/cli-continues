import { InvalidArgumentError } from 'commander';
import { getPreset } from '../config/index.js';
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
