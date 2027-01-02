# Changelog

All notable changes to `continues` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).


## [Unreleased]

## [5.2.4] - 2026-01-02

### Fixed

- **Codex handoffs crashed on startup**: `getDefaultHandoffInitArgs` no longer injects `-c model_reasoning_effort` / `model_reasoning_summary` / `model_supports_reasoning_summaries` into codex launches — Codex CLI 0.178+ rejects the latter key and exits, and `-c` overrides are deprecated in favor of `config.toml`. Explicitly forwarded flags still pass through
- **POSIX `spawn E2BIG` on large handoffs**: inline prompts over a conservative 64 KiB UTF-8 budget automatically fall back to the reference prompt, and reference mode now refuses to launch when the handoff file could not be written

## [5.2.3] - 2026-01-02

### Fixed

- **Malformed tool calls in native handoffs**: all 9 verified native writers (`codex`, `pi`, `jcode`, `freebuff`, `antigravity`, `opencode`, `mistral-vibe`, `devin`, `agentty`) now translate tool calls into each target CLI's native tool names and argument keys instead of storing the source dialect verbatim. Codex writes/edits are emitted as real `apply_patch` custom tool calls, pi/jcode/agentty edits use their native `edits[]` shapes, and kinds with no confident native equivalent (plus unknown/MCP tools) still pass through unchanged

## [5.2.2] - 2026-01-02

### Fixed

- **Session list truncation**: `cont list`/`cont pick` no longer cut off session details — `extractRepoFromCwd` now splits Windows paths on both separators, the project column shows the last two folders relative to home (e.g. `~\Downloads\cli-continues`), the summary width adapts to the terminal, and the full session id is always displayed

## [5.2.1] - 2026-12-29

### Added

- **`--max-tokens` shorthand parsing**: accepts comma/underscore separators (`80,000`, `120_000`) and case-insensitive `k`/`m`/`b` suffixes including decimals (`80k`, `1M`, `1.5m`, `12.5k`, `1b`) via `parseTokenBudget()`

## [5.2.0] - 2026-12-29

### Added

- **`--max-tokens <n>` flag & `maxTokens` config option**: trims oldest messages to stay within an approximate token budget (4 chars/token) via `trimMessagesToTokenBudget()` while always preserving the most recent message

### Changed

- **Uncapped `--preset full`**: set `recentMessages: 0`, `maxMessageChars: 0`, `maxTokens: 0`, `compactSummary.maxChars: 0`, and `handoff.timelineWindow: 0` in `FULL_PRESET` (`0` = unlimited) so `--preset full` transfers the entire conversation (still guarded by the 130k confirmation prompt)
- **Preset table & help text**: display `all` / `unlimited` for `full`

### Fixed

- **Zero-limit handling**: updated `trimMessages()`, `truncateWithMarker()`, and `renderRecentActivity()` to treat `<= 0` limits as unlimited instead of truncating or emitting empty output

## [5.1.1] - 2026-12-28

### Added

- **Native compaction formats** for Antigravity (`step_type=23`, `CompactionStep` payload field 30), Agentty/Xibe (`meta.json` `compactions` records), Freebuff (`run-state.json` `mainAgentState.compactionSummary` with FNV-1a anchor fingerprint), Devin (`summaries/history_<id>.md` + `role=system` continuation node with `summarized_from` metadata), and Mistral Vibe (checkpoint-view injection opener/closer + `type=checkpoint`/`kind=compaction` projection entry)
- **`xibe` tool alias**: resolves `xibe` to the `agentty` adapter across `resume --in`, `dump <source>`, `continues xibe [n]`, and `CONTINUES_XIBE_ARGS`

### Fixed

- **Freebuff `run-state.json` crash (`Object.entries` on null/undefined)**: populated all required `sessionState.fileContext` object/scalar maps and switched `mainAgentState.toolDefinitions` from `[]` to `{}` (`src/writers/freebuff.ts`)
- **Verbatim tool calls & Antigravity step envelope**: stored tool calls verbatim across the 9 verified native writers and aligned Antigravity with step 15/132 envelope linkage (`continues_call_id`)
- **Devin exclusive history write**: wrote `summaries/history_<id>.md` with `flag: 'wx'` (`src/writers/devin.ts`)
- **Package metadata & docs**: updated `"author"` to `Ankit Samaddar` in `package.json`, synced stale `4.x.x` version references across `README.md` and `site/**`, and documented the release version checklist in `AGENTS.md`

