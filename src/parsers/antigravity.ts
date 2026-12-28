import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as https from 'node:https';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { VerbosityConfig } from '../config/index.js';
import { getPreset } from '../config/index.js';
import { logger } from '../logger.js';
import type {
  ConversationMessage,
  SessionContext,
  SessionNotes,
  SessionSource,
  ToolCall,
  UnifiedSession,
} from '../types/index.js';
import { countDiffStats } from '../utils/diff.js';
import { generateHandoffMarkdown } from '../utils/markdown.js';
import { cleanSummary, extractRepoFromCwd, homeDir, trimMessages } from '../utils/parser-helpers.js';
import { fileSummary, mcpSummary, SummaryCollector, shellSummary, truncate } from '../utils/tool-summarizer.js';

const SOURCE_NAME: SessionSource = 'antigravity';
const SUMMARY_STATE_KEYS = ['antigravityUnifiedStateSync.trajectorySummaries', 'unifiedStateSync.trajectorySummaries'];
const BRAIN_ARTIFACT_BASE_FILES = ['task.md', 'implementation_plan.md', 'walkthrough.md'];
const UUIDISH_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const UUIDISH_ANYWHERE_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;
const RPC_TIMEOUT_MS = 1500;
const LAUNCH_POLL_INTERVAL_MS_DEFAULT = 500;
const LAUNCH_TIMEOUT_MS_DEFAULT = 25_000;

function envOverrideMs(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function getLaunchPollIntervalMs(): number {
  return envOverrideMs('CONTINUES_LAUNCH_POLL_INTERVAL_MS', LAUNCH_POLL_INTERVAL_MS_DEFAULT);
}

function getLaunchTimeoutMs(): number {
  return envOverrideMs('CONTINUES_LAUNCH_TIMEOUT_MS', LAUNCH_TIMEOUT_MS_DEFAULT);
}

interface SqlitePreparedStatement {
  get(...params: unknown[]): unknown | undefined;
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabase {
  prepare(sql: string): SqlitePreparedStatement;
  close(): void;
}

interface StateSummary {
  id: string;
  title?: string;
  cwd?: string;
  createdAt?: Date;
  updatedAt?: Date;
  stepCount?: number;
}

interface LiveSummary extends StateSummary {
  model?: string;
}

interface AntigravityRecord {
  id: string;
  conversationPath?: string;
  cliConversationPath?: string;
  brainDir?: string;
  legacyPath?: string;
  state?: StateSummary;
  live?: LiveSummary;
}

interface CliDbStep {
  idx: number;
  stepType: number;
  payload?: Uint8Array;
  metadata?: Uint8Array;
  taskDetails?: Uint8Array;
  renderInfo?: Uint8Array;
}

interface AntigravityEntry {
  type: string;
  timestamp: string;
  content: string;
}

interface RpcConnection {
  port: number;
  csrfToken: string;
}

interface ProcessRecord {
  pid?: string;
  commandLine: string;
}

interface RpcStepExtraction {
  messages: ConversationMessage[];
  toolSummaries: ReturnType<SummaryCollector['getSummaries']>;
  filesModified: string[];
  pendingTasks: string[];
  sessionNotes?: SessionNotes;
}

interface ProtoVarint {
  value: number;
  offset: number;
}

interface ProtoLengthDelimited {
  bytes: Uint8Array;
  offset: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function expandHome(value: string): string {
  if (value === '~') return homeDir();
  if (value.startsWith(`~${path.sep}`)) return path.join(homeDir(), value.slice(2));
  return value;
}

function getAntigravityRoot(): string {
  const explicit = process.env.ANTIGRAVITY_HOME?.trim();
  if (explicit) return expandHome(explicit);

  const configuredHome = process.env.GEMINI_CLI_HOME || homeDir();
  if (path.basename(configuredHome) === 'antigravity') return configuredHome;
  return path.join(configuredHome, '.gemini', 'antigravity');
}

function getAntigravityCliRoot(): string {
  const explicit = process.env.ANTIGRAVITY_CLI_HOME?.trim();
  if (explicit) return expandHome(explicit);

  const configuredHome = process.env.GEMINI_CLI_HOME || homeDir();
  if (path.basename(configuredHome) === 'antigravity-cli') return configuredHome;
  return path.join(configuredHome, '.gemini', 'antigravity-cli');
}

function getConversationsDir(): string {
  return path.join(getAntigravityRoot(), 'conversations');
}

function getBrainDir(): string {
  return path.join(getAntigravityRoot(), 'brain');
}

function getCliBrainDir(): string {
  return path.join(getAntigravityCliRoot(), 'brain');
}

function getCliConversationsDir(): string {
  return path.join(getAntigravityCliRoot(), 'conversations');
}

function getCodeTrackerDir(): string {
  return path.join(getAntigravityRoot(), 'code_tracker');
}

function getStateDbPaths(): string[] {
  const explicit = process.env.ANTIGRAVITY_STATE_DB?.trim();
  if (explicit) return [expandHome(explicit)];

  if (process.platform === 'darwin') {
    return [
      path.join(homeDir(), 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb'),
    ];
  }

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(homeDir(), 'AppData', 'Roaming');
    return [path.join(appData, 'Antigravity', 'User', 'globalStorage', 'state.vscdb')];
  }

  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(homeDir(), '.config');
  return [path.join(xdgConfig, 'Antigravity', 'User', 'globalStorage', 'state.vscdb')];
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readDirSafe(dirPath: string): Promise<fs.Dirent[]> {
  try {
    return await fsp.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    logger.debug('antigravity: failed to read directory', dirPath, err);
    return [];
  }
}

async function statSafe(filePath: string): Promise<fs.Stats | undefined> {
  try {
    return await fsp.stat(filePath);
  } catch (err) {
    logger.debug('antigravity: failed to stat path', filePath, err);
    return undefined;
  }
}

function validDate(value: Date | undefined): Date | undefined {
  return value && !Number.isNaN(value.getTime()) ? value : undefined;
}

function parseTimestamp(value: string | undefined, fallback?: Date): Date | undefined {
  if (!value) return fallback;
  return validDate(new Date(value)) ?? fallback;
}

function dateFromEpoch(value: number | undefined): Date | undefined {
  if (!value || !Number.isFinite(value)) return undefined;
  const millis = value < 10_000_000_000 ? value * 1000 : value;
  return validDate(new Date(millis));
}

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (isNonEmptyString(value)) return value.trim();
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  }
  return undefined;
}

function firstNumber(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (isNonEmptyString(value)) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function recordAt(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = record[key];
  return isRecord(value) ? value : {};
}

function stringifyPreview(value: unknown, maxLength = 160): string | undefined {
  if (isNonEmptyString(value)) return truncate(value.replace(/\s+/gu, ' ').trim(), maxLength);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return undefined;

  try {
    return truncate(JSON.stringify(value).replace(/\s+/gu, ' ').trim(), maxLength);
  } catch (err) {
    logger.debug('antigravity: failed to stringify preview value', err);
    return undefined;
  }
}

function decodeFileUri(uri: string): string | undefined {
  try {
    const url = new URL(uri);
    if (url.protocol !== 'file:') return undefined;
    const pathname = decodeURIComponent(url.pathname);
    if (process.platform === 'win32' && /^\/[A-Za-z]:/u.test(pathname)) return pathname.slice(1);
    return pathname;
  } catch {
    return undefined;
  }
}

function normalizeCwd(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.startsWith('file://')) return decodeFileUri(value);
  return value;
}

function trimAtControlCharacter(value: string): string {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) < 32) return value.slice(0, index);
  }
  return value;
}

function addRecord(records: Map<string, AntigravityRecord>, id: string, patch: Partial<AntigravityRecord>): void {
  if (!id) return;
  const existing = records.get(id) ?? { id };
  records.set(id, { ...existing, ...patch, id });
}

async function discoverConversationRecords(records: Map<string, AntigravityRecord>): Promise<void> {
  const conversationsDir = getConversationsDir();
  for (const entry of await readDirSafe(conversationsDir)) {
    if (!entry.isFile() || !entry.name.endsWith('.pb')) continue;
    const id = path.basename(entry.name, '.pb');
    addRecord(records, id, { conversationPath: path.join(conversationsDir, entry.name) });
  }
}

async function discoverCliConversationRecords(records: Map<string, AntigravityRecord>): Promise<void> {
  const conversationsDir = getCliConversationsDir();
  for (const entry of await readDirSafe(conversationsDir)) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    const id = path.basename(entry.name, '.db');
    if (!UUIDISH_RE.test(id)) continue;
    addRecord(records, id, { cliConversationPath: path.join(conversationsDir, entry.name) });
  }
}

async function findBrainArtifactPath(brainDir: string, baseName: string): Promise<string | undefined> {
  const entries = await readDirSafe(brainDir);
  const exact = entries.find((entry) => entry.isFile() && entry.name === baseName);
  if (exact) return path.join(brainDir, exact.name);

  const candidates = entries
    .filter((entry) => entry.isFile() && entry.name.startsWith(`${baseName}.resolved`))
    .map((entry) => path.join(brainDir, entry.name));
  if (candidates.length === 0) return undefined;

  const withStats = await Promise.all(
    candidates.map(async (candidate) => ({ candidate, stats: await statSafe(candidate) })),
  );
  return withStats
    .filter((item): item is { candidate: string; stats: fs.Stats } => item.stats !== undefined)
    .sort((left, right) => right.stats.mtimeMs - left.stats.mtimeMs)[0]?.candidate;
}

async function hasBrainArtifacts(dirPath: string): Promise<boolean> {
  for (const fileName of BRAIN_ARTIFACT_BASE_FILES) {
    if (await findBrainArtifactPath(dirPath, fileName)) return true;
  }
  return false;
}

async function discoverBrainRecords(records: Map<string, AntigravityRecord>): Promise<void> {
  for (const brainDir of [getBrainDir(), getCliBrainDir()]) {
    for (const entry of await readDirSafe(brainDir)) {
      if (!entry.isDirectory()) continue;
      const dirPath = path.join(brainDir, entry.name);
      if (!UUIDISH_RE.test(entry.name) && !(await hasBrainArtifacts(dirPath))) continue;
      addRecord(records, entry.name, { brainDir: dirPath });
    }
  }
}

