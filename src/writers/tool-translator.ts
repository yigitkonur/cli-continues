import type { SessionSource, ToolCall } from '../types/index.js';

export type CanonicalToolKind = 'shell' | 'read' | 'write' | 'edit' | 'grep' | 'glob' | 'search' | 'fetch' | 'task';

interface NativeToolSpec {
  name: string;
  /** Primary argument key mapping from canonical keys to target CLI keys. */
  argKeys: Record<string, string>;
  /** Optional custom argument transformer for target-specific shapes (e.g. Freebuff `paths: string[]`). */
  transformArgs?: (args: Record<string, unknown>) => Record<string, unknown>;
}

const CANONICAL_BY_NAME: Readonly<Record<string, CanonicalToolKind>> = {
  // shell
  shell: 'shell',
  bash: 'shell',
  terminal: 'shell',
  exec: 'shell',
  exec_command: 'shell',
  shell_command: 'shell',
  run_command: 'shell',
  run_shell_command: 'shell',
  run_terminal_command: 'shell',
  process_start: 'shell',
  execute_process: 'shell',
  execute: 'shell',
  execute_command: 'shell',
  // read
  read: 'read',
  read_file: 'read',
  read_files: 'read',
  view: 'read',
  view_file: 'read',
  // write
  write: 'write',
  write_file: 'write',
  create: 'write',
  create_file: 'write',
  // edit
  edit: 'edit',
  edit_file: 'edit',
  apply_patch: 'edit',
  apply_diff: 'edit',
  patch: 'edit',
  replace: 'edit',
  replace_file_content: 'edit',
  str_replace: 'edit',
  search_replace: 'edit',
  // grep
  grep: 'grep',
  grep_search: 'grep',
  code_search: 'grep',
  codebase_search: 'grep',
  search_file_content: 'grep',
  search_files: 'grep',
  agentgrep: 'grep',
  // glob
  glob: 'glob',
  find: 'glob',
  find_files: 'glob',
  find_file_by_name: 'glob',
  file_search: 'glob',
  list_directory: 'glob',
  list_files: 'glob',
  list_dir: 'glob',
  find_by_name: 'glob',
  ls: 'glob',
  // search
  search: 'search',
  web_search: 'search',
  websearch: 'search',
  search_web: 'search',
  web_search_call: 'search',
  // fetch
  fetch: 'fetch',
  web_fetch: 'fetch',
  webfetch: 'fetch',
  read_url: 'fetch',
  read_url_content: 'fetch',
  open_url: 'fetch',
  execute_url: 'fetch',
  read_docs: 'fetch',
  // task
  task: 'task',
  agent: 'task',
  subagent: 'task',
  run_subagent: 'task',
  spawn_agents: 'task',
  invoke_subagent: 'task',
  spawn: 'task',
};

/** Aliases for each canonical argument key so source args can always be normalized cleanly. */
const CANONICAL_ARG_ALIASES: Readonly<Record<string, readonly string[]>> = {
  command: ['command', 'cmd', 'CommandLine', 'commandLine'],
  path: [
    'path',
    'file_path',
    'filePath',
    'Path',
    'FilePath',
    'TargetFile',
    'AbsolutePath',
    'SearchPath',
    'SearchDirectory',
    'DirectoryPath',
  ],
  paths: ['paths'],
  content: ['content', 'Content', 'CodeContent'],
  old_string: ['old_string', 'oldString', 'old_str', 'oldText', 'old_text', 'Target', 'target', 'TargetContent'],
  new_string: [
    'new_string',
    'newString',
    'new_str',
    'newText',
    'new_text',
    'Replacement',
    'replacement',
    'ReplacementContent',
  ],
  pattern: ['pattern', 'Pattern', 'query', 'Query'],
  query: ['query', 'Query', 'pattern'],
  url: ['url', 'Url', 'URL', 'libraryTitle'],
  prompt: ['prompt', 'Prompt', 'description', 'task'],
};