## [5.1.0] - 2026-12-28

### Added

- **Native tool-dialect translator** (`src/writers/tool-translator.ts`): translates canonical tool names and primary argument keys (`shell`, `read`, `write`, `edit`, `grep`, `glob`, `search`, `fetch`, `task`) into each target CLI's native dialect across all 9 live-verified tools (`codex`, `pi`, `jcode`, `freebuff`, `antigravity`, `opencode`, `mistral-vibe`, `devin`, `agentty`), while preserving unknown/MCP tools, call IDs, results, and extra arguments verbatim
- **9×9 inter-resume matrix test** (`src/__tests__/native-inter-resume.test.ts`): validates text, translated tool calls, tool results, reasoning, and compaction summary fidelity across all 72 cross-tool pairs in isolated temp stores plus Windows case-insensitive `last_conversations.json` updates

### Fixed

- **Verbatim modality transfer across all 9 installed parsers & writers**:
  - Updated `codex`, `pi-family`, `jcode`, `freebuff`, `antigravity`, `opencode`, `mistral-vibe`, `devin`, and `agentty` parsers to extract full `recentMessages[].toolCalls`, `sessionNotes.reasoning`, and `sessionNotes.compactSummary` without 200/500-char or first-line truncation
  - Fixed `codex.ts` to resolve `CODEX_HOME` dynamically, `antigravity.ts` CLI SQLite decoding to pair `step 15` tool calls with `step 132` results, `opencode.ts` v2 extraction to read `state.content ?? state.output`, and `mistral-vibe.ts` unified journal/chunk parsing to buffer `effect` tool calls appearing before their `assistant` message
  - Updated `freebuff` and `agentty` writers to emit compaction summaries, and `mistral-vibe` writer to include `callId` in unified tool entries
- **Antigravity folder binding (`agy --continue`)**: updated `src/writers/antigravity.ts` to atomically register `<cwd> -> <conversationId>` in `cache/last_conversations.json` (preserving existing Windows drive-letter casing without duplicates), read `cache/default_project_id.txt`, and match `agy 1.6.x` workspace metadata (`wsEntry` fields `1`, `2`, optional `4` branch, and `trajectory_metadata_blob` field `25 = 1`). Updated `src/utils/resume.ts` to pass the resolved `launchCwd(session)` into `writeNativeSession`
- **Smoke-test cleanup**: updated `scripts/test-native-writers.ts` and `scripts/clean-native-tests.ts` to snapshot and restore the previous `last_conversations.json` entry
- **Installer hardening**: fixed `site/install.ps1` (replaced `Get-FileHash`/`Expand-Archive` with .NET `SHA256`/`ZipFile`), `site/install.sh` (CRLF-safe SHA-256 lookup, `User-Agent`, `openssl` fallback, relative symlink), and `site/uninstall.ps1` (literal path and `.del` cleanup)
- **Cross-platform test reliability**: fixed Windows `USERPROFILE`/`APPDATA`/`XDG_DATA_HOME` env stubbing in `devin-parser.test.ts` and `droid-parser.test.ts`, protobuf step-15 fixture encoding and Linux platform scoping in `antigravity-parser.test.ts`, and `beforeAll` hook timeout in `unit-conversions.test.ts`

## [5.0.0] - 2026-12-26

### Added