function stripBinaryPrefix(line: string): string | null {
  const idx = line.indexOf('{');
  if (idx === -1) return null;
  return line.slice(idx);
}

function parseLegacyLine(line: string): AntigravityEntry | null {
  if (!line) return null;
  const json = stripBinaryPrefix(line);
  if (!json) return null;

  try {
    const obj: unknown = JSON.parse(json);
    if (isRecord(obj) && isNonEmptyString(obj.type) && typeof obj.content === 'string') {
      return {
        type: obj.type,
        timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : '',
        content: obj.content,
      };
    }
  } catch {
    return null;
  }

  return null;
}

async function parseLegacySessionFile(filePath: string): Promise<AntigravityEntry[]> {
  try {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({
      input: stream,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    const entries: AntigravityEntry[] = [];
    for await (const line of rl) {
      const entry = parseLegacyLine(line);
      if (entry) entries.push(entry);
    }
    return entries;
  } catch (err) {
    logger.debug('antigravity: failed to read legacy session file', filePath, err);
    return [];
  }
}

async function findLegacySessionFiles(): Promise<string[]> {
  const codeTrackerDir = getCodeTrackerDir();
  const pendingDirs = [codeTrackerDir];
  const files: string[] = [];

  while (pendingDirs.length > 0) {
    const dirPath = pendingDirs.pop()!;
    for (const entry of await readDirSafe(dirPath)) {
      const entryPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        pendingDirs.push(entryPath);
      } else if (entry.isFile() && (entry.name.endsWith('.json') || entry.name.endsWith('.jsonl'))) {
        files.push(entryPath);
      }
    }
  }

  return files;
}

async function discoverLegacyRecords(records: Map<string, AntigravityRecord>): Promise<void> {
  const codeTrackerDir = getCodeTrackerDir();
  for (const filePath of await findLegacySessionFiles()) {
    const entries = await parseLegacySessionFile(filePath);
    if (!entries.some((entry) => entry.type === 'user' || entry.type === 'assistant')) continue;
    const ext = path.extname(filePath);
    // Use the code_tracker-relative path (separators → ':') so two legacy
    // sessions whose basenames collide across subdirectories don't merge in
    // addRecord. Falls back to basename for any file outside code_tracker/.
    const relative = path.relative(codeTrackerDir, filePath);
    const idBase =
      relative && !relative.startsWith('..')
        ? relative.slice(0, -ext.length).replace(/[\\/]/gu, ':')
        : path.basename(filePath, ext);
    addRecord(records, `legacy:${idBase}`, { legacyPath: filePath });
  }
}

function openDb(dbPath: string): { db: SqliteDatabase; close: () => void } | null {
  try {
    const require = createRequire(import.meta.url);
    const sqliteModule = require('node:sqlite') as {
      DatabaseSync: new (database: string, options?: { open?: boolean; readOnly?: boolean }) => SqliteDatabase;
    };
    const db = new sqliteModule.DatabaseSync(dbPath, { open: true, readOnly: true });
    return { db, close: () => db.close() };
  } catch (err) {
    logger.debug('antigravity: failed to open state database', dbPath, err);
    return null;
  }
}

function immutableSqliteUri(dbPath: string): string {
  const url = pathToFileURL(dbPath);
  url.searchParams.set('mode', 'ro');
  url.searchParams.set('immutable', '1');
  return url.toString();
}

function openCliConversationDb(dbPath: string): { db: SqliteDatabase; close: () => void } | null {
  try {
    const require = createRequire(import.meta.url);
    const sqliteModule = require('node:sqlite') as {
      DatabaseSync: new (database: string, options?: { open?: boolean; readOnly?: boolean }) => SqliteDatabase;
    };
    const db = new sqliteModule.DatabaseSync(immutableSqliteUri(dbPath), { open: true, readOnly: true });
    return { db, close: () => db.close() };
  } catch (err) {
    logger.debug('antigravity: failed to open cli conversation database', dbPath, err);
    return null;
  }
}

function readStateValue(dbPath: string, key: string): string | undefined {
  const handle = openDb(dbPath);
  if (!handle) return undefined;

  try {
    const row = handle.db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key);
    if (!isRecord(row)) return undefined;
    const value = row.value;
    if (typeof value === 'string') return value;
    if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
    return value == null ? undefined : String(value);
  } catch (err) {
    logger.debug('antigravity: failed to read state key', key, err);
    return undefined;
  } finally {
    handle.close();
  }
}

function base64ToBytes(value: string | undefined): Uint8Array | undefined {
  if (!value) return undefined;
  try {
    return Uint8Array.from(Buffer.from(value.trim(), 'base64'));
  } catch {
    return undefined;
  }
}

function bytesToUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function readVarint(buf: Uint8Array, offset: number): ProtoVarint | null {
  let value = 0;
  let shift = 0;
  let cursor = offset;

  while (cursor < buf.length) {
    const byte = buf[cursor];
    cursor += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value, offset: cursor };
    shift += 7;
    if (shift > 53) return null;
  }

  return null;
}

function readLengthDelimited(buf: Uint8Array, offset: number): ProtoLengthDelimited | null {
  const lenResult = readVarint(buf, offset);
  if (!lenResult) return null;
  const start = lenResult.offset;
  const end = start + lenResult.value;
  if (end > buf.length) return null;
  return { bytes: buf.subarray(start, end), offset: end };
}

function skipField(buf: Uint8Array, offset: number, wireType: number): { offset: number } | null {
  if (wireType === 0) {
    const value = readVarint(buf, offset);
    return value ? { offset: value.offset } : null;
  }
  if (wireType === 1) {
    const end = offset + 8;
    return end <= buf.length ? { offset: end } : null;
  }
  if (wireType === 2) {
    const value = readLengthDelimited(buf, offset);
    return value ? { offset: value.offset } : null;
  }
  if (wireType === 5) {
    const end = offset + 4;
    return end <= buf.length ? { offset: end } : null;
  }
  return null;
}

function parseTimestampMessage(bytes: Uint8Array): number | undefined {
  let seconds: number | undefined;
  let nanos = 0;
  let offset = 0;

  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    if (!tag) return undefined;
    offset = tag.offset;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x7;

    if (wireType === 0) {
      const value = readVarint(bytes, offset);
      if (!value) return undefined;
      offset = value.offset;
      if (fieldNumber === 1) seconds = value.value;
      if (fieldNumber === 2) nanos = value.value;
      continue;
    }

    const skipped = skipField(bytes, offset, wireType);
    if (!skipped) return undefined;
    offset = skipped.offset;
  }

  if (!seconds || seconds < 946_684_800 || seconds > 4_102_444_800) return undefined;
  return Math.round(seconds * 1000 + Math.min(nanos, 999_999_999) / 1_000_000);
}

function findTimestampInProto(bytes: Uint8Array, maxDepth: number, depth = 0): number | undefined {
  const direct = parseTimestampMessage(bytes);
  if (direct) return direct;
  if (depth >= maxDepth) return undefined;

  let offset = 0;
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    if (!tag) return undefined;
    offset = tag.offset;
    const wireType = tag.value & 0x7;

    if (wireType !== 2) {
      const skipped = skipField(bytes, offset, wireType);
      if (!skipped) return undefined;
      offset = skipped.offset;
      continue;
    }

    const nested = readLengthDelimited(bytes, offset);
    if (!nested) return undefined;
    offset = nested.offset;
    const timestamp = findTimestampInProto(nested.bytes, maxDepth, depth + 1);
    if (timestamp) return timestamp;
  }

  return undefined;
}

function* iterUtf8StringsInProto(bytes: Uint8Array, maxDepth: number, depth = 0): Generator<string> {
  if (depth > maxDepth) return;

  let offset = 0;
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    if (!tag) return;
    offset = tag.offset;
    const wireType = tag.value & 0x7;

    if (wireType !== 2) {
      const skipped = skipField(bytes, offset, wireType);
      if (!skipped) return;
      offset = skipped.offset;
      continue;
    }

    const value = readLengthDelimited(bytes, offset);
    if (!value) return;
    offset = value.offset;

    const text = bytesToUtf8(value.bytes);
    if (text) yield text;
    yield* iterUtf8StringsInProto(value.bytes, maxDepth, depth + 1);
  }
}

function extractFolderFromSummaryProto(bytes: Uint8Array): string | undefined {
  for (const text of iterUtf8StringsInProto(bytes, 6)) {
    const match = text.match(/#?file:\/\/[^\s"]+/u);
    if (!match) continue;
    const rawUri = match[0].startsWith('#') ? match[0].slice(1) : match[0];
    const uri = trimAtControlCharacter(rawUri);
    const folder = decodeFileUri(uri);
    if (folder) return folder;
  }
  return undefined;
}

function extractStateSummaryFromProto(id: string, bytes: Uint8Array): StateSummary {
  let title: string | undefined;
  let primaryCount = 0;
  let secondaryCount = 0;
  const timestamps: number[] = [];
  let offset = 0;

  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    if (!tag) break;
    offset = tag.offset;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x7;

    if (wireType === 0) {
      const value = readVarint(bytes, offset);
      if (!value) break;
      offset = value.offset;
      if (fieldNumber === 2) primaryCount = value.value;
      if (fieldNumber === 16) secondaryCount = value.value;
      continue;
    }

    if (wireType === 2) {
      const value = readLengthDelimited(bytes, offset);
      if (!value) break;
      offset = value.offset;

      if (fieldNumber === 1 && !title) {
        const text = bytesToUtf8(value.bytes);
        if (text?.trim()) title = text.trim();
        continue;
      }

      if (fieldNumber === 3 || fieldNumber === 7 || fieldNumber === 10 || fieldNumber === 15) {
        const timestamp =
          fieldNumber === 15
            ? findTimestampInProto(value.bytes, 2)
            : (parseTimestampMessage(value.bytes) ?? findTimestampInProto(value.bytes, 1));
        if (timestamp) timestamps.push(timestamp);
      }
      continue;
    }

    const skipped = skipField(bytes, offset, wireType);
    if (!skipped) break;
    offset = skipped.offset;
  }

  const uniqueTimestamps = Array.from(new Set(timestamps)).sort((a, b) => a - b);
  const cwd = extractFolderFromSummaryProto(bytes);
  return {
    id,
    ...(title ? { title } : {}),
    ...(cwd ? { cwd } : {}),
    ...(uniqueTimestamps[0] ? { createdAt: new Date(uniqueTimestamps[0]) } : {}),
    ...(uniqueTimestamps.at(-1) ? { updatedAt: new Date(uniqueTimestamps.at(-1)!) } : {}),
    ...(Math.max(primaryCount, secondaryCount) > 0 ? { stepCount: Math.max(primaryCount, secondaryCount) } : {}),
  };
}