// Tool names/arg keys below are grounded in real session storage dumped from
// each CLI on a live machine (jcode ~/.jcode/sessions, codex ~/.codex/sessions,
// freebuff ~/.config/manicode, agentty ~/.agentty|~/.xibe/threads, devin
// sessions.db, mistral-vibe ~/.vibe/logs/session/unified, antigravity
// ~/.gemini/antigravity-cli/conversations). Kinds with no confident native
// equivalent are omitted so those calls pass through verbatim.
const TARGET_TOOL_SPECS: Partial<Record<SessionSource, Partial<Record<CanonicalToolKind, NativeToolSpec>>>> = {
  codex: {
    // Codex has no read/grep/glob tools — agents use shell_command for all of
    // them, so translate file inspection into the equivalent shell command.
    shell: { name: 'shell_command', argKeys: { command: 'command' } },
    read: {
      name: 'shell_command',
      argKeys: {},
      transformArgs: (args) => {
        const p = args.path;
        return { command: typeof p === 'string' && p ? `cat "${p}"` : 'cat' };
      },
    },
    grep: {
      name: 'shell_command',
      argKeys: {},
      transformArgs: (args) => {
        const parts = ['rg'];
        if (typeof args.pattern === 'string' && args.pattern) parts.push(JSON.stringify(args.pattern));
        if (typeof args.path === 'string' && args.path) parts.push(JSON.stringify(args.path));
        return { command: parts.join(' ') };
      },
    },
    glob: {
      name: 'shell_command',
      argKeys: {},
      transformArgs: (args) => {
        const parts = ['rg', '--files'];
        if (typeof args.pattern === 'string' && args.pattern) parts.push('-g', JSON.stringify(args.pattern));
        if (typeof args.path === 'string' && args.path) parts.push(JSON.stringify(args.path));
        return { command: parts.join(' ') };
      },
    },
    // Codex writes/edits go through the apply_patch custom tool; the codex
    // writer turns these args into a real patch payload.
    write: { name: 'apply_patch', argKeys: { path: 'path', content: 'content' } },
    edit: {
      name: 'apply_patch',
      argKeys: { path: 'path', old_string: 'old_string', new_string: 'new_string' },
    },
  },
  pi: {
    shell: { name: 'bash', argKeys: { command: 'command' } },
    read: { name: 'read', argKeys: { path: 'path' } },
    write: { name: 'write', argKeys: { path: 'path', content: 'content' } },
    // pi-rust edit tool requires `edits: [{oldText, newText}]` (top-level
    // oldText/newText is only a deprecated legacy fallback).
    edit: {
      name: 'edit',
      argKeys: { path: 'path' },
      transformArgs: (args) => {
        const { old_string, new_string, edits, ...rest } = args;
        const next: Record<string, unknown> = { ...rest };
        if (old_string !== undefined || new_string !== undefined) {
          next.edits = [
            {
              ...(old_string !== undefined ? { oldText: old_string } : {}),
              ...(new_string !== undefined ? { newText: new_string } : {}),
            },
          ];
        }
        return next;
      },
    },
    grep: { name: 'grep', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'find', argKeys: { pattern: 'pattern', path: 'path' } },
  },
  jcode: {
    shell: { name: 'bash', argKeys: { command: 'command' } },
    read: { name: 'read', argKeys: { path: 'file_path' } },
    write: { name: 'write', argKeys: { path: 'file_path', content: 'content' } },
    edit: {
      name: 'edit',
      argKeys: { path: 'file_path' },
      transformArgs: (args) => {
        const { old_string, new_string, edits, ...rest } = args;
        const next: Record<string, unknown> = { ...rest };
        if (old_string !== undefined || new_string !== undefined) {
          next.edits = [
            {
              ...(old_string !== undefined ? { old_string } : {}),
              ...(new_string !== undefined ? { new_string } : {}),
            },
          ];
        }
        return next;
      },
    },
    grep: { name: 'agentgrep', argKeys: { pattern: 'query', path: 'path' } },
    search: { name: 'websearch', argKeys: { query: 'query' } },
    fetch: { name: 'webfetch', argKeys: { url: 'url' } },
  },
  freebuff: {
    shell: { name: 'run_terminal_command', argKeys: { command: 'command' } },
    read: {
      name: 'read_files',
      argKeys: { path: 'path' },
      transformArgs: (args) => {
        const next = { ...args };
        if (typeof next.path === 'string' && next.path) {
          next.paths = [next.path];
          delete next.path;
        }
        return next;
      },
    },
    write: { name: 'write_file', argKeys: { path: 'path', content: 'content' } },
    edit: { name: 'str_replace', argKeys: { path: 'path', old_string: 'old_str', new_string: 'new_str' } },
    grep: { name: 'code_search', argKeys: { pattern: 'pattern', path: 'cwd' } },
    glob: { name: 'glob', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'web_search', argKeys: { query: 'query' } },
    fetch: { name: 'read_url', argKeys: { url: 'url' } },
  },
  antigravity: {
    shell: { name: 'run_command', argKeys: { command: 'CommandLine' } },
    read: { name: 'read_file', argKeys: { path: 'Path' } },
    write: { name: 'write_file', argKeys: { path: 'Path', content: 'Content' } },
    edit: { name: 'edit_file', argKeys: { path: 'Path', old_string: 'Target', new_string: 'Replacement' } },
    grep: { name: 'grep_search', argKeys: { pattern: 'Query', path: 'SearchPath' } },
    glob: { name: 'find_by_name', argKeys: { pattern: 'Pattern', path: 'SearchDirectory' } },
    search: { name: 'search_web', argKeys: { query: 'query' } },
    fetch: { name: 'read_url', argKeys: { url: 'Url' } },
    task: { name: 'invoke_subagent', argKeys: { prompt: 'Prompt' } },
  },
  opencode: {
    // opencode v2.x (anomalyco/opencode) tool names/keys from
    // packages/core/src/tool/plugin/*.ts
    shell: { name: 'shell', argKeys: { command: 'command' } },
    read: { name: 'read', argKeys: { path: 'path' } },
    write: { name: 'write', argKeys: { path: 'path', content: 'content' } },
    edit: {
      name: 'edit',
      argKeys: { path: 'path', old_string: 'oldString', new_string: 'newString' },
    },
    grep: { name: 'grep', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'glob', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'websearch', argKeys: { query: 'query' } },
    task: { name: 'subagent', argKeys: { prompt: 'prompt' } },
  },
  'mistral-vibe': {
    // Verified against ~/.vibe/logs/session/unified chunks.
    shell: { name: 'file_system.bash', argKeys: { command: 'command' } },
    read: { name: 'file_system.read_file', argKeys: { path: 'path' } },
    write: { name: 'file_system.write_file', argKeys: { path: 'path', content: 'content' } },
    edit: {
      name: 'file_system.edit',
      argKeys: { path: 'file_path', old_string: 'old_string', new_string: 'new_string' },
    },
    // vibe exposes web tools unnamespaced (WEB_SEARCH_TOOL_NAME/WEB_FETCH_TOOL_NAME
    // in app_server/web_tools); file_system has no grep/glob/task equivalent.
    search: { name: 'web_search', argKeys: { query: 'query' } },
    fetch: { name: 'web_fetch', argKeys: { url: 'url' } },
  },
  devin: {
    shell: { name: 'exec', argKeys: { command: 'command' } },
    read: { name: 'read', argKeys: { path: 'file_path' } },
    write: { name: 'write', argKeys: { path: 'file_path', content: 'content' } },
    edit: {
      name: 'edit',
      argKeys: { path: 'file_path', old_string: 'old_string', new_string: 'new_string' },
    },
    grep: { name: 'grep', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'find_file_by_name', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'web_search', argKeys: { query: 'query' } },
    fetch: { name: 'webfetch', argKeys: { url: 'url' } },
    task: { name: 'run_subagent', argKeys: { prompt: 'task' } },
  },
  agentty: {
    shell: { name: 'shell', argKeys: { command: 'command' } },
    read: { name: 'read', argKeys: { path: 'path' } },
    write: { name: 'write', argKeys: { path: 'file_path', content: 'content' } },
    edit: {
      name: 'edit',
      argKeys: { path: 'path' },
      transformArgs: (args) => {
        const { old_string, new_string, edits, ...rest } = args;
        const next: Record<string, unknown> = { ...rest };
        if (old_string !== undefined || new_string !== undefined) {
          next.edits = [
            {
              ...(old_string !== undefined ? { old_text: old_string } : {}),
              ...(new_string !== undefined ? { new_text: new_string } : {}),
            },
          ];
        }
        return next;
      },
    },
    grep: { name: 'grep', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'glob', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'web_search', argKeys: { query: 'query' } },
    fetch: { name: 'web_fetch', argKeys: { url: 'url' } },
    // agentty `task` requires agent_type; real sessions use 'general'.
    task: {
      name: 'task',
      argKeys: { prompt: 'prompt' },
      transformArgs: (args) => ({ agent_type: 'general', ...args }),
    },
  },
};

