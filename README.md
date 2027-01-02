# continues

[![Release](https://img.shields.io/github/v/release/ankitsamaddar/cli-continues)](https://github.com/ankitsamaddar/cli-continues/releases/latest)
[![Release Build](https://img.shields.io/github/actions/workflow/status/ankitsamaddar/cli-continues/release.yml?label=release)](https://github.com/ankitsamaddar/cli-continues/actions/workflows/release.yml)
[![Docs Deploy](https://img.shields.io/github/actions/workflow/status/ankitsamaddar/cli-continues/pages.yml?label=docs)](https://ankitsamaddar.github.io/cli-continues/)
[![Downloads](https://img.shields.io/github/downloads/ankitsamaddar/cli-continues/total)](https://github.com/ankitsamaddar/cli-continues/releases)
[![Supported Tools](https://img.shields.io/badge/tools-31%20CLIs-blue)](#supported-tools-31)
[![Native Writers](https://img.shields.io/badge/native%20writers-22%20(9%20verified)-brightgreen)](docs/native-modality-evidence.md)
[![Built with Bun](https://img.shields.io/badge/built%20with-Bun-black?logo=bun)](https://bun.sh/)
[![License](https://img.shields.io/github/license/ankitsamaddar/cli-continues)](LICENSE)

`continues` reads local coding-agent session logs (read-only) and hands them off to another CLI agent, either as a markdown handoff file or as a new native session file.

Supports **31 tools** (930 cross-tool paths) and ships standalone single-file binaries for Linux, macOS, and Windows.

- Docs: https://ankitsamaddar.github.io/cli-continues/
- Releases: https://github.com/ankitsamaddar/cli-continues/releases/latest
- License: MIT

> This repository is maintained as a standalone fork with GitHub Releases distribution. It does not publish to npm.

## Install / Update

Running the installer again checks your current version and updates in place if a newer release is available. Binaries are verified against `SHA256SUMS.txt` before installation.

**Windows (PowerShell):**

```powershell
irm https://ankitsamaddar.github.io/cli-continues/install.ps1 | iex
```

**Linux / macOS:**

```sh
curl -fsSL https://ankitsamaddar.github.io/cli-continues/install.sh | sh
```

Both installers install `continues` and the short `cont` alias into `~/.local/bin` (on Windows, `$HOME\.local\bin` with a lightweight `cont.cmd` shim, added to your User `PATH` automatically).

Optional environment variables:

| Variable                | Purpose                                           |
|:----------------------- |:------------------------------------------------- |
| `CONTINUES_VERSION`     | Pin a specific release tag (e.g. `v5.2.3`)        |
| `CONTINUES_INSTALL_DIR` | Override the install directory                    |
| `CONTINUES_FORCE=1`     | Reinstall even when already on the target version |

GitHub Pages is static hosting, so the installers are served explicitly as `.ps1` and `.sh` rather than a single User-Agent-switched `/install` endpoint.

### Update an existing install

```sh
continues update --check   # check only
continues update           # update in place (alias: upgrade)
```

For standalone binaries, `continues update` invokes the platform installer above. For a local git clone, it runs `git pull --ff-only && bun install && bun run build && bun link`.

Standalone installs also check for updates automatically in the background (at most once every 24 hours, non-blocking). Set `CONTINUES_NO_AUTO_UPDATE=1` to disable. Background updates never run in CI, tests, or local git checkouts.

### Uninstall

**Windows (PowerShell):**

```powershell
irm https://ankitsamaddar.github.io/cli-continues/uninstall.ps1 | iex
```

**Linux / macOS:**

```sh
curl -fsSL https://ankitsamaddar.github.io/cli-continues/uninstall.sh | sh
```

Or from the CLI itself:

```sh
continues uninstall          # remove binary and alias
continues uninstall --purge  # also remove ~/.continues cache/config
```

For the standalone scripts, set `CONTINUES_PURGE=1` (Unix) or `$env:CONTINUES_PURGE = '1'` (PowerShell) to delete `~/.continues`.

### Install from source (local build)

Requires [Bun](https://bun.sh/).

```sh
git clone https://github.com/ankitsamaddar/cli-continues
cd cli-continues
bun install
bun run build
bun link   # registers `continues` and `cont` globally
```

### Manual binary download

Download an archive and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/ankitsamaddar/cli-continues/releases/latest):

| Platform | Architecture | Archive                         |
|:-------- |:------------ |:------------------------------- |
| Linux    | x86_64       | `continues-linux-x64.tar.gz`    |
| Linux    | ARM64        | `continues-linux-arm64.tar.gz`  |
| macOS    | x86_64       | `continues-darwin-x64.tar.gz`   |
| macOS    | ARM64        | `continues-darwin-arm64.tar.gz` |
| Windows  | x86_64       | `continues-windows-x64.zip`     |

Binaries are compiled with Bun 1.5's `bun compile --trim` ahead-of-time compiler and compressed for download (Windows `.zip` is ~34 MB, down from ~156 MB raw).

```sh
# Linux / macOS checksum verification & extract
grep " continues-linux-x64\.tar\.gz\$" SHA256SUMS.txt | (sha256sum -c - || shasum -a 256 -c -)
tar -xzf continues-linux-x64.tar.gz
```

```powershell
# Windows checksum verification & extract
Get-FileHash .\continues-windows-x64.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt | Select-String "continues-windows-x64.zip"
Expand-Archive .\continues-windows-x64.zip -DestinationPath .
```

### Verify release provenance (optional)

Releases built from tags are attested with GitHub Artifact Attestations (SLSA provenance) and signed keyless with Sigstore Cosign:

```sh
# Using GitHub CLI (verifies any downloaded archive directly)
gh attestation verify continues-linux-x64.tar.gz --repo ankitsamaddar/cli-continues

# Using Cosign (verifies SHA256SUMS.txt without gh CLI)
cosign verify-blob SHA256SUMS.txt \
  --bundle SHA256SUMS.txt.sigstore.json \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  --certificate-identity-regexp "^https://github\.com/ankitsamaddar/cli-continues/\.github/workflows/release\.yml@refs/tags/v"
```

## Safety Guarantees

- **Read-only parsers:** All code in `src/parsers/` only reads tool storage directories. Existing sessions are never modified or deleted.
- **Opt-in native writers (`--native`):** Only run when explicitly requested. Writers create brand-new session files (`flag: 'wx'` or new SQLite databases) and never overwrite existing records.
- **No silent auto-continue:** Handoff prompts instruct the target agent to read the context and wait for your next instruction.
- **Checksum-verified installs:** Both installer scripts abort if `SHA256SUMS.txt` does not match the downloaded executable.

## Usage

### Interactive picker

```sh
continues
```

Scans local storage, prioritizes sessions matching the current directory, lets you pick a session, and asks which tool to open.

### Same-tool quick resume

Opens the Nth most recent session natively inside the same tool:

```sh
continues claude        # latest Claude Code session
continues codex 3       # 3rd most recent Codex session
continues jcode         # latest JCode session
continues freebuff      # latest Freebuff session
continues agentty       # latest Agentty / Xibe session
continues mistral-vibe  # latest Mistral Vibe session
continues antigravity   # latest Antigravity CLI session
```

Works for all 25 supported tool IDs.

### Cross-tool handoff

`--preset <minimal|standard|verbose|full>` is **required** for cross-tool handoffs. If omitted, `continues` prints the preset table below so you can pick the right context budget. Before launching, `continues` prints estimated context usage and asks for confirmation if the handoff exceeds **130k tokens**.

```sh
# Hand off a session as a markdown context file
continues resume abc123 --in gemini --preset standard

# Forward flags to the destination CLI
continues resume abc123 --in codex --preset verbose --yolo --search --add-dir /tmp

# Print the exact prompt and exit without launching
continues resume abc123 --in codex --debug-prompt

# Native session creation (auto-enabled for verified targets; --no-native to force markdown)
continues resume abc123 --in jcode --preset standard --native
continues resume abc123 --in claude --preset standard --native

# Branch from an earlier message, copy prompt to clipboard, or skip launching
continues resume abc123 --in gemini --preset standard --until 8 --copy --no-open
```

Common flags (model, sandbox, auto-approve, extra directories) are mapped to the target CLI's equivalent. Unrecognized flags are passed through unchanged.

To always append default flags for a tool, set `CONTINUES_<TOOL>_ARGS` (for example `CONTINUES_CLAUDE_ARGS="--dangerously-skip-permissions"` or `CONTINUES_QWEN_CODE_ARGS="--yolo"`).

Supported `--native` writers (**22 tools**): `claude`, `codex`, `copilot`, `opencode`, `cursor`, `kilo-code`, `antigravity`, `kimi`, `qwen-code`, `pi`, `omp`, `devin`, `mistral-vibe`, `jcode`, `agentty`/`xibe`, `freebuff`, `grok`, `hermes`, `mastracode`, `muse`, `openhands`, and `zcode`. The **9 live-verified** targets (`codex`, `pi`, `jcode`, `freebuff`, `antigravity`, `opencode`, `mistral-vibe`, `devin`, `agentty`) auto-enable native handoff unless `--no-native` is passed; all others stay opt-in behind `--native`. Other targets fall back to writing `.continues-handoff-<id>.md`.

### Testing & Verifying Native Writers

Before testing native handoff for any tool, **update/upgrade that CLI to its latest version first** (session schemas evolve quickly across releases, e.g. OpenCode v2, Vibe 3.x unified store, Antigravity 1.6.x).

```sh
# 1. Detect installed CLIs with native writers, create one brand-new synthetic
#    session per tool (text + tool call + reasoning + compaction), re-parse it,
#    and print a table with the exact CLI command to open each session:
bun run scripts/test-native-writers.ts

# 2. Open the printed command for each tool you want to verify in its real CLI.

# 3. Remove ONLY the exact synthetic sessions listed in ~/.continues/native-test-manifest.json:
bun run scripts/clean-native-tests.ts
```

See [docs/native-modality-evidence.md](docs/native-modality-evidence.md) for the verified modality matrix across tools.

### Listing, diagnostics, inspection, export

```sh
continues list                          # current directory sessions
continues list --all                    # all sessions globally
continues list -q auth                  # search id, summary, path, repo, branch, model
continues list --source claude --json   # JSON output
continues list --jsonl -n 10            # JSONL output (last 10)
continues doctor                        # check installed CLIs and storage paths
continues scan                          # discovery statistics
continues scan --rebuild                # force index rebuild
continues inspect abc123 --preset full --write-md handoff.md
continues dump all ./sessions           # bulk export markdown (--json for JSON)
```

## Commands

| Command                              | Description                                                                                 |
|:------------------------------------ |:------------------------------------------------------------------------------------------- |
| `continues`                          | Interactive session picker                                                                  |
| `continues list` (`ls`)              | List sessions (`--all`, `-q`, `--source`, `--json`, `--jsonl`, `-n`)                        |
| `continues resume <id>` (`r`)        | Resume or hand off (`--in`, `--native`, `--until`, `--copy`, `--no-open`, `--debug-prompt`) |
| `continues doctor`                   | Verify installed CLIs and storage paths across all 31 tools                                 |
| `continues inspect <id>`             | Inspect parsed session context (`--truncate`, `--write-md`, `--preset`)                     |
| `continues dump <source\|all> <dir>` | Export sessions to markdown or JSON (`--json`, `--preset`, `--limit`)                       |
| `continues scan`                     | Discovery statistics (`--rebuild`)                                                          |
| `continues rebuild`                  | Force-rebuild the session index cache                                                       |
| `continues update` (`upgrade`)       | Check for updates (`--check`) and update in place                                           |
| `continues uninstall`                | Remove installed binary and alias (`--purge` removes `~/.continues`)                        |
| `continues <tool> [n]`               | Quick-resume Nth session in the same tool                                                   |

Global flags: `--config <path>`, `--preset <name>`, `--no-chain`, `--all`, `--verbose`, `--debug`.

## Verbosity Presets & Config

| Preset     | Messages | Max Chars/Msg | Typical Size        | Subagent detail |
|:---------- |:-------- |:------------- |:------------------- |:--------------- |
| `minimal`  | 3        | 200           | ~1k–2k tokens       | None            |
| `standard` | 10       | 500           | ~3k–8k tokens       | 500 chars       |
| `verbose`  | 20       | 2,000         | ~10k–25k tokens     | 2000 chars      |
| `full`     | 50       | 10,000        | up to ~125k+ tokens | Full            |

Config resolution order: `--config <path>` → `.continues.yml` in cwd → `~/.continues/config.yml` → `standard`. When no explicit config path is given, `continues` writes a default `.continues.yml` (with schema link to `.continues.schema.json`) using exclusive create (`flag: 'wx'`), so existing files are never overwritten.

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/ankitsamaddar/cli-continues/main/.continues.schema.json
preset: standard
recentMessages: 10
shell:
  maxSamples: 5
  stdoutLines: 15
```

## Supported Tools (31)

| Tool               | ID               | Format                                  | Storage Path                                              |
|:------------------ |:---------------- |:--------------------------------------- |:--------------------------------------------------------- |
| Claude Code        | `claude`         | JSONL                                   | `~/.claude/projects/`                                     |
| Codex CLI          | `codex`          | JSONL                                   | `~/.codex/sessions/`                                      |
| GitHub Copilot CLI | `copilot`        | YAML + JSONL                            | `~/.copilot/session-state/`                               |
| Gemini CLI         | `gemini`         | JSON                                    | `~/.gemini/tmp/*/chats/`                                  |
| OpenCode           | `opencode`       | SQLite / JSON                           | `~/.local/share/opencode/opencode.db`                     |
| Factory Droid      | `droid`          | JSONL + JSON                            | `~/.factory/sessions/`                                    |
| Cursor AI          | `cursor`         | JSONL                                   | `~/.cursor/projects/*/agent-transcripts/`                 |
| Amp                | `amp`            | JSON                                    | `~/.local/share/amp/threads/`                             |
| Kiro               | `kiro`           | JSON                                    | `~/Library/Application Support/Kiro/workspace-sessions/`  |
| Crush              | `crush`          | SQLite                                  | `~/.crush/crush.db`                                       |
| Cline              | `cline`          | JSON                                    | VS Code `globalStorage/saoudrizwan.claude-dev/tasks/`     |
| Roo Code           | `roo-code`       | JSON                                    | VS Code `globalStorage/rooveterinaryinc.roo-cline/tasks/` |
| Kilo Code          | `kilo-code`      | JSON                                    | VS Code `globalStorage/kilocode.kilo-code/tasks/`         |
| Antigravity        | `antigravity`    | SQLite + PB + Brain + RPC               | `~/.gemini/antigravity-cli/` & `~/.gemini/antigravity/`   |
| Kimi CLI           | `kimi`           | JSONL + JSON                            | `~/.kimi/sessions/`                                       |
| Qwen Code          | `qwen-code`      | JSONL                                   | `~/.qwen/projects/*/chats/`                               |
| Pi Coding Agent    | `pi`             | JSONL                                   | `~/.pi/agent/sessions/`                                   |
| Oh My Pi           | `omp`            | JSONL                                   | `~/.omp/agent/sessions/`                                  |
| Devin CLI          | `devin`          | SQLite                                  | `%APPDATA%/devin/cli/sessions.db` / `~/.local/share/devin/cli/sessions.db` |
| CommandCode        | `cmd`            | JSONL + metadata                        | `~/.commandcode/projects/`                                |
| Mistral Vibe       | `mistral-vibe`   | Unified JSON/JSONL + legacy JSONL       | `~/.vibe/logs/session/unified/`                           |
| VS Code Copilot    | `vscode-copilot` | JSON                                    | VS Code `workspaceStorage/*/chatSessions/`                |
| JCode              | `jcode`          | JSON (sessions, todos, plans, memories) | `~/.jcode/`                                               |
| Freebuff           | `freebuff`       | JSON (chat-messages + run-state)        | `~/.config/manicode/projects/`                            |
| Agentty / Xibe     | `agentty`        | JSONL + meta JSON + `.ofs`              | `~/.agentty/threads/` & `~/.xibe/threads/`                |
| Grok Build CLI     | `grok`           | JSON + JSONL (ACP updates)              | `~/.grok/sessions/`                                       |
| Hermes Agent       | `hermes`         | SQLite                                  | `~/.hermes/state.db`                                      |
| MastraCode         | `mastracode`     | SQLite (format v2 parts)                | `~/.local/share/mastracode/mastra.db`                     |
| Muse Code          | `muse`           | JSONL (event stream)                    | `~/.local/share/muse/sessions/`                           |
| OpenHands CLI      | `openhands`      | JSON (per-event files)                  | `~/.openhands/conversations/`                             |
| ZCode (Z.ai)       | `zcode`          | SQLite                                  | `~/.zcode/cli/db/db.sqlite`                               |

Session index cache: `~/.continues/sessions.jsonl` (5-minute TTL, auto-refresh).

## Development

```sh
git clone https://github.com/ankitsamaddar/cli-continues
cd cli-continues
bun install

bun run dev     # run from source
bun run check   # Biome lint + TypeScript build
bun run test    # Vitest unit tests
bun link        # link local `continues` / `cont` binary
```

To add a parser:

1. Add the tool ID to `src/types/tool-names.ts`.
2. Add `src/parsers/<tool>.ts` (read-only).
3. Register it in `src/parsers/registry.ts` (enforced by a completeness check at import).
4. Add a fixture in `src/__tests__/fixtures/index.ts`.
5. Add conversion tests in `src/__tests__/unit-conversions.test.ts`.

## License

MIT © [Ankit Samaddar](https://github.com/ankitsamaddar)