function parseStateSummaryMap(value: string): Map<string, StateSummary> {
  const outerBytes = base64ToBytes(value);
  const summaries = new Map<string, StateSummary>();
  if (!outerBytes) return summaries;

  let offset = 0;
  while (offset < outerBytes.length) {
    const tag = readVarint(outerBytes, offset);
    if (!tag) break;
    offset = tag.offset;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x7;

    if (fieldNumber !== 1 || wireType !== 2) {
      const skipped = skipField(outerBytes, offset, wireType);
      if (!skipped) break;
      offset = skipped.offset;
      continue;
    }

    const entry = readLengthDelimited(outerBytes, offset);
    if (!entry) break;
    offset = entry.offset;

    let sessionId: string | undefined;
    let summaryBase64: string | undefined;
    let entryOffset = 0;
    while (entryOffset < entry.bytes.length) {
      const entryTag = readVarint(entry.bytes, entryOffset);
      if (!entryTag) break;
      entryOffset = entryTag.offset;
      const entryField = entryTag.value >>> 3;
      const entryWire = entryTag.value & 0x7;

      if (entryField === 1 && entryWire === 2) {
        const key = readLengthDelimited(entry.bytes, entryOffset);
        if (!key) break;
        entryOffset = key.offset;
        sessionId = bytesToUtf8(key.bytes);
        continue;
      }

      if (entryField === 2 && entryWire === 2) {
        const stateValue = readLengthDelimited(entry.bytes, entryOffset);
        if (!stateValue) break;
        entryOffset = stateValue.offset;

        let valueOffset = 0;
        while (valueOffset < stateValue.bytes.length) {
          const valueTag = readVarint(stateValue.bytes, valueOffset);
          if (!valueTag) break;
          valueOffset = valueTag.offset;
          const valueField = valueTag.value >>> 3;
          const valueWire = valueTag.value & 0x7;

          if (valueField === 1 && valueWire === 2) {
            const summaryValue = readLengthDelimited(stateValue.bytes, valueOffset);
            if (!summaryValue) break;
            valueOffset = summaryValue.offset;
            summaryBase64 = bytesToUtf8(summaryValue.bytes);
            break;
          }

          const skipped = skipField(stateValue.bytes, valueOffset, valueWire);
          if (!skipped) break;
          valueOffset = skipped.offset;
        }
        continue;
      }

      const skipped = skipField(entry.bytes, entryOffset, entryWire);
      if (!skipped) break;
      entryOffset = skipped.offset;
    }

    if (!sessionId || !summaryBase64) continue;
    const summaryBytes = base64ToBytes(summaryBase64);
    if (!summaryBytes) continue;
    summaries.set(sessionId, extractStateSummaryFromProto(sessionId, summaryBytes));
  }

  return summaries;
}

function loadStateSummaries(): Map<string, StateSummary> {
  const combined = new Map<string, StateSummary>();

  for (const dbPath of getStateDbPaths()) {
    if (!fs.existsSync(dbPath)) continue;
    for (const key of SUMMARY_STATE_KEYS) {
      const value = readStateValue(dbPath, key);
      if (!value) continue;
      for (const [id, summary] of parseStateSummaryMap(value)) {
        combined.set(id, summary);
      }
      if (combined.size > 0) break;
    }
  }

  return combined;
}

async function loadCliLastConversationCwds(): Promise<Map<string, string>> {
  const filePath = path.join(getAntigravityCliRoot(), 'cache', 'last_conversations.json');
  try {
    const parsed: unknown = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    if (!isRecord(parsed)) return new Map();
    const byId = new Map<string, string>();
    for (const [cwd, id] of Object.entries(parsed)) {
      if (isNonEmptyString(cwd) && isNonEmptyString(id)) byId.set(id, cwd);
    }
    return byId;
  } catch (err) {
    logger.debug('antigravity: failed to read cli last conversations cache', filePath, err);
    return new Map();
  }
}

function dbBlob(value: unknown): Uint8Array | undefined {
  return value instanceof Uint8Array ? value : undefined;
}

function decodeProtoStrings(bytes: Uint8Array, depth = 0): string[] | null {
  const out: string[] = [];
  let i = 0;

  while (i < bytes.length) {
    let tag = 0;
    let shift = 0;
    while (i < bytes.length) {
      const b = bytes[i++];
      tag |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
      if (shift > 35) return null;
    }

    const wireType = tag & 7;
    const fieldNumber = tag >>> 3;
    if (fieldNumber === 0 || i > bytes.length) return null;

    if (wireType === 0) {
      while (i < bytes.length && (bytes[i++] & 0x80) !== 0) {
        // skip varint
      }
    } else if (wireType === 1) {
      i += 8;
    } else if (wireType === 5) {
      i += 4;
    } else if (wireType === 2) {
      let len = 0;
      let lenShift = 0;
      while (i < bytes.length) {
        const b = bytes[i++];
        len |= (b & 0x7f) << lenShift;
        if (!(b & 0x80)) break;
        lenShift += 7;
        if (lenShift > 35) return null;
      }
      if (len < 0 || i + len > bytes.length) return null;
      const sub = bytes.subarray(i, i + len);
      i += len;

      const nested = depth < 6 ? decodeProtoStrings(sub, depth + 1) : null;
      if (nested && nested.length > 0) {
        out.push(...nested);
      } else if (sub.length >= 4) {
        const str = Buffer.from(sub).toString('utf8');
        if (!str.includes('\ufffd')) out.push(str);
      }
    } else {
      return null;
    }
  }

  return out;
}

function textLooksUseful(value: string): boolean {
  if (value.length < 8) return false;
  if (UUIDISH_RE.test(value.replace(/^\$/u, ''))) return false;
  if (UUIDISH_ANYWHERE_RE.test(value)) return false;
  if (value.includes('sessionID')) return false;
  if (value.startsWith('<SKILL>') || value.startsWith('<USER_REQUEST>')) return false;
  if (/^agent_misalignment_/iu.test(value)) return false;
  if (/^call_\d+$/u.test(value)) return false;
  if (/\b(command|execute_url|read_url|mcp)\(\*\)/u.test(value)) return false;
  if (/^(sessionID|trajectory_id|model_enum|toolAction|toolSummary|CommandLine|Cwd|DirectoryPath)$/u.test(value)) {
    return false;
  }
  if (/^[A-Za-z_]+\(.\)$/u.test(value)) return false;
  if (/^[A-Za-z0-9_+=/:-]{8,}$/u.test(value) && !value.includes(' ')) return false;
  if (value.charCodeAt(0) < 0x20) return false;
  return /[A-Za-z][A-Za-z]/u.test(value);
}

function extractPrintableStrings(bytes: Uint8Array): string[] {
  const raw = Buffer.from(bytes).toString('latin1');
  return Array.from(raw.matchAll(/[ -~]{4,}/gu), (match) => match[0].trim()).filter(Boolean);
}

function rawStringsFromStep(step: CliDbStep): string[] {
  const chunks = [step.payload, step.metadata, step.taskDetails, step.renderInfo].filter(
    (value): value is Uint8Array => value !== undefined,
  );
  const strings: string[] = [];
  for (const chunk of chunks) {
    const decoded = decodeProtoStrings(chunk);
    if (decoded && decoded.length > 0) {
      strings.push(...decoded);
    } else {
      strings.push(...Array.from(iterUtf8StringsInProto(chunk, 4)));
      strings.push(...extractPrintableStrings(chunk));
    }
  }
  return strings;
}

function stringsFromStep(step: CliDbStep): string[] {
  return Array.from(
    new Set(
      rawStringsFromStep(step)
        .map((value) => value.replace(/\s+/gu, ' ').trim())
        .filter(textLooksUseful),
    ),
  );
}

function parseJsonObjects(strings: string[]): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  for (const value of strings) {
    const starts = [...value.matchAll(/\{/gu)].map((match) => match.index).filter((index) => index !== undefined);
    for (const start of starts) {
      const candidate = value.slice(start);
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (isRecord(parsed)) objects.push(parsed);
      } catch {
        // Ignore non-JSON protobuf strings.
      }
    }
  }
  return objects;
}

