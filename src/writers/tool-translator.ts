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
  str_replace: 'edit',
  search_replace: 'edit',
  // grep
  grep: 'grep',
  grep_search: 'grep',
  code_search: 'grep',
  codebase_search: 'grep',
  search_file_content: 'grep',
  search_files: 'grep',
  // glob
  glob: 'glob',
  find: 'glob',
  find_files: 'glob',
  find_file_by_name: 'glob',
  file_search: 'glob',
  list_directory: 'glob',
  list_files: 'glob',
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
  read_docs: 'fetch',
  // task
  task: 'task',
  agent: 'task',
  subagent: 'task',
  run_subagent: 'task',
  spawn_agents: 'task',
  invoke_subagent: 'task',
};

/** Aliases for each canonical argument key so source args can always be normalized cleanly. */
const CANONICAL_ARG_ALIASES: Readonly<Record<string, readonly string[]>> = {
  command: ['command', 'cmd', 'CommandLine', 'commandLine'],
  path: ['path', 'file_path', 'filePath', 'Path', 'FilePath', 'TargetFile', 'AbsolutePath'],
  paths: ['paths'],
  content: ['content', 'Content', 'CodeContent'],
  old_string: ['old_string', 'oldString', 'old_str', 'oldText', 'Target', 'target'],
  new_string: ['new_string', 'newString', 'new_str', 'newText', 'Replacement', 'replacement'],
  pattern: ['pattern', 'Pattern', 'query', 'Query'],
  query: ['query', 'Query', 'pattern'],
  url: ['url', 'Url', 'URL', 'libraryTitle'],
  prompt: ['prompt', 'Prompt', 'description', 'task'],
};

const TARGET_TOOL_SPECS: Partial<Record<SessionSource, Record<CanonicalToolKind, NativeToolSpec>>> = {
  codex: {
    shell: { name: 'exec_command', argKeys: { command: 'cmd' } },
    read: { name: 'read_file', argKeys: { path: 'path' } },
    write: { name: 'write_file', argKeys: { path: 'path', content: 'content' } },
    edit: { name: 'apply_patch', argKeys: { path: 'path', old_string: 'old_string', new_string: 'new_string' } },
    grep: { name: 'grep', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'glob', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'web_search', argKeys: { query: 'query' } },
    fetch: { name: 'web_fetch', argKeys: { url: 'url' } },
    task: { name: 'task', argKeys: { prompt: 'prompt' } },
  },
  pi: {
    shell: { name: 'bash', argKeys: { command: 'command' } },
    read: { name: 'read', argKeys: { path: 'path' } },
    write: { name: 'write', argKeys: { path: 'path', content: 'content' } },
    edit: { name: 'edit', argKeys: { path: 'path', old_string: 'oldText', new_string: 'newText' } },
    grep: { name: 'grep', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'find', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'web_search', argKeys: { query: 'query' } },
    fetch: { name: 'web_fetch', argKeys: { url: 'url' } },
    task: { name: 'task', argKeys: { prompt: 'prompt' } },
  },
  jcode: {
    shell: { name: 'bash', argKeys: { command: 'command' } },
    read: { name: 'read_file', argKeys: { path: 'file_path' } },
    write: { name: 'write_file', argKeys: { path: 'file_path', content: 'content' } },
    edit: { name: 'edit_file', argKeys: { path: 'file_path', old_string: 'old_string', new_string: 'new_string' } },
    grep: { name: 'grep', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'glob', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'web_search', argKeys: { query: 'query' } },
    fetch: { name: 'web_fetch', argKeys: { url: 'url' } },
    task: { name: 'task', argKeys: { prompt: 'description' } },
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
    grep: { name: 'code_search', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'find_files', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'web_search', argKeys: { query: 'query' } },
    fetch: { name: 'read_docs', argKeys: { url: 'url' } },
    task: { name: 'spawn_agents', argKeys: { prompt: 'prompt' } },
  },
  antigravity: {
    shell: { name: 'run_command', argKeys: { command: 'CommandLine' } },
    read: { name: 'read_file', argKeys: { path: 'Path' } },
    write: { name: 'write_file', argKeys: { path: 'Path', content: 'Content' } },
    edit: { name: 'edit_file', argKeys: { path: 'Path', old_string: 'Target', new_string: 'Replacement' } },
    grep: { name: 'grep', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'glob', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'search_web', argKeys: { query: 'query' } },
    fetch: { name: 'read_url', argKeys: { url: 'url' } },
    task: { name: 'invoke_subagent', argKeys: { prompt: 'Prompt' } },
  },
  opencode: {
    shell: { name: 'bash', argKeys: { command: 'command' } },
    read: { name: 'read', argKeys: { path: 'filePath' } },
    write: { name: 'write', argKeys: { path: 'filePath', content: 'content' } },
    edit: { name: 'edit', argKeys: { path: 'filePath', old_string: 'oldString', new_string: 'newString' } },
    grep: { name: 'grep', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'glob', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'websearch', argKeys: { query: 'query' } },
    fetch: { name: 'webfetch', argKeys: { url: 'url' } },
    task: { name: 'task', argKeys: { prompt: 'prompt' } },
  },
  'mistral-vibe': {
    shell: { name: 'bash', argKeys: { command: 'command' } },
    read: { name: 'read_file', argKeys: { path: 'path' } },
    write: { name: 'write_file', argKeys: { path: 'path', content: 'content' } },
    edit: {
      name: 'search_replace',
      argKeys: { path: 'file_path', old_string: 'old_string', new_string: 'new_string' },
    },
    grep: { name: 'grep', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'glob', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'web_search', argKeys: { query: 'query' } },
    fetch: { name: 'web_fetch', argKeys: { url: 'url' } },
    task: { name: 'task', argKeys: { prompt: 'task' } },
  },
  devin: {
    shell: { name: 'exec', argKeys: { command: 'command' } },
    read: { name: 'read_file', argKeys: { path: 'path' } },
    write: { name: 'write_file', argKeys: { path: 'path', content: 'content' } },
    edit: { name: 'edit_file', argKeys: { path: 'path', old_string: 'old_string', new_string: 'new_string' } },
    grep: { name: 'grep', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'find_file_by_name', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'web_search', argKeys: { query: 'query' } },
    fetch: { name: 'web_fetch', argKeys: { url: 'url' } },
    task: { name: 'run_subagent', argKeys: { prompt: 'prompt' } },
  },
  agentty: {
    shell: { name: 'shell', argKeys: { command: 'command' } },
    read: { name: 'read_file', argKeys: { path: 'path' } },
    write: { name: 'write_file', argKeys: { path: 'path', content: 'content' } },
    edit: { name: 'edit_file', argKeys: { path: 'path', old_string: 'old_string', new_string: 'new_string' } },
    grep: { name: 'grep', argKeys: { pattern: 'pattern', path: 'path' } },
    glob: { name: 'glob', argKeys: { pattern: 'pattern', path: 'path' } },
    search: { name: 'web_search', argKeys: { query: 'query' } },
    fetch: { name: 'web_fetch', argKeys: { url: 'url' } },
    task: { name: 'task', argKeys: { prompt: 'description' } },
  },
};

export function classifyCanonicalTool(rawName: string): CanonicalToolKind | undefined {
  const normalized = rawName.trim().toLowerCase().replace(/^.*\./, '');
  return CANONICAL_BY_NAME[normalized];
}

function resolveCanonicalArgs(rawArgs: Record<string, unknown>): {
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

  const { canonical, consumedKeys } = resolveCanonicalArgs(rawArgs);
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