- **6 new CLI tools** (31 supported tools total, 22 native writers): `grok`, `hermes`, `mastracode`, `muse`, `openhands`, and `zcode` (parsers, opt-in native writers, registry entries, fixtures, and unit/round-trip tests)
- **Live-verified native writers (`VERIFIED_NATIVE_WRITERS`)**: auto-enables native handoff for all 9 live-tested targets (`codex`, `pi`, `jcode`, `freebuff`, `antigravity`, `opencode`, `mistral-vibe`, `devin`, `agentty`) unless `--no-native` is passed
- **Rich native modality preservation**: tools, reasoning, and compaction serialization/round-tripping across installed native writers (`codex`, `opencode`, `antigravity`, `pi`, `devin`, `mistral-vibe`, `jcode` preserve all 4; `agentty` and `freebuff` preserve text, tools, and reasoning)
- **Context usage reporting & 130k confirmation guard**: estimates handoff token count (`~N tokens (% of 130k window, preset: <name>)`) before writing/launching and prompts for confirmation in TTY mode (or aborts safely in non-TTY mode) if it exceeds 130k tokens
- **Developer smoke-test tooling**: `scripts/test-native-writers.ts` (detects installed CLIs, creates synthetic sessions with text/tool/reasoning/compaction markers, verifies round-trips, prints exact CLI commands, writes manifest) and `scripts/clean-native-tests.ts` (manifest-based cleanup)
- **`docs/native-modality-evidence.md`**: verified modality matrix across all 31 tools / 22 native writers
- `version` subcommand and `-v` / `-V` / `--version` flag handling

### Changed

- **BREAKING**: `--preset <minimal|standard|verbose|full>` is now **required** for cross-tool handoffs (`continues resume <id> --in <tool> --preset <name>`); omitting it prints the preset comparison table and exits with code `1` (same-tool native resume and `--debug-prompt` remain unaffected)
- Updated `src/writers/mistral-vibe.ts` to write directly in the native `mistral.vibe.unified-session-store/v1` (minor `10`) format under `~/.vibe/logs/session/unified/<uuid>/` with canonical sorted-key JSON and matching SHA-256 digests
- Updated `src/writers/devin.ts` and `src/parsers/devin.ts` to resolve `%APPDATA%/devin/cli/sessions.db` on Windows and `~/Library/Application Support/devin/cli/sessions.db` on macOS, inserting sessions transactionally with linked `tool_calls`/`tool` nodes
- Updated `README.md`, `AGENTS.md`, `site/index.html`, and CLI `--help` with mandatory `--preset`, 130k context guard, 31 tools, 22 native writers, and native verification workflow

### Fixed

- **Antigravity (`agy 1.6.4`)**: added `PRAGMA user_version = 1;` to generated conversation DBs (required for `GetConversationDetail` discovery), aligned `conversation_summaries` rows, and added structured protobuf decoding for `step 15` (`field 20`: text, thinking, tool calls) and labeled compaction summaries
- **OpenCode (`v2.6.7`)**: aligned `session_v2`, `session_message`, and `session_part` rows (including `model.id`, `files`/`agents`, `cost`/`tokens`/`rawFinish`, and trailing `idle` row); fixed `extractV2Data()` to read `data.text` on user rows, `session_part` rows on assistant rows, and `type = "compaction"` rows
- **Mistral Vibe (`3.2.9`)**: removed bogus `active_model: 'default'`, added compacted `projection_state` chunk fallback in `src/parsers/mistral-vibe.ts`, and round-tripped labeled compaction summaries
- **CLI edge cases**: strict positive-integer validation for `list -n`, `inspect --truncate`, `resume --until`, `dump --limit`, and `<tool> [n]`; filename sanitization in `dump`; `--config` honoring and explicit `--preset` validation in `inspect`/`dump`; `quick-resume` clamp warning; Windows path normalization in `src/utils/markdown.ts`; `agentty` `nativeResumeArgs`; `--debug-prompt` skipping native writer execution; and guard in `src/utils/auto-update.ts` preventing `bun update` outside a git checkout

## [4.2.5] - 2026-12-25

### Added

- Automatic non-blocking background update check (once per 24 hours) for standalone binary installs; opt out with `CONTINUES_NO_AUTO_UPDATE=1` (never runs in CI, tests, or local git checkouts)
- Live `curl --progress-bar` download progress in `install.ps1` and `install.sh`

### Changed

- Switched `.github/workflows/release.yml` to a native 5-runner matrix using `bun compile --trim --disallow-code-generation-from-strings --trim-locales en --no-compile-function-source` and compressed archives (`.tar.gz` for Linux/macOS, `.zip` for Windows), cutting Windows size from ~156.5 MB raw to ~77.3 MB exe / ~33.8 MB `.zip`
- Updated `install.ps1` and `install.sh` to download, verify, and extract the compressed archives