function cleanCliMessageText(value: string): string {
  const botMarker = value.indexOf('2(bot-');
  const trimmed = (botMarker >= 0 ? value.slice(0, botMarker) : value).trim();
  const leadingSentence = trimmed.match(/[A-Z][\s\S]+/u)?.[0] ?? trimmed;
  return leadingSentence.replace(/[`'"]?$/u, '').trim();
}

function chooseCliText(strings: string[], preferred?: (value: string) => boolean): string | undefined {
  const candidates = strings
    .map(cleanCliMessageText)
    .filter(
      (value) =>
        textLooksUseful(value) &&
        !value.startsWith('{') &&
        !value.startsWith('[') &&
        !value.startsWith('file://') &&
        !value.includes('":"') &&
        !value.includes('","') &&
        !/^[A-Za-z]:\\Users\\[^\\]+\\\.gemini\\/iu.test(value),
    );
  const preferredMatch = preferred ? candidates.find(preferred) : undefined;
  return preferredMatch ?? candidates.sort((left, right) => right.length - left.length)[0];
}

function extractCliCwdFromStrings(strings: string[]): string | undefined {
  for (const text of strings) {
    const uriMatch = text.match(/file:\/\/[^\s"')]+/u)?.[0];
    if (uriMatch) {
      const cwd = decodeFileUri(uriMatch);
      if (cwd) return path.dirname(cwd);
    }
    if (text.startsWith('/') && text.includes(path.sep)) return text.replace(/0$/u, '');
  }
  return undefined;
}

function readCliSteps(dbPath: string, limit?: number): CliDbStep[] {
  const handle = openCliConversationDb(dbPath);
  if (!handle) return [];

  try {
    const rows =
      typeof limit === 'number'
        ? handle.db
            .prepare(
              'SELECT idx, step_type, metadata, task_details, render_info, step_payload FROM steps ORDER BY idx ASC LIMIT ?',
            )
            .all(limit)
        : handle.db
            .prepare(
              'SELECT idx, step_type, metadata, task_details, render_info, step_payload FROM steps ORDER BY idx ASC',
            )
            .all();
    return rows.flatMap((row): CliDbStep[] => {
      if (!isRecord(row) || typeof row.idx !== 'number' || typeof row.step_type !== 'number') return [];
      return [
        {
          idx: row.idx,
          stepType: row.step_type,
          payload: dbBlob(row.step_payload),
          metadata: dbBlob(row.metadata),
          taskDetails: dbBlob(row.task_details),
          renderInfo: dbBlob(row.render_info),
        },
      ];
    });
  } catch (err) {
    logger.debug('antigravity: failed to read cli conversation steps', dbPath, err);
    return [];
  } finally {
    handle.close();
  }
}

function readCliDiscoverySummary(dbPath: string, limit = 40): { steps: CliDbStep[]; stepCount?: number } {
  const handle = openCliConversationDb(dbPath);
  if (!handle) return { steps: [] };

  try {
    const countRow = handle.db.prepare('SELECT COUNT(*) AS count FROM steps').get();
    const stepCount = isRecord(countRow) && typeof countRow.count === 'number' ? countRow.count : undefined;
    const rows = handle.db
      .prepare(
        'SELECT idx, step_type, metadata, task_details, render_info, step_payload FROM steps ORDER BY idx ASC LIMIT ?',
      )
      .all(limit);
    const steps = rows.flatMap((row): CliDbStep[] => {
      if (!isRecord(row) || typeof row.idx !== 'number' || typeof row.step_type !== 'number') return [];
      return [
        {
          idx: row.idx,
          stepType: row.step_type,
          payload: dbBlob(row.step_payload),
          metadata: dbBlob(row.metadata),
          taskDetails: dbBlob(row.task_details),
          renderInfo: dbBlob(row.render_info),
        },
      ];
    });
    return { steps, stepCount };
  } catch (err) {
    logger.debug('antigravity: failed to read cli discovery summary', dbPath, err);
    return { steps: [] };
  } finally {
    handle.close();
  }
}

function titleFromCliSteps(steps: CliDbStep[]): string | undefined {
  for (const stepType of [23, 14]) {
    for (const step of steps) {
      if (step.stepType !== stepType) continue;
      const strings = stringsFromStep(step);
      const title = chooseCliText(strings, (value) => value.length <= 120 && !value.includes('\n'));
      if (title) return title;
    }
  }
  for (const step of steps) {
    const text = chooseCliText(stringsFromStep(step));
    if (text) return text;
  }
  return undefined;
}

function summarizeCliToolPayload(
  toolName: string,
  payload: Record<string, unknown>,
  collector: SummaryCollector,
): void {
  if (toolName === 'run_command') {
    const command = firstString(payload, ['CommandLine', 'commandLine', 'command', 'cmd']);
    if (!command) return;
    const output = firstString(payload, ['Output', 'output', 'stdout', 'stderr', 'result']);
    const cwd = firstString(payload, ['Cwd', 'cwd']);
    collector.add(toolName, shellSummary(command, output), {
      data: {
        category: 'shell',
        command,
        ...(cwd ? { cwd } : {}),
        ...(output ? { stdoutTail: output.slice(-500) } : {}),
      },
    });
    return;
  }

  const filePath = extractFilePath(payload);
  if (filePath) {
    const isWrite = /write|edit|patch|replace|create/iu.test(toolName);
    collector.add(toolName, fileSummary(isWrite ? 'edit' : 'read', filePath), {
      data: { category: isWrite ? 'edit' : 'read', filePath },
      filePath,
      isWrite,
    });
    return;
  }

  const directory = firstString(payload, ['DirectoryPath', 'directoryPath', 'path']);
  if (directory) {
    collector.add(toolName, mcpSummary(toolName, directory), {
      data: { category: 'glob', pattern: directory },
    });
    return;
  }

  summarizeGenericTool(toolName, payload, undefined, collector);
}

function readLengthDelimitedFieldMap(bytes: Uint8Array): Map<number, Uint8Array[]> {
  const fields = new Map<number, Uint8Array[]>();
  let offset = 0;
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    if (!tag) break;
    offset = tag.offset;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x7;
    if (wireType !== 2) {
      const skipped = skipField(bytes, offset, wireType);
      if (!skipped) break;
      offset = skipped.offset;
      continue;
    }
    const value = readLengthDelimited(bytes, offset);
    if (!value) break;
    offset = value.offset;
    const list = fields.get(fieldNumber) ?? [];
    list.push(value.bytes);
    fields.set(fieldNumber, list);
  }
  return fields;
}

function extractFromCliDbSteps(steps: CliDbStep[], config: VerbosityConfig, fallbackDate: Date): RpcStepExtraction {
  const messages: ConversationMessage[] = [];
  const collector = new SummaryCollector(config);
  const pendingTasks: string[] = [];
  const reasoning: string[] = [];
  let compactSummary: string | undefined;
  let pendingToolCalls: ToolCall[] = [];

  for (const step of steps) {
    const rawStrings = rawStringsFromStep(step);
    const strings = Array.from(
      new Set(rawStrings.map((value) => value.replace(/\s+/gu, ' ').trim()).filter(textLooksUseful)),
    );
    const objects = parseJsonObjects(rawStrings);
    const timestamp = fallbackDate;

    const topFields = step.payload ? readLengthDelimitedFieldMap(step.payload) : undefined;

    if (step.stepType === 23) {
      // Native compaction step: payload field 30 = CompactionStep {5: "<summary>…</summary>"}.
      const compaction = topFields?.get(30)?.[0];
      if (compaction) {
        const inner = readLengthDelimitedFieldMap(compaction);
        const raw = inner.get(5)?.[0];
        const text = raw ? bytesToUtf8(raw)?.trim() : undefined;
        if (text) {
          const match = text.match(/^<summary>\s*([\s\S]*?)\s*<\/summary>\s*$/u);
          compactSummary = (match ? match[1] : text).trim() || compactSummary;
        }
      }
      continue;
    }

    if (step.stepType === 14) {
      let structuredText: string | undefined;
      if (topFields?.has(19)) {
        const inner = readLengthDelimitedFieldMap(topFields.get(19)![0]);
        const raw = inner.get(2)?.[0];
        if (raw) structuredText = bytesToUtf8(raw)?.trim() || undefined;
      }
      const text = structuredText ?? chooseCliText(strings);
      if (text) {
        if (/^\[Imported conversation summary\]\s*/i.test(text)) {
          compactSummary = text.replace(/^\[Imported conversation summary\]\s*/i, '');
        } else {
          messages.push({ role: 'user', content: text, timestamp });
          pendingToolCalls = [];
        }
      }
    } else if (step.stepType === 15) {
      let structuredText: string | undefined;
      const stepToolCalls: ToolCall[] = [];
      if (topFields?.has(20)) {
        const planner = readLengthDelimitedFieldMap(topFields.get(20)![0]);
        const rawText = planner.get(1)?.[0];
        if (rawText) structuredText = bytesToUtf8(rawText)?.trim() || undefined;
        const rawThinking = planner.get(3)?.[0];
        if (rawThinking) {
          const thinkingText = bytesToUtf8(rawThinking)?.trim();
          if (thinkingText && reasoning.length < 10) {
            reasoning.push(thinkingText);
          }
        }
        for (const rawTool of planner.get(7) ?? []) {
          const tcFields = readLengthDelimitedFieldMap(rawTool);
          const id = tcFields.get(1)?.[0] ? bytesToUtf8(tcFields.get(1)![0])?.trim() : undefined;
          const name = tcFields.get(2)?.[0] ? bytesToUtf8(tcFields.get(2)![0])?.trim() : undefined;
          const argsStr = tcFields.get(3)?.[0] ? bytesToUtf8(tcFields.get(3)![0]) : undefined;
          if (!name) continue;
          const parsedArgs = argsStr ? parseToolArguments(argsStr) : undefined;
          stepToolCalls.push({
            name,
            ...(id ? { id } : {}),
            ...(parsedArgs ? { arguments: parsedArgs } : {}),
          });
          if (parsedArgs) {
            summarizeCliToolPayload(name, parsedArgs, collector);
          } else {
            collector.add(name, mcpSummary(name, (argsStr ?? '').slice(0, 80)));
          }
        }
      }
      const text =
        structuredText ?? chooseCliText(strings, (value) => /^(I|I'll|I will|Done|The|We|Node|Here|Let)/u.test(value));
      if (text || stepToolCalls.length > 0) {
        messages.push({
          role: 'assistant',
          content: text ?? '',
          timestamp,
          ...(stepToolCalls.length > 0 ? { toolCalls: stepToolCalls } : {}),
        });
        pendingToolCalls = [...stepToolCalls];
      }
    } else if (step.stepType === 132 && topFields?.has(140)) {
      const generic = readLengthDelimitedFieldMap(topFields.get(140)![0]);
      const resultWrapper = generic.get(2)?.[0];
      if (resultWrapper) {
        const resultInner = readLengthDelimitedFieldMap(resultWrapper);
        const resultBytes = resultInner.get(1)?.[0];
        const resultText = resultBytes ? bytesToUtf8(resultBytes) : undefined;
        // Result field 2 carries a linkage entry {1: key, 2: callId} written by
        // continues/session-migrate style producers; match by id when present.
        let linkedCallId: string | undefined;
        const linkageRaw = resultInner.get(2)?.[0];
        if (linkageRaw) {
          const linkage = readLengthDelimitedFieldMap(linkageRaw);
          const linked = linkage.get(2)?.[0];
          if (linked) linkedCallId = bytesToUtf8(linked)?.trim() || undefined;
        }
        let targetCall: ToolCall | undefined;
        if (linkedCallId) {
          const matchIndex = pendingToolCalls.findIndex((c) => c.id === linkedCallId);
          if (matchIndex >= 0) targetCall = pendingToolCalls.splice(matchIndex, 1)[0];
        }
        targetCall ??= pendingToolCalls.shift();
        if (targetCall && resultText !== undefined) {
          targetCall.result = resultText;
        }
      }
      continue;
    }

    for (const payload of objects) {
      if (Array.isArray(payload.steps)) {
        for (const item of payload.steps) {
          if (isRecord(item) && typeof item.title === 'string') {
            const status = typeof item.status === 'string' ? item.status : '';
            if (status !== 'done' && status !== 'skipped') {
              pendingTasks.push(item.title);
            }
          }
        }
        continue;
      }

      const serverName = firstString(payload, ['ServerName']);
      const mcpTool = firstString(payload, ['ToolName']);
      if (serverName && mcpTool) {
        collector.add(
          'mcp',
          mcpSummary(`${serverName}/${mcpTool}`, JSON.stringify(payload.Arguments ?? {}).slice(0, 80)),
        );
        continue;
      }

      const isWritePayload =
        payload.Replacement !== undefined ||
        payload.Edits !== undefined ||
        payload.Content !== undefined ||
        payload.Overwrite !== undefined;
      const toolName =
        firstString(payload, ['toolName', 'name']) ??
        (firstString(payload, ['CommandLine', 'commandLine', 'command', 'cmd']) ? 'run_command' : undefined) ??
        (extractFilePath(payload) ? (isWritePayload ? 'edit_file' : 'view_file') : undefined) ??
        strings.find((value) => /^[a-z_]+$/u.test(value));
      if (toolName) summarizeCliToolPayload(toolName, payload, collector);
    }
  }

  const dedupedTasks = [...new Set(pendingTasks)].slice(0, 20);

  return {
    messages,
    filesModified: collector.getFilesModified(),
    toolSummaries: collector.getSummaries(),
    pendingTasks: dedupedTasks,
    sessionNotes: {
      ...(reasoning.length > 0 ? { reasoning } : {}),
      compactSummary:
        compactSummary ?? 'Extracted from Antigravity CLI conversation SQLite using protobuf wire decoding.',
    },
  };
}

async function discoverStateRecords(records: Map<string, AntigravityRecord>): Promise<void> {
  for (const [id, state] of loadStateSummaries()) {
    addRecord(records, id, { state });
  }
}

function parseLiveSummary(id: string, raw: unknown): LiveSummary | null {
  if (!isRecord(raw)) return null;
  const workspace = Array.isArray(raw.workspaces) && isRecord(raw.workspaces[0]) ? raw.workspaces[0] : {};
  const cwd =
    normalizeCwd(firstString(workspace, ['workspaceFolderAbsoluteUri', 'workspaceFolderUri', 'uri', 'path'])) ??
    normalizeCwd(firstString(raw, ['cwd', 'folder', 'workspaceFolderAbsoluteUri', 'workspaceFolderUri']));
  const createdAt = parseTimestamp(firstString(raw, ['createdTime', 'createdAt', 'creationTime']));
  const updatedAt = parseTimestamp(firstString(raw, ['lastModifiedTime', 'updatedAt', 'lastUpdatedAt']));
  const rawModel = firstString(raw, ['lastGeneratorModelUid', 'model', 'modelUid']);

  return {
    id,
    ...(firstString(raw, ['summary', 'title', 'name'])
      ? { title: firstString(raw, ['summary', 'title', 'name']) }
      : {}),
    ...(cwd ? { cwd } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(firstNumber(raw, ['stepCount', 'bubbleCount', 'messageCount'])
      ? {
          stepCount: firstNumber(raw, ['stepCount', 'bubbleCount', 'messageCount']),
        }
      : {}),
    ...(rawModel ? { model: normalizeModelName(rawModel) } : {}),
  };
}

function parseLiveSummaryResponse(response: unknown): Map<string, LiveSummary> {
  const summaries = new Map<string, LiveSummary>();
  if (!isRecord(response)) return summaries;
  const rawSummaries = response.trajectorySummaries ?? response.cascadeTrajectories ?? response.trajectories;

  if (Array.isArray(rawSummaries)) {
    for (const item of rawSummaries) {
      if (!isRecord(item)) continue;
      const id = firstString(item, ['cascadeId', 'composerId', 'id', 'trajectoryId']);
      if (!id) continue;
      const parsed = parseLiveSummary(id, item);
      if (parsed) summaries.set(id, parsed);
    }
    return summaries;
  }

  if (isRecord(rawSummaries)) {
    for (const [id, summary] of Object.entries(rawSummaries)) {
      const parsed = parseLiveSummary(id, summary);
      if (parsed) summaries.set(id, parsed);
    }
  }

  return summaries;
}

function parsePortFlag(commandLine: string, flag: string): number | undefined {
  const value = commandLine.match(new RegExp(`--${flag}\\s+(\\d+)`, 'u'))?.[1];
  if (!value) return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port > 0 ? port : undefined;
}

function parseFallbackPort(commandLine: string): number | undefined {
  const explicit =
    parsePortFlag(commandLine, 'server_port') ??
    parsePortFlag(commandLine, 'api_server_port') ??
    parsePortFlag(commandLine, 'extension_server_port');
  return explicit;
}

function isAntigravityLanguageServer(commandLine: string): boolean {
  return commandLine.includes('language_server_') && commandLine.includes('--app_data_dir antigravity');
}

function parseRpcConnectionFromCommand(commandLine: string, listeningPorts: number[]): RpcConnection | null {
  if (!isAntigravityLanguageServer(commandLine)) return null;
  const csrfToken = commandLine.match(/--csrf_token\s+(\S+)/u)?.[1];
  const preferredPort = parsePortFlag(commandLine, 'server_port');
  const port =
    preferredPort && listeningPorts.includes(preferredPort)
      ? preferredPort
      : (listeningPorts[0] ?? parseFallbackPort(commandLine));
  if (!csrfToken || !port) return null;
  return { port, csrfToken };
}

function runExecFile(
  file: string,
  args: string[],
  options: childProcess.ExecFileOptionsWithStringEncoding,
): Promise<{ stdout: string }> {
  const execFile = (childProcess as { execFile?: typeof childProcess.execFile }).execFile;
  if (typeof execFile !== 'function') {
    return Promise.reject(new Error('child_process.execFile is unavailable'));
  }

  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout });
    });
  });
}

async function getProcessRecords(): Promise<ProcessRecord[]> {
  try {
    const command =
      process.platform === 'win32'
        ? {
            file: 'powershell',
            args: [
              '-NoProfile',
              '-Command',
              'Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine',
            ],
          }
        : { file: 'ps', args: ['-axo', 'pid=,command='] };
    const { stdout } = await runExecFile(command.file, command.args, {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 10 * 1024 * 1024,
    });
    if (process.platform === 'win32') {
      return stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((commandLine) => ({ commandLine }));
    }

    return stdout.split('\n').flatMap((line): ProcessRecord[] => {
      const match = line.match(/^\s*(\d+)\s+(.+)$/u);
      return match ? [{ pid: match[1], commandLine: match[2].trim() }] : [];
    });
  } catch (err) {
    logger.debug('antigravity: failed to inspect running language server', err);
    return [];
  }
}

async function getListeningPorts(pid: string | undefined): Promise<number[]> {
  if (!pid || process.platform === 'win32') return [];

  try {
    const { stdout } = await runExecFile('lsof', ['-i', 'TCP', '-P', '-n', '-a', '-p', pid], {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return stdout
      .split('\n')
      .flatMap((line): number[] => {
        const match = line.match(/TCP\s+(?:127\.0\.0\.1|localhost|\*):(\d+)\s+\(LISTEN\)/u);
        if (!match) return [];
        const port = Number(match[1]);
        return Number.isInteger(port) && port > 0 ? [port] : [];
      })
      .sort((left, right) => left - right);
  } catch (err) {
    logger.debug('antigravity: failed to inspect language server ports', err);
    return [];
  }
}

async function findRpcConnection(): Promise<RpcConnection | null> {
  if (process.env.ANTIGRAVITY_DISABLE_RPC === '1') return null;

  // Filter by the cheap command-line predicate first so we only spawn
  // `lsof` for genuine Antigravity language-server candidates. Without this,
  // normal indexing on machines where Antigravity is not running would
  // shell out once per process listed by `ps` (hundreds of invocations).
  const candidates = (await getProcessRecords()).filter((record) => isAntigravityLanguageServer(record.commandLine));
  for (const processRecord of candidates) {
    const listeningPorts = await getListeningPorts(processRecord.pid);
    const connection = parseRpcConnectionFromCommand(processRecord.commandLine, listeningPorts);
    if (connection) return connection;
  }
  return null;
}

function callRpc(connection: RpcConnection, method: string, payload: Record<string, unknown>): Promise<unknown | null> {
  const body = JSON.stringify(payload);

  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port: connection.port,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        method: 'POST',
        rejectUnauthorized: false,
        timeout: RPC_TIMEOUT_MS,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-codeium-csrf-token': connection.csrfToken,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let receivedBytes = 0;
        const MAX_RPC_RESPONSE_BYTES = 32 * 1024 * 1024;
        let aborted = false;
        res.on('data', (chunk: Buffer) => {
          if (aborted) return;
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_RPC_RESPONSE_BYTES) {
            aborted = true;
            logger.debug('antigravity: RPC response exceeded cap', method, receivedBytes);
            req.destroy();
            resolve(null);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (aborted) return;
          try {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve(text ? JSON.parse(text) : null);
          } catch (err) {
            logger.debug('antigravity: failed to parse RPC response', method, err);
            resolve(null);
          }
        });
      },
    );

    req.on('error', (err) => {
      logger.debug('antigravity: RPC request failed', method, err);
      resolve(null);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.end(body);
  });
}

async function discoverLiveRecords(records: Map<string, AntigravityRecord>): Promise<void> {
  const connection = await findRpcConnection();
  if (!connection) return;
  const response = await callRpc(connection, 'GetAllCascadeTrajectories', {});
  for (const [id, live] of parseLiveSummaryResponse(response)) {
    addRecord(records, id, { live });
  }
}

function normalizeModelName(model: string): string {
  return model
    .replace(/^MODEL_/u, '')
    .replace(/_/gu, '-')
    .toLowerCase();
}

function recordPreferredTitle(record: AntigravityRecord): string | undefined {
  return record.live?.title ?? record.state?.title;
}

async function readArtifact(filePath: string): Promise<string | undefined> {
  try {
    const text = await fsp.readFile(filePath, 'utf8');
    return text.trim();
  } catch (err) {
    logger.debug('antigravity: failed to read artifact', filePath, err);
    return undefined;
  }
}

function firstMarkdownHeading(markdown: string): string | undefined {
  for (const line of markdown.split('\n')) {
    const heading = line.match(/^#{1,6}\s+(.+)$/u)?.[1]?.trim();
    if (heading) return heading;
  }
  return undefined;
}

async function titleFromBrain(brainDir: string | undefined): Promise<string | undefined> {
  if (!brainDir) return undefined;
  for (const artifact of BRAIN_ARTIFACT_BASE_FILES) {
    const artifactPath = await findBrainArtifactPath(brainDir, artifact);
    if (!artifactPath) continue;
    const text = await readArtifact(artifactPath);
    if (!text) continue;
    return firstMarkdownHeading(text) ?? cleanSummary(text, 80);
  }
  return undefined;
}

async function inferCwdFromBrain(brainDir: string | undefined): Promise<string | undefined> {
  if (!brainDir) return undefined;
  for (const artifact of BRAIN_ARTIFACT_BASE_FILES) {
    const artifactPath = await findBrainArtifactPath(brainDir, artifact);
    if (!artifactPath) continue;
    const text = await readArtifact(artifactPath);
    if (!text) continue;
    const fileUri = text.match(/file:\/\/[^\s)\]'"`]+/u)?.[0];
    const cwd = fileUri ? decodeFileUri(fileUri) : undefined;
    if (cwd) return cwd;
  }
  return undefined;
}