export function classifyCanonicalTool(rawName: string): CanonicalToolKind | undefined {
  const normalized = rawName.trim().toLowerCase();
  const direct = CANONICAL_BY_NAME[normalized];
  if (direct) return direct;
  // Namespaced dialects (mistral-vibe `file_system.read_file`,
  // `connector_web_search.web_search`, `agents.spawn`) classify by leaf name;
  // only known namespaces are stripped so dotted MCP tools pass through.
  const dot = normalized.lastIndexOf('.');
  if (dot > 0 && /^(file_system|connector_[a-z0-9_]+|agents|vibe)$/.test(normalized.slice(0, dot))) {
    return CANONICAL_BY_NAME[normalized.slice(dot + 1)];
  }
  return undefined;
}

function resolveCanonicalArgs(
  rawArgs: Record<string, unknown>,
  kind?: CanonicalToolKind,
): {
  canonical: Record<string, unknown>;
  consumedKeys: Set<string>;
} {
  const canonical: Record<string, unknown> = {};
  const consumedKeys = new Set<string>();

  for (const [canonKey, aliases] of Object.entries(CANONICAL_ARG_ALIASES)) {
    for (const alias of aliases) {
      if (alias in rawArgs && rawArgs[alias] !== undefined) {
        if (!(canonKey in canonical)) {
          canonical[canonKey] = rawArgs[alias];
        }
        consumedKeys.add(alias);
      }
    }
  }

  // Handle Freebuff `paths: string[]` -> canonical `path` when single path is given
  if (
    !('path' in canonical) &&
    Array.isArray(rawArgs.paths) &&
    rawArgs.paths.length > 0 &&
    typeof rawArgs.paths[0] === 'string'
  ) {
    canonical.path = rawArgs.paths[0];
    consumedKeys.add('paths');
  }

  // jcode/agentty/devin-style `edits`/`Edits`: [{old_string|old_text, new_string|new_text}]
  // -> lift the first edit into canonical old/new string keys.
  const editsList = Array.isArray(rawArgs.edits)
    ? rawArgs.edits
    : Array.isArray(rawArgs.Edits)
      ? rawArgs.Edits
      : undefined;
  const firstEdit = editsList?.[0];
  if (firstEdit && typeof firstEdit === 'object' && !Array.isArray(firstEdit)) {
    // The array is consumed into canonical old/new keys so the source dialect's
    // `edits`/`Edits` key doesn't leak into targets with strict arg schemas.
    consumedKeys.add(Array.isArray(rawArgs.edits) ? 'edits' : 'Edits');
    const e = firstEdit as Record<string, unknown>;
    if (canonical.old_string === undefined) {
      const v = e.old_string ?? e.oldText ?? e.old_text;
      if (v !== undefined) canonical.old_string = v;
    }
    if (canonical.new_string === undefined) {
      const v = e.new_string ?? e.newText ?? e.new_text;
      if (v !== undefined) canonical.new_string = v;
    }
  }

  // jcode `replace` tool uses {path, pattern, replacement}.
  if (kind === 'edit') {
    if (canonical.old_string === undefined && typeof rawArgs.pattern === 'string') {
      canonical.old_string = rawArgs.pattern;
    }
    if (canonical.new_string === undefined && typeof rawArgs.replacement === 'string') {
      canonical.new_string = rawArgs.replacement;
    }
  }

  // Codex `apply_patch` custom tool stores everything in `input` patch text;
  // recover the target file path from the patch header and the old/new strings
  // from the first `@@` hunk so multi-hop continues keep full fidelity.
  if (typeof rawArgs.input === 'string' && rawArgs.input.includes('***')) {
    if (canonical.path === undefined) {
      const m = rawArgs.input.match(/\*\*\* (?:Add|Update|Delete) File: (.+)/);
      if (m) canonical.path = m[1].trim();
    }
    if (kind === 'edit' && (canonical.old_string === undefined || canonical.new_string === undefined)) {
      const oldLines: string[] = [];
      const newLines: string[] = [];
      let inHunk = false;
      let seenPlus = false;
      for (const line of rawArgs.input.split('\n')) {
        if (line === '@@') {
          inHunk = true;
          continue;
        }
        if (!inHunk) continue;
        if (line.startsWith('***')) break;
        if (line.startsWith('-')) {
          if (seenPlus) break;
          oldLines.push(line.slice(1));
        } else if (line.startsWith('+')) {
          seenPlus = true;
          newLines.push(line.slice(1));
        } else if (!line.startsWith(' ')) {
          break;
        }
      }
      if (canonical.old_string === undefined && oldLines.length > 0) {
        canonical.old_string = oldLines.join('\n');
      }
      if (canonical.new_string === undefined && newLines.length > 0) {
        canonical.new_string = newLines.join('\n');
      }
    }
  }

  return { canonical, consumedKeys };
}