## [4.2.4] - 2026-12-25

### Added

- SLSA build provenance attestations (`actions/attest-build-provenance@v4`) for all 5 release binaries via `SHA256SUMS.txt`
- Keyless Sigstore Cosign signing (`sigstore/cosign-installer@v4`) publishing `SHA256SUMS.txt.sigstore.json` with every release
- Release provenance verification commands (`gh attestation verify` and `cosign verify-blob`) in `README.md` and the docs site

### Changed

- Split `.github/workflows/pages-and-release.yml` into separate `pages.yml` (docs deploy on `main` `site/**` changes with commit-SHA cache-busting) and `release.yml` (`v*` tag builds with auto-generated `## What's Changed` notes from git history)
- Removed the `Scripts` section from the docs sidebar
- Switched `AGENTS.md`, `.github/instructions/ci.instructions.md`, `.greptile/config.json`, and `REVIEW.md` from `pnpm` to `bun`
- Updated `AGENTS.md` to require updating `CHANGELOG.md` before tagging a release

### Removed

- `pnpm-lock.yaml` and `pnpm-workspace.yaml`

## [4.2.3] - 2026-12-25

### Fixed

- Made the sticky docs sidebar independently scrollable (`max-height` + `overflow-y: auto`) with active-section scrollspy
- Improved OS autodetection (`detected` badge), delegated tab click handling, and active tab contrast
- Fixed the broken `#config` topnav anchor (now links to `#presets`)
- Replaced the floating `Copy` button with a `.code-bar` header strip so long code lines never overlap the button
- Widened desktop layout and fixed horizontal overflow in the 25-tool table
- Added cache-busting query params on `styles.css` and `app.js` during Pages deploys

## [4.2.2] - 2026-12-25

### Added

- Hosted install/update and uninstall scripts (`install.ps1`, `install.sh`, `uninstall.ps1`, `uninstall.sh`) with SHA-256 verification against `SHA256SUMS.txt`
- `continues uninstall [--purge]` command

### Changed

- Switched `continues update` to invoke the hosted platform installer for standalone binaries
- Removed npm publishing workflows (`.github/workflows/publish.yml`, `.github/workflows/beta-publish.yml`) and `bunx`/`bun install -g` references
- Rewrote `README.md` and the docs site with direct technical prose, OS tabs, and explicit safety guarantees

### Fixed

- Updated CLI banner tool count from 14 to 25

## [4.2.1] - 2026-12-25

### Added

- Merged PR #1: 25 supported tools (including `antigravity`, `mistral-vibe`, `jcode`, `freebuff`, `agentty`/`xibe`), 16 opt-in `--native` session writers, neutral handoff prompts (#69), `.continues.schema.json` + default `.continues.yml` auto-creation, `continues update`/`upgrade`, `continues doctor`, and cross-platform standalone Bun release builds
- Added prebuilt binary installation instructions to `README.md`

## [4.1.1] - 2026-08-05

### Added

- **Pi Coding Agent support** — discover, parse, and resume Pi sessions from `$PI_CODING_AGENT_SESSION_DIR` (default `~/.pi/agent/sessions/`), with native resume via `pi --session <id>`
- **Oh My Pi support** — discover, parse, and resume OMP sessions from `~/.omp/agent/sessions/`, with native resume via `omp --resume <id>`
- **CommandCode support** — discover, parse, and resume CommandCode sessions (legacy direct-message and Pi-style transcripts) from `~/.commandcode/projects/`, with native resume via `cmd --resume <id>`
- **Cross-tool handoff** — Pi, OMP, and CommandCode now participate in any-to-any handoffs, bringing supported tools to 19 and cross-tool handoff paths to 342
- **Parser tests and fixtures** — unit and e2e conversion coverage for Pi/OMP/CommandCode parsing

### Dependencies

- Upgrade `yaml` to `^2.8.3`
- Upgrade `vitest` to `^4.1.10`


## [4.1.0] - 2026-03-02