async function pathStats(paths: string[]): Promise<{ bytes: number; createdAt?: Date; updatedAt?: Date }> {
  let bytes = 0;
  const createdTimes: number[] = [];
  const updatedTimes: number[] = [];

  for (const filePath of paths) {
    const stats = await statSafe(filePath);
    if (!stats) continue;
    bytes += stats.size;
    createdTimes.push(stats.birthtimeMs || stats.ctimeMs || stats.mtimeMs);
    updatedTimes.push(stats.mtimeMs);
  }

  return {
    bytes,
    ...(createdTimes.length > 0 ? { createdAt: new Date(Math.min(...createdTimes)) } : {}),
    ...(updatedTimes.length > 0 ? { updatedAt: new Date(Math.max(...updatedTimes)) } : {}),
  };
}

async function brainArtifactPaths(brainDir: string | undefined): Promise<string[]> {
  if (!brainDir) return [];
  const files: string[] = [];
  for (const fileName of BRAIN_ARTIFACT_BASE_FILES) {
    const filePath = await findBrainArtifactPath(brainDir, fileName);
    if (filePath) files.push(filePath);
  }
  return files;
}

async function buildSessionFromRecord(record: AntigravityRecord): Promise<UnifiedSession | null> {
  if (record.legacyPath) return buildLegacySession(record.legacyPath, record.id);

  // Skip metadata-only records that have no concrete backing path; downstream
  // inspect/extract paths fs.statSync the originalPath, which would crash if
  // we emit a fallback to the (directory-only) antigravity root.
  if (!record.conversationPath && !record.cliConversationPath && !record.brainDir) return null;

  const artifactPaths = await brainArtifactPaths(record.brainDir);
  const stats = await pathStats(
    [record.conversationPath, record.cliConversationPath, ...artifactPaths].filter(isNonEmptyString),
  );
  const cliDiscovery = record.cliConversationPath ? readCliDiscoverySummary(record.cliConversationPath, 40) : undefined;
  const cliSteps = cliDiscovery?.steps ?? [];
  const cliCwds = record.cliConversationPath ? await loadCliLastConversationCwds() : new Map<string, string>();
  const cliStrings = cliSteps.flatMap(stringsFromStep);
  const cliCwd = cliCwds.get(record.id) ?? extractCliCwdFromStrings(cliStrings);
  const title = recordPreferredTitle(record) ?? (await titleFromBrain(record.brainDir)) ?? titleFromCliSteps(cliSteps);
  const cwd = record.live?.cwd ?? record.state?.cwd ?? (await inferCwdFromBrain(record.brainDir)) ?? cliCwd ?? '';
  const createdAt =
    record.live?.createdAt ?? record.state?.createdAt ?? stats.createdAt ?? stats.updatedAt ?? new Date(0);
  const updatedAt = record.live?.updatedAt ?? record.state?.updatedAt ?? stats.updatedAt ?? createdAt;
  const summary = cleanSummary(title ?? `Antigravity conversation ${record.id.slice(0, 8)}`, 80);
  const originalPath = record.cliConversationPath ?? record.conversationPath ?? record.brainDir ?? getAntigravityRoot();

  return {
    id: record.id,
    source: SOURCE_NAME,
    cwd,
    repo: extractRepoFromCwd(cwd),
    lines: record.live?.stepCount ?? record.state?.stepCount ?? cliDiscovery?.stepCount ?? artifactPaths.length,
    bytes: stats.bytes,
    createdAt,
    updatedAt,
    originalPath,
    summary,
    ...(record.live?.model ? { model: record.live.model } : {}),
  };
}