/**
 * Translate a ToolCall into the target CLI's native tool name and argument keys
 * while preserving every argument value, id, result, and success flag verbatim.
 * Unknown/MCP tools pass through unchanged.
 */
export function translateToolCallForTarget(
  tc: ToolCall,
  target: SessionSource,
): {
  name: string;
  id?: string;
  arguments: Record<string, unknown>;
  result?: string;
  success?: boolean;
  canonicalKind?: CanonicalToolKind;
} {
  const rawName = (tc.name || 'unknown_tool').trim();
  const rawArgs = tc.arguments && typeof tc.arguments === 'object' && !Array.isArray(tc.arguments) ? tc.arguments : {};
  const kind = classifyCanonicalTool(rawName);
  const spec = kind ? TARGET_TOOL_SPECS[target]?.[kind] : undefined;

  if (!spec) {
    return {
      name: rawName,
      ...(tc.id ? { id: tc.id } : {}),
      arguments: { ...rawArgs },
      ...(tc.result !== undefined ? { result: tc.result } : {}),
      ...(tc.success !== undefined ? { success: tc.success } : {}),
      ...(kind ? { canonicalKind: kind } : {}),
    };
  }

  const { canonical, consumedKeys } = resolveCanonicalArgs(rawArgs, kind);
  const mapped: Record<string, unknown> = {};

  // Remap known canonical argument keys to target keys
  for (const [canonKey, targetKey] of Object.entries(spec.argKeys)) {
    if (canonKey in canonical && canonical[canonKey] !== undefined) {
      mapped[targetKey] = canonical[canonKey];
    }
  }

  // Also preserve any alternate canonical keys (e.g., `oldText`/`old_string` -> `old_string`) not in argKeys
  for (const [canonKey, value] of Object.entries(canonical)) {
    if (!(canonKey in spec.argKeys) && value !== undefined) {
      mapped[canonKey] = value;
    }
  }

  // Preserve all extra/unknown argument keys verbatim
  for (const [k, v] of Object.entries(rawArgs)) {
    if (!consumedKeys.has(k) && !(k in mapped)) {
      mapped[k] = v;
    }
  }

  const finalArgs = spec.transformArgs ? spec.transformArgs(mapped) : mapped;

  return {
    name: spec.name,
    ...(tc.id ? { id: tc.id } : {}),
    arguments: finalArgs,
    ...(tc.result !== undefined ? { result: tc.result } : {}),
    ...(tc.success !== undefined ? { success: tc.success } : {}),
    canonicalKind: kind,
  };
}