### Session Origin Tracking

Handoff output now includes the full file path of the original session, so the receiving tool (or you) can trace back to exactly where the data came from.

### Added

- **Session file path in handoff markdown** — the Session Overview table now has a `Session File` row pointing to the original session file on disk
- **Session Origin section** — new section at the bottom of every handoff document with source tool, file path, session ID, and project directory
- **Session path in resume prompts** — both inline and reference prompts now reference the original session file path

### Fixed

- **`dump` spinner leak** — spinner now stops properly when session loading throws an error, instead of spinning forever
- **`dump` --limit NaN guard** — passing invalid values like `--limit abc` now shows a clear error instead of silently doing nothing

---

## [3.1.0] - 2026-02-22

### Smart Context Display

The handoff markdown that `continues` generates has been completely redesigned. Instead of flat one-liner tool summaries, each tool category now gets **type-aware data capture** at extraction time and **type-aware rendering** at display time.

The previous system discarded ~80-90% of available structured data from tool calls (diffs, stdout, exit codes, line ranges, match counts) and reduced everything to a single summary string. v3.1 captures what matters per tool type and renders it in the format most useful for the receiving AI.

### Added

- **Structured tool data pipeline** — new `StructuredToolSample` discriminated union type with 11 per-category data shapes:
  - `ShellSampleData` — command, exit code, stdout tail, error flag
  - `ReadSampleData` — file path, line start/end
  - `WriteSampleData` — file path, new-file flag, unified diff, diff stats
  - `EditSampleData` — file path, unified diff, diff stats
  - `GrepSampleData` — pattern, target path, match count
  - `GlobSampleData` — pattern, result count
  - `SearchSampleData` — query
  - `FetchSampleData` — URL, result preview
  - `TaskSampleData` — description, agent type, result summary
  - `AskSampleData` — question
  - `McpSampleData` — tool name, truncated params, result preview

- **Minimal diff utility** (`src/utils/diff.ts`) — zero external dependencies:
  - `formatNewFileDiff()` — all-`+` lines for newly created files, capped at 200 lines
  - `formatEditDiff()` — `-`/`+` blocks for search-and-replace edits, capped at 200 lines
  - `extractStdoutTail()` — last N non-empty lines from command output
  - `countDiffStats()` — count added/removed lines from a diff string

- **Category-aware markdown renderer** with per-type templates:
  - **Shell** — blockquote with `$ command`, exit code, and stdout tail in `` ```console `` blocks
  - **Write** — file path with `(new file)` and `(+N lines)` tags, fenced `diff` code block
  - **Edit** — file path with `(+N -M lines)` stats, fenced `diff` code block
  - **Read** — bullet list with optional `(lines 50-120)` range annotations
  - **Grep** — bullet list with `"pattern" in path — N matches`
  - **Glob** — bullet list with `pattern — N files`
  - **Search/Fetch/Task/Ask/MCP** — compact format with extracted key fields

- **Display mode caps** — inline mode (piped into CLI) uses tighter limits; reference mode (`.continues-handoff.md` on disk) gets fuller output:

  | Cap                  | Inline | Reference |
  |----------------------|--------|-----------|
  | Shell detailed       | 5      | 8         |
  | Shell stdout lines   | 3      | 5         |
  | Write/Edit detailed  | 3      | 5         |
  | Write/Edit diff cap  | 50     | 200       |
  | Read entries         | 15     | 20        |
  | Grep/Glob/Search     | 8      | 10        |
  | MCP/Task/Ask         | 3      | 5         |

- **Per-category sample limits** in `SummaryCollector` — prevents any single tool type from dominating the handoff (Shell: 8, Write/Edit: 5, Read: 20, Grep/Glob: 10, MCP/Task/Ask: 5)

- **Error tracking** — `errorCount` on `ToolUsageSummary`, `[ERROR]` tags on failed shell commands

- **20 new tests** covering `classifyToolName`, diff utilities, structured data extraction, and category-aware rendering (258 total, up from 238)

### Changed

- **`SummaryCollector.add()`** — migrated from positional arguments `(category, summary, filePath?, isWrite?)` to options object `(category, summary, opts?: { data?, filePath?, isWrite?, isError? })`

- **`extractAnthropicToolData()`** — full rewrite; first pass stores tool results up to 4000 chars (was 100) with error flags; second pass constructs `StructuredToolSample` per category with rich extracted fields

- **Tool Activity section** in handoff markdown — replaced flat bullet list with category-grouped subsections (`### Shell`, `### Write`, `### Edit`, `### Read`, etc.) in fixed priority order