async function buildLegacySession(filePath: string, prefixedId?: string): Promise<UnifiedSession | null> {
  const entries = await parseLegacySessionFile(filePath);
  const relevant = entries.filter((entry) => entry.type === 'user' || entry.type === 'assistant');
  if (relevant.length === 0) return null;

  const fileStats = await statSafe(filePath);
  const mtime = fileStats?.mtime ?? new Date();
  const ext = path.extname(filePath);
  const id = prefixedId ?? `legacy:${path.basename(filePath, ext)}`;
  const firstUser = relevant.find((entry) => entry.type === 'user');
  const createdAt = parseTimestamp(relevant[0].timestamp, mtime) ?? mtime;
  const updatedAt = parseTimestamp(relevant.at(-1)?.timestamp, mtime) ?? mtime;

  return {
    id,
    source: SOURCE_NAME,
    cwd: '',
    repo: 'antigravity',
    lines: relevant.length,
    bytes: fileStats?.size ?? 0,
    createdAt,
    updatedAt,
    originalPath: filePath,
    summary: firstUser ? cleanSummary(firstUser.content, 80) : `Antigravity legacy session ${id}`,
  };
}

async function discoverRecords(): Promise<Map<string, AntigravityRecord>> {
  const records = new Map<string, AntigravityRecord>();
  await discoverConversationRecords(records);
  await discoverCliConversationRecords(records);
  await discoverBrainRecords(records);
  await discoverStateRecords(records);
  await discoverLiveRecords(records);
  await discoverLegacyRecords(records);
  return records;
}

export async function parseAntigravitySessions(): Promise<UnifiedSession[]> {
  const records = await discoverRecords();
  const sessions: UnifiedSession[] = [];

  for (const record of records.values()) {
    const session = await buildSessionFromRecord(record);
    if (session) sessions.push(session);
  }

  return sessions.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

async function readLegacyMessages(filePath: string, fallbackDate: Date): Promise<ConversationMessage[]> {
  const entries = await parseLegacySessionFile(filePath);
  const messages: ConversationMessage[] = [];

  for (const entry of entries) {
    if (entry.type !== 'user' && entry.type !== 'assistant') continue;
    messages.push({
      role: entry.type,
      content: entry.content,
      timestamp: parseTimestamp(entry.timestamp, fallbackDate),
    });
  }

  return messages;
}

function extractSessionId(session: UnifiedSession): string {
  return session.id.startsWith('legacy:') ? session.id.slice('legacy:'.length) : session.id;
}

async function resolveBrainDirForSession(session: UnifiedSession): Promise<string | undefined> {
  const id = extractSessionId(session);
  const direct = path.join(getBrainDir(), id);
  if (await exists(direct)) return direct;
  const cliDirect = path.join(getCliBrainDir(), id);
  if (await exists(cliDirect)) return cliDirect;
  const maybeRecordDir = path.dirname(session.originalPath);
  if (path.basename(maybeRecordDir) === id && (await hasBrainArtifacts(maybeRecordDir))) return maybeRecordDir;
  return undefined;
}

function taskFromMarkdown(markdown: string): string | undefined {
  const heading = firstMarkdownHeading(markdown);
  if (heading) return heading;
  return cleanSummary(markdown, 100);
}

function pendingTasksFromMarkdown(markdown: string): string[] {
  const tasks: string[] = [];
  for (const line of markdown.split('\n')) {
    const match = line.match(/^\s*[-*]\s+\[(?: |todo|pending|in_progress)\]\s+(.+)$/iu);
    if (match?.[1]) tasks.push(match[1].trim());
  }
  return tasks;
}

async function readOfflineArtifacts(brainDir: string | undefined): Promise<{
  messages: ConversationMessage[];
  pendingTasks: string[];
  compactSummary?: string;
}> {
  if (!brainDir) {
    return {
      messages: [],
      pendingTasks: [],
      compactSummary:
        'Antigravity stores the persisted transcript in conversation .pb files. Start Antigravity to extract full live steps; offline handoff artifacts were not available for this session.',
    };
  }

  const messages: ConversationMessage[] = [];
  const pendingTasks: string[] = [];
  const compactParts: string[] = [];
  const taskPath = await findBrainArtifactPath(brainDir, 'task.md');
  const planPath = await findBrainArtifactPath(brainDir, 'implementation_plan.md');
  const walkthroughPath = await findBrainArtifactPath(brainDir, 'walkthrough.md');
  const task = taskPath ? await readArtifact(taskPath) : undefined;
  const plan = planPath ? await readArtifact(planPath) : undefined;
  const walkthrough = walkthroughPath ? await readArtifact(walkthroughPath) : undefined;

  if (task) {
    messages.push({ role: 'user', content: taskFromMarkdown(task) ?? task });
    pendingTasks.push(...pendingTasksFromMarkdown(task));
    compactParts.push(`Task artifact: ${cleanSummary(task, 180)}`);
  }
  if (plan) {
    messages.push({ role: 'assistant', content: `Implementation plan:\n\n${plan}` });
    pendingTasks.push(...pendingTasksFromMarkdown(plan));
    compactParts.push('implementation_plan.md is available in the Antigravity brain folder.');
  }
  if (walkthrough) {
    messages.push({ role: 'assistant', content: `Walkthrough:\n\n${walkthrough}` });
    pendingTasks.push(...pendingTasksFromMarkdown(walkthrough));
    compactParts.push('walkthrough.md is available in the Antigravity brain folder.');
  }

  return {
    messages,
    pendingTasks: Array.from(new Set(pendingTasks)),
    compactSummary:
      compactParts.length > 0
        ? `${compactParts.join(' ')} Full raw transcript extraction requires the running Antigravity language server.`
        : 'Full raw transcript extraction requires the running Antigravity language server.',
  };
}

function parsePromptMessages(raw: unknown): ConversationMessage[] {
  if (!Array.isArray(raw)) return [];
  const messages: ConversationMessage[] = [];

  for (const item of raw) {
    if (!isRecord(item)) continue;
    const prompt = firstString(item, ['prompt', 'content', 'text']);
    if (!prompt) continue;
    const source = firstString(item, ['source', 'role']) ?? '';
    const role: ConversationMessage['role'] =
      source === 'CHAT_MESSAGE_SOURCE_USER' || source === 'user'
        ? 'user'
        : source === 'CHAT_MESSAGE_SOURCE_SYSTEM' || source === 'system'
          ? 'system'
          : 'assistant';
    messages.push({ role, content: prompt });
  }

  return messages;
}

function getTailMessagesFromTrajectory(
  trajectory: Record<string, unknown>,
  stepMessages: ConversationMessage[],
): ConversationMessage[] {
  const metadata = Array.isArray(trajectory.generatorMetadata) ? trajectory.generatorMetadata : [];
  let prompts: unknown[] | undefined;

  for (let index = metadata.length - 1; index >= 0; index -= 1) {
    const item = metadata[index];
    if (!isRecord(item)) continue;
    const chatModel = recordAt(item, 'chatModel');
    const messagePrompts = chatModel.messagePrompts;
    if (Array.isArray(messagePrompts) && messagePrompts.length > 0) {
      prompts = messagePrompts;
      break;
    }
  }

  if (!prompts) return [];
  const promptMessages = parsePromptMessages(prompts);
  const lastUser = [...stepMessages]
    .reverse()
    .find((message) => message.role === 'user' && message.content.length > 20);
  if (!lastUser) return [];
  const needle = lastUser.content.slice(0, 50);
  let matchIndex = -1;
  for (let index = promptMessages.length - 1; index >= 0; index -= 1) {
    const message = promptMessages[index];
    if (message.role === 'user' && message.content.includes(needle)) {
      matchIndex = index;
      break;
    }
  }
  if (matchIndex < 0 || matchIndex >= promptMessages.length - 1) return [];
  return promptMessages.slice(matchIndex + 1);
}

function parseToolArguments(raw: unknown): Record<string, unknown> | undefined {
  if (isRecord(raw)) return raw;
  if (isNonEmptyString(raw)) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) return parsed;
    } catch {
      return { value: raw };
    }
  }
  return undefined;
}

function extractTextItems(items: unknown): string {
  if (!Array.isArray(items)) return '';
  return items
    .map((item) => {
      if (!isRecord(item)) return '';
      return firstString(item, ['text', 'content', 'prompt']) ?? '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function extractFilePath(record: Record<string, unknown>): string | undefined {
  const direct = firstString(record, ['filePath', 'file_path', 'path', 'absolutePath', 'workspacePath']);
  if (direct) return normalizeCwd(direct) ?? direct;

  for (const value of Object.values(record)) {
    if (isRecord(value)) {
      const nested = extractFilePath(value);
      if (nested) return nested;
    }
  }

  return undefined;
}

function summarizeGenericTool(
  toolName: string,
  input: unknown,
  result: unknown,
  collector: SummaryCollector,
  isError = false,
): void {
  const params = stringifyPreview(input, 100);
  const resultPreview = stringifyPreview(result, 100);
  collector.add(toolName, mcpSummary(toolName, params ?? '', resultPreview), {
    data: {
      category: 'mcp',
      toolName,
      ...(params ? { params } : {}),
      ...(resultPreview ? { result: resultPreview } : {}),
    },
    isError,
  });
}

function summarizeToolStep(type: string, stepData: Record<string, unknown>, collector: SummaryCollector): void {
  if (type === 'CORTEX_STEP_TYPE_RUN_COMMAND') {
    const command = firstString(stepData, ['command', 'commandLine', 'cmd']);
    if (!command) return;
    const output = firstString(stepData, ['output', 'stdout', 'stderr', 'result']);
    collector.add('run_command', shellSummary(command, output), {
      data: { category: 'shell', command, ...(output ? { stdoutTail: output.slice(-500) } : {}) },
    });
    return;
  }

  if (type === 'CORTEX_STEP_TYPE_VIEW_FILE') {
    const filePath = extractFilePath(stepData);
    if (!filePath) return;
    collector.add('view_file', fileSummary('read', filePath), {
      data: { category: 'read', filePath },
    });
    return;
  }

  const toolName =
    firstString(stepData, ['toolName', 'name', 'displayName']) ?? type.replace(/^CORTEX_STEP_TYPE_/u, '').toLowerCase();
  const input = stepData.input ?? stepData.args ?? stepData.arguments;
  const result = stepData.output ?? stepData.result ?? stepData.error;
  const filePath = extractFilePath(stepData);
  const patch = firstString(stepData, ['patch', 'diff', 'textDiff']);

  if (filePath && /write|edit|patch|replace|create/iu.test(toolName)) {
    const diffStats = patch ? countDiffStats(patch) : undefined;
    collector.add(toolName, fileSummary(patch ? 'edit' : 'write', filePath, diffStats), {
      data: {
        category: patch ? 'edit' : 'write',
        filePath,
        ...(patch ? { diff: patch.slice(0, 2000), diffStats } : {}),
      },
      filePath,
      isWrite: true,
      isError: isNonEmptyString(stepData.error),
    });
    return;
  }

  summarizeGenericTool(toolName, input, result, collector, isNonEmptyString(stepData.error));
}

function parseStepTimestamp(step: Record<string, unknown>, fallback: Date): Date {
  const meta = recordAt(step, 'metadata');
  return (
    parseTimestamp(firstString(step, ['createdTime', 'timestamp', 'startTime'])) ??
    parseTimestamp(firstString(meta, ['createdTime', 'timestamp', 'startTime'])) ??
    dateFromEpoch(firstNumber(step, ['createdAt', 'timeCreated'])) ??
    fallback
  );
}

function extractPlannerMessage(
  step: Record<string, unknown>,
  timestamp: Date,
  sessionNotes: SessionNotes,
): ConversationMessage | null {
  const plannerResponse = recordAt(step, 'plannerResponse');
  if (Object.keys(plannerResponse).length === 0) return null;

  const thinking = firstString(plannerResponse, ['thinking', 'thought', 'reasoning']);
  if (thinking) {
    sessionNotes.reasoning ??= [];
    if (sessionNotes.reasoning.length < 10) sessionNotes.reasoning.push(thinking);
  }

  const content = firstString(plannerResponse, ['modifiedResponse', 'response', 'textContent', 'content', 'text']);
  const toolCalls: NonNullable<ConversationMessage['toolCalls']> = [];
  const rawToolCalls = plannerResponse.toolCalls;
  if (Array.isArray(rawToolCalls)) {
    for (const toolCall of rawToolCalls) {
      if (!isRecord(toolCall)) continue;
      const name = firstString(toolCall, ['name', 'toolName']);
      if (!name) continue;
      const args = parseToolArguments(toolCall.argumentsJson ?? toolCall.arguments ?? toolCall.args);
      toolCalls.push({
        name,
        ...(firstString(toolCall, ['id', 'callId']) ? { id: firstString(toolCall, ['id', 'callId']) } : {}),
        ...(args ? { arguments: args } : {}),
      });
    }
  }

  if (!content && toolCalls.length === 0) return null;
  return {
    role: 'assistant',
    content: content ?? `[tool calls: ${toolCalls.map((toolCall) => toolCall.name).join(', ')}]`,
    timestamp,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

function extractUserMessage(step: Record<string, unknown>, timestamp: Date): ConversationMessage | null {
  const userInput = recordAt(step, 'userInput');
  const askUserQuestion = recordAt(step, 'askUserQuestion');
  const source = Object.keys(userInput).length > 0 ? userInput : askUserQuestion;
  const text =
    firstString(source, ['userResponse', 'question', 'text', 'content', 'prompt']) || extractTextItems(source.items);
  return text ? { role: 'user', content: text, timestamp } : null;
}

function stepDataForType(type: string, step: Record<string, unknown>): Record<string, unknown> {
  switch (type) {
    case 'CORTEX_STEP_TYPE_RUN_COMMAND':
      return recordAt(step, 'runCommand');
    case 'CORTEX_STEP_TYPE_COMMAND_STATUS':
      return recordAt(step, 'commandStatus');
    case 'CORTEX_STEP_TYPE_VIEW_FILE':
      return recordAt(step, 'viewFile');
    case 'CORTEX_STEP_TYPE_TOOL_EXECUTION':
      return recordAt(step, 'toolExecution');
    default:
      return step;
  }
}

function extractPendingFromText(text: string, limit: number): string[] {
  return pendingTasksFromMarkdown(text).slice(0, limit);
}

function extractFromSteps(steps: unknown[], config: VerbosityConfig, fallbackDate: Date): RpcStepExtraction {
  const messages: ConversationMessage[] = [];
  const collector = new SummaryCollector(config);
  const pendingTasks: string[] = [];
  const sessionNotes: SessionNotes = {};

  for (const rawStep of steps) {
    if (!isRecord(rawStep)) continue;
    const type = firstString(rawStep, ['type']) ?? '';
    const timestamp = parseStepTimestamp(rawStep, fallbackDate);

    if (type === 'CORTEX_STEP_TYPE_USER_INPUT' || type === 'CORTEX_STEP_TYPE_ASK_USER_QUESTION') {
      const message = extractUserMessage(rawStep, timestamp);
      if (message) messages.push(message);
      continue;
    }

    if (type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
      const message = extractPlannerMessage(rawStep, timestamp, sessionNotes);
      if (message) {
        messages.push(message);
        pendingTasks.push(...extractPendingFromText(message.content, config.pendingTasks.maxTasks));
      }
      continue;
    }

    if (
      type === 'CORTEX_STEP_TYPE_RUN_COMMAND' ||
      type === 'CORTEX_STEP_TYPE_COMMAND_STATUS' ||
      type === 'CORTEX_STEP_TYPE_VIEW_FILE' ||
      type === 'CORTEX_STEP_TYPE_TOOL_EXECUTION'
    ) {
      summarizeToolStep(type, stepDataForType(type, rawStep), collector);
    }
  }

  return {
    messages,
    filesModified: collector.getFilesModified(),
    toolSummaries: collector.getSummaries(),
    pendingTasks: Array.from(new Set(pendingTasks)).slice(0, config.pendingTasks.maxTasks),
    sessionNotes: Object.keys(sessionNotes).length > 0 ? sessionNotes : undefined,
  };
}

function extractStepsResponse(response: unknown): unknown[] {
  if (!isRecord(response)) return [];
  if (Array.isArray(response.steps)) return response.steps;
  const trajectory = recordAt(response, 'trajectory');
  if (Array.isArray(trajectory.steps)) return trajectory.steps;
  return [];
}

async function extractLiveContext(
  session: UnifiedSession,
  config: VerbosityConfig,
  preconnected?: RpcConnection,
): Promise<RpcStepExtraction | null> {
  const connection = preconnected ?? (await findRpcConnection());
  if (!connection) return null;

  const cascadeId = extractSessionId(session);
  const stepsResponse = await callRpc(connection, 'GetCascadeTrajectorySteps', { cascadeId });
  let steps = extractStepsResponse(stepsResponse);
  let trajectory: Record<string, unknown> | undefined;

  if (steps.length === 0) {
    const fallbackResponse = await callRpc(connection, 'GetCascadeTrajectory', { cascadeId });
    if (isRecord(fallbackResponse)) {
      trajectory = recordAt(fallbackResponse, 'trajectory');
      steps = extractStepsResponse(fallbackResponse);
    }
  } else {
    const trajectoryResponse = await callRpc(connection, 'GetCascadeTrajectory', { cascadeId });
    if (isRecord(trajectoryResponse)) trajectory = recordAt(trajectoryResponse, 'trajectory');
  }

  if (steps.length === 0) return null;
  const extracted = extractFromSteps(steps, config, session.updatedAt);
  if (trajectory) {
    const tail = getTailMessagesFromTrajectory(trajectory, extracted.messages);
    if (tail.length > 0) extracted.messages.push(...tail);
  }
  return extracted;
}

function liveHasContent(live: RpcStepExtraction): boolean {
  return (
    live.messages.length > 0 ||
    live.toolSummaries.length > 0 ||
    live.filesModified.length > 0 ||
    live.pendingTasks.length > 0 ||
    Boolean(live.sessionNotes)
  );
}

function buildLiveSessionContext(
  session: UnifiedSession,
  live: RpcStepExtraction,
  config: VerbosityConfig,
): SessionContext {
  const recentMessages = trimMessages(live.messages, config.recentMessages);
  const sessionNotes = live.sessionNotes;
  const markdown = generateHandoffMarkdown(
    session,
    recentMessages,
    live.filesModified,
    live.pendingTasks,
    live.toolSummaries,
    sessionNotes,
    config,
  );
  return {
    session,
    recentMessages,
    filesModified: live.filesModified,
    pendingTasks: live.pendingTasks,
    toolSummaries: live.toolSummaries,
    sessionNotes,
    markdown,
  };
}

function shouldAutoLaunchAntigravity(): boolean {
  // Test/CI escape hatch — also honored by findRpcConnection.
  if (process.env.ANTIGRAVITY_DISABLE_RPC === '1') return false;
  const explicit = process.env.CONTINUES_LAUNCH_ANTIGRAVITY?.trim();
  if (explicit === '0' || explicit === 'false' || explicit === 'no') return false;
  if (explicit === '1' || explicit === 'true' || explicit === 'yes') return true;
  // Default: only auto-launch in interactive terminals so piped/CI runs stay headless.
  return Boolean(process.stdout.isTTY);
}

function spawnAntigravity(): boolean {
  try {
    let child: childProcess.ChildProcess;
    if (process.platform === 'darwin') {
      child = childProcess.spawn('open', ['-a', 'Antigravity'], { detached: true, stdio: 'ignore' });
    } else if (process.platform === 'win32') {
      child = childProcess.spawn('cmd', ['/c', 'start', '', 'antigravity'], { detached: true, stdio: 'ignore' });
    } else {
      child = childProcess.spawn('antigravity', [], { detached: true, stdio: 'ignore' });
    }
    // node emits launch failures (e.g. ENOENT when the binary is missing) on
    // the async 'error' event, not synchronously. without this listener an
    // uncaught exception would crash the cli and skip the offline fallback.
    // mirrors the pattern used in src/utils/resume.ts.
    child.on('error', (err) => {
      logger.debug('antigravity: spawned IDE process error', err);
    });
    child.unref();
    return true;
  } catch (err) {
    logger.debug('antigravity: failed to spawn IDE', err);
    return false;
  }
}

async function pollForRpcConnection(timeoutMs: number, intervalMs: number): Promise<RpcConnection | null> {
  const deadline = Date.now() + timeoutMs;
  // Probe immediately — language_server may already be coming up from a prior launch.
  const initial = await findRpcConnection();
  if (initial) return initial;

  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, intervalMs);
    });
    const connection = await findRpcConnection();
    if (connection) return connection;
  }
  return null;
}