### Parser updates

- **Codex** — shell commands now capture exit code + stdout tail; `apply_patch` captures the patch as an edit diff; `web_search` and task events captured with structured data
- **Gemini** — `write_file` captures diff from `resultDisplay`, `read_file` captures file path with `ReadSampleData`
- **Copilot** — tool extraction added (was returning empty `toolSummaries[]`); now processes `toolRequests` arrays using `classifyToolName`
- **Claude/Droid/Cursor** — inherit rich structured data automatically via shared `extractAnthropicToolData()`
- **OpenCode** — unchanged (data format lacks structured tool call information)

### Visual: Before vs After

Here is exactly what a receiving AI editor sees when it gets a handoff document.

#### BEFORE (v3.0 — flat summaries)

```markdown
## Tool Activity

- **Bash** (12 calls): `pnpm test`, `pnpm run build`, `git status`, `git diff --stat`... (+8 more)
- **Read** (8 calls): `src/utils/markdown.ts`, `src/types/index.ts`, `src/parsers/codex.ts`... (+5 more)
- **Edit** (6 calls): `src/utils/markdown.ts`, `src/types/index.ts`... (+4 more)
- **Write** (2 calls): `src/utils/diff.ts`, `src/__tests__/shared-utils.test.ts`
- **Grep** (4 calls): `ToolSample`, `extractAnthropicToolData`, `SummaryCollector`... (+1 more)
- **Glob** (3 calls): `**/*.ts`, `**/CHANGELOG*`, `src/__tests__/**`
```

> The receiving AI knows WHAT tools ran, but not WHAT HAPPENED. It cannot see
> diffs, exit codes, stdout, match counts, or line ranges. Every tool call
> is reduced to a one-line label — losing the context that actually matters
> for continuation.

#### AFTER (v3.1 — smart context display)

```markdown
## Tool Activity

### Shell (12 calls, 1 errors)

> `$ pnpm test`
> Exit: 0
> ```
> Test Files  5 passed (5)
>       Tests  258 passed (258)
>    Duration  241ms
> ```

> `$ pnpm run build`
> Exit: 0

> `$ git diff --stat`
> Exit: 0
> ```
>  11 files changed, 1390 insertions(+), 92 deletions(-)
> ```

> `$ tsc --noEmit`
> Exit: 2  **[ERROR]**
> ```
> src/types/index.ts(45,3): error TS2304: Cannot find name 'StructuredToolSample'.
> ```

*...and 8 more shell calls (all exit 0)*

### Write (2 calls)

> **`src/utils/diff.ts`** (new file) (+87 lines)
> ```diff
> +export interface DiffResult {
> +  diff: string;
> +  truncated: number;
> +}
> +
> +export function formatNewFileDiff(content: string, filePath: string, maxLines = 200): DiffResult {
> +  const lines = content.split('\n');
> +  const header = `--- /dev/null\n+++ b/${filePath}`;
> +  const capped = lines.slice(0, maxLines);
> +  const diffLines = capped.map((l) => `+${l}`);
> ```
> *+77 lines truncated*

> **`src/__tests__/shared-utils.test.ts`** (+267 lines)
> ```diff
> +describe('classifyToolName', () => {
> +  it('classifies shell tools', () => {
> +    expect(classifyToolName('Bash')).toBe('shell');
> +  });
> ```
> *+260 lines truncated*

### Edit (6 calls)

> **`src/utils/markdown.ts`** (+472 -36 lines)
> ```diff
> -  if (toolSummaries.length > 0) {
> -    lines.push('## Tool Activity');
> -    lines.push('');
> -    for (const tool of toolSummaries) {
> -      lines.push(`- **${tool.name}** (${tool.count} calls): ${tool.samples.map(s => s.summary).join(', ')}`);
> -    }
> +  if (toolSummaries.length > 0) {
> +    const caps = mode === 'reference' ? REFERENCE_CAPS : INLINE_CAPS;
> +    lines.push('## Tool Activity');
> +    lines.push('');
> +    lines.push(...renderToolActivity(toolSummaries, caps));
> ```
> *+38 lines truncated*

> **`src/types/index.ts`** (+117 -8 lines)
> ```diff
> +export interface ShellSampleData {
> +  category: 'shell';
> +  command: string;
> +  exitCode?: number;
> +  stdoutTail?: string;
> +  errored?: boolean;
> +}
> ```
> *+105 lines truncated*

*...and 4 more edits: `src/utils/tool-extraction.ts` (+257 -30), `src/utils/tool-summarizer.ts` (+70 -20)*

### Read (8 calls)

- `src/utils/markdown.ts`
- `src/types/index.ts`
- `src/parsers/codex.ts`
- `src/utils/tool-extraction.ts`
- `src/utils/tool-summarizer.ts` (lines 1-50)
- `src/parsers/copilot.ts`
- `src/parsers/gemini.ts`
- `src/__tests__/unit-conversions.test.ts` (lines 280-320)

### Grep (4 calls)

- `"ToolSample"` — 23 matches
- `"extractAnthropicToolData"` in `src/utils/` — 4 matches
- `"SummaryCollector"` — 12 matches
- `"classifyToolName"` — 8 matches

### Glob (3 calls)

- `**/*.ts` — 47 files
- `**/CHANGELOG*` — 1 files
- `src/__tests__/**` — 8 files
```

> The receiving AI now sees exactly what happened: which commands failed and why,
> what the diffs look like, which files were read at what line ranges, and how many
> grep matches were found. This is the context needed to pick up where the previous
> session left off — not just labels, but actual outcomes.


---


## [3.0.0] - 2026-02-21

### Breaking Changes

- **Node.js 22+ required** — uses built-in `node:sqlite` for OpenCode parsing
- **Library exports added** — `continues` is now importable as an ESM package (`import { parseSessions, extractContext } from 'continues'`)
- **Type-safe schemas** — all parser inputs are validated through Zod-like runtime schemas; invalid session data is silently skipped instead of crashing

### Added

- **Adapter Registry** (`src/parsers/registry.ts`) — single source of truth for all supported tools. Every parser, CLI command, color, label, resume argument pattern, and storage path is registered in one place. No more switch statements or hardcoded tool lists. Adding a new platform = 3 files, 0 wiring.

- **Registry-driven cross-tool flag forwarding** — when resuming a session in a different tool, `continues` now automatically translates compatible flags (e.g., `--model`, `--allowedTools`) between tool CLIs using registry-defined flag maps.

- **Cursor AI support** — full parser for Cursor's agent transcripts under `~/.cursor/projects/*/agent-transcripts/`. Supports file operations, shell commands, codebase search, and MCP tools.

- **Library entry point** (`src/index.ts`) — exports all types, all parsers, and all utilities for programmatic use. Build AI session analysis tooling on top of `continues` without going through the CLI.

- **Typed runtime schemas** (`src/types/schemas.ts`) — per-tool schema validators for Claude JSONL, Codex JSONL, Gemini JSON, Copilot YAML+JSONL, Droid JSONL, and Cursor JSONL formats. Parsers validate before accessing fields.

- **Content block utilities** (`src/types/content-blocks.ts`, `src/utils/content.ts`) — shared extractors for the Anthropic message format used by Claude, Droid, and Cursor (tool_use, tool_result, text, thinking blocks).

- **Tool name taxonomy** (`src/types/tool-names.ts`) — canonical sets (`SHELL_TOOLS`, `READ_TOOLS`, `WRITE_TOOLS`, `EDIT_TOOLS`, `GREP_TOOLS`, `SEARCH_TOOLS`, `SKIP_TOOLS`, `MCP_TOOL_PATTERN`) used by `SummaryCollector` and the new `classifyToolName()` function.

- **Shared tool extraction** (`src/utils/tool-extraction.ts`) — `extractAnthropicToolData()` handles the two-pass extraction pattern (collect results by ID, then process tool_use blocks) shared by Claude, Droid, and Cursor parsers.

- **JSONL streaming utility** (`src/utils/jsonl.ts`) — `streamJsonl()` and `readJsonl()` replace per-parser readline boilerplate.

- **Filesystem helpers** (`src/utils/fs-helpers.ts`) — `safeReadFile()`, `safeReaddir()`, `safeGlob()` with built-in error suppression.

- **Structured logging** (`src/logger.ts`) — `Logger` class with `DEBUG` and `VERBOSE` levels, replacing scattered `console.log` calls.

- **Custom error types** (`src/errors.ts`) — `ParseError`, `SessionNotFoundError`, `ResumeError`, `IndexError` for better error messages.

- **CLI command modules** — `src/commands/` directory splits the monolithic `cli.ts` (699→~200 LOC) into `list.ts`, `pick.ts`, `resume-cmd.ts`, `scan.ts`, `rebuild.ts`, `quick-resume.ts`, and `_shared.ts`.

- **Display modules** — `src/display/` directory with `banner.ts` (gradient ASCII art), `format.ts` (session formatting), and `help.ts`.

- **Comprehensive test suite** — 238 tests across 5 test files:
  - `schemas.test.ts` — 62 tests validating all runtime schema validators
  - `shared-utils.test.ts` — 46 tests for tool summarizer, extraction, and utility functions
  - `unit-conversions.test.ts` — 112 tests covering all 42 cross-tool conversion paths (7 tools x 6 targets)
  - `forward-flags.test.ts` — 6 tests for cross-tool flag translation
  - `cwd-matching.test.ts` — 12 tests for working directory matching logic

### Changed

- **All 7 parsers rewritten** — Claude, Codex, Copilot, Gemini, OpenCode, Droid, and Cursor parsers now use shared utilities (`streamJsonl`, `extractAnthropicToolData`, `SummaryCollector`, content block helpers) instead of duplicating logic. Average parser LOC reduced ~40%.

- **`SummaryCollector`** (`src/utils/tool-summarizer.ts`) — upgraded from loose strings to typed `ToolSample` objects with deduplicated file tracking and configurable sample limits.

- **Session index** (`src/utils/index.ts`) — uses `Promise.allSettled` for all parsers so one broken parser cannot crash the CLI.

- **Resume logic** (`src/utils/resume.ts`) — consults the adapter registry for binary names, argument patterns, and display strings instead of hardcoded switch blocks.

- **Markdown generator** (`src/utils/markdown.ts`) — now shared by all parsers (previously each parser had inline markdown generation). Produces consistent handoff documents with overview table, tool activity, key decisions, recent conversation, files modified, and pending tasks.

### Removed

- `src/__tests__/conversions.test.ts` — replaced by `unit-conversions.test.ts`
- `src/__tests__/parsers.test.ts` — replaced by `schemas.test.ts` + `shared-utils.test.ts`
- Per-parser inline markdown generation — all parsers now call `generateHandoffMarkdown()`


---


## [2.7.0] - 2026-02-19

### Added

- **Factory Droid support** — `continues` now discovers and parses sessions from [Factory's Droid CLI](https://www.factory.ai/). Full support for cross-tool handoff to and from Droid, including:
  - Session discovery from `~/.factory/sessions/`
  - File operations: `Create`, `Read`, `Edit`, `ApplyPatch`
  - Shell commands: `Execute`, `Bash`
  - MCP tool calls (e.g. `context7___query-docs`)
  - Thinking blocks extracted as reasoning highlights
  - Token usage and model info from companion `.settings.json`
  - Pending tasks from `todo_state` events
- Quick-resume: `continues droid` / `continues droid 3`
- `droid` added to interactive picker, `list --source droid`, `scan`, and cross-tool handoff targets
- Test coverage: 30 conversion paths (up from 20) covering all 6x5 source-target combinations


## [2.6.7] - 2026-02-19

Previous release. Supported Claude Code, GitHub Copilot CLI, Gemini CLI, Codex CLI, and OpenCode.