async function tryAutoLaunchAndConnect(): Promise<RpcConnection | null> {
  if (!shouldAutoLaunchAntigravity()) return null;

  // gate the spawn on rpc actually being offline. extractLiveContext returns
  // null both when (a) the language_server is down and (b) it's up but holds
  // no steps for this cascadeId (evicted trajectory). launching the ide can
  // only help case (a); in case (b) it would just bounce the user's dock for
  // nothing. skipping the spawn here lets us fall straight to the offline
  // brain-artifact path, which is what we want.
  const existing = await findRpcConnection();
  if (existing) return null;

  if (!spawnAntigravity()) {
    logger.warn('antigravity: could not launch Antigravity — falling back to offline brain artifacts.');
    return null;
  }

  // these progress messages are user-facing ux during a blocking operation
  // (up to 25s while the ide spins up) rather than diagnostic output, but we
  // still route them through the logger to honor the project convention. by
  // default the logger is silent, so casual users won't see anything; running
  // with --verbose surfaces the full launching/connected/timeout sequence.
  logger.warn(
    'antigravity: language server is offline — launching the IDE to read the encrypted transcript… ' +
      '(set CONTINUES_LAUNCH_ANTIGRAVITY=0 to skip)',
  );

  const timeoutMs = getLaunchTimeoutMs();
  const start = Date.now();
  const connection = await pollForRpcConnection(timeoutMs, getLaunchPollIntervalMs());
  const elapsed = ((Date.now() - start) / 1000).toFixed(1);

  if (connection) {
    logger.warn(`antigravity: language server connected in ${elapsed}s.`);
    return connection;
  }

  logger.warn(
    `antigravity: language server did not come online within ${timeoutMs / 1000}s — falling back to offline brain artifacts.`,
  );
  return null;
}

async function extractOfflineContext(session: UnifiedSession, config: VerbosityConfig): Promise<SessionContext> {
  const brainDir = await resolveBrainDirForSession(session);
  const artifacts = await readOfflineArtifacts(brainDir);
  const messages = trimMessages(artifacts.messages, config.recentMessages);
  const sessionNotes: SessionNotes = {
    compactSummary: artifacts.compactSummary,
  };
  const pendingTasks = artifacts.pendingTasks.slice(0, config.pendingTasks.maxTasks);
  const markdown = generateHandoffMarkdown(session, messages, [], pendingTasks, [], sessionNotes, config);

  return {
    session,
    recentMessages: messages,
    filesModified: [],
    pendingTasks,
    toolSummaries: [],
    sessionNotes,
    markdown,
  };
}

function extractCliDbContext(session: UnifiedSession, config: VerbosityConfig): SessionContext | null {
  if (!session.originalPath.endsWith('.db')) return null;
  const steps = readCliSteps(session.originalPath);
  if (steps.length === 0) return null;

  const extracted = extractFromCliDbSteps(steps, config, session.updatedAt);
  const recentMessages = trimMessages(extracted.messages, config.recentMessages);
  const markdown = generateHandoffMarkdown(
    session,
    recentMessages,
    extracted.filesModified,
    extracted.pendingTasks,
    extracted.toolSummaries,
    extracted.sessionNotes,
    config,
  );

  return {
    session,
    recentMessages,
    filesModified: extracted.filesModified,
    pendingTasks: extracted.pendingTasks,
    toolSummaries: extracted.toolSummaries,
    sessionNotes: extracted.sessionNotes,
    markdown,
  };
}

export async function extractAntigravityContext(
  session: UnifiedSession,
  config?: VerbosityConfig,
): Promise<SessionContext> {
  const resolvedConfig = config ?? getPreset('standard');

  if (session.id.startsWith('legacy:')) {
    const messages = await readLegacyMessages(session.originalPath, session.updatedAt);
    const recentMessages = trimMessages(messages, resolvedConfig.recentMessages);
    const markdown = generateHandoffMarkdown(session, recentMessages, [], [], [], undefined, resolvedConfig);
    return {
      session,
      recentMessages,
      filesModified: [],
      pendingTasks: [],
      toolSummaries: [],
      sessionNotes: undefined,
      markdown,
    };
  }

  const cliDbContext = extractCliDbContext(session, resolvedConfig);
  if (cliDbContext) return cliDbContext;

  const live = await extractLiveContext(session, resolvedConfig);
  if (live && liveHasContent(live)) {
    return buildLiveSessionContext(session, live, resolvedConfig);
  }

  // Antigravity stores conversation .pb files as encrypted blobs — only the
  // running language_server holds the decryption key. If it's offline, try to
  // launch the IDE in the foreground and aggressively poll for the RPC port to
  // come up so we can produce a real transcript instead of empty handoffs.
  const connection = await tryAutoLaunchAndConnect();
  if (connection) {
    const relaunched = await extractLiveContext(session, resolvedConfig, connection);
    if (relaunched && liveHasContent(relaunched)) {
      return buildLiveSessionContext(session, relaunched, resolvedConfig);
    }
  }

  return extractOfflineContext(session, resolvedConfig);
}
