# Native Source and Modality Evidence

`preserved` means the target writer emits a native representation that `continues`
re-parses intact; `lossy`/`dropped` means the native writer flattens or omits that
modality today; `unsupported` means the target schema or `SessionContext` IR has
no field for it; `rejected` is an observed native CLI rejection; and `—` means not
yet live-tested locally.

> **Binary modalities:** `SessionContext` currently carries text, tool calls/results,
> reasoning notes, and compaction summaries. Images, PDFs/docs, audio, and video are
> not yet carried in the cross-tool IR.

## Live-verified native writers (auto-enabled)

All 9 tools below are in `VERIFIED_NATIVE_WRITERS`
([`src/writers/index.ts`](../src/writers/index.ts)) and have been live-opened
in their real CLIs on Windows. `continues resume ... --in <tool>` enables native
handoff automatically for these targets unless `--no-native` is passed.

| Harness        | Version    | Verification                                           | Text      | Tools     | User image | Tool image | PDF/docs | Audio | Video | Reasoning  | Compaction |
|:-------------- |:---------- |:------------------------------------------------------ |:--------- |:--------- |:---------- |:---------- |:-------- |:----- |:----- |:---------- |:---------- |
| Agentty (Xibe) | 0.9.84     | live TUI (`Ctrl+J` / `run --resume`)                   | preserved | preserved | —          | —          | —        | —     | —     | preserved  | preserved⁸ |
| Antigravity    | 1.6.4      | live TUI + `agy --no-server --resume <id> --print ""`  | preserved | preserved | —          | —          | —        | —     | —     | preserved¹ | preserved⁷ |
| Codex          | 0.180.0    | live TUI (`codex resume <id>`)                         | preserved | preserved | —          | —          | —        | —     | —     | preserved  | preserved  |
| Devin          | 3000.18.13 | live TUI (`devin -r <id>`) + `devin list --format json` | preserved | preserved | —         | —          | —        | —     | —     | preserved⁴ | preserved⁵ |
| Freebuff       | 0.2.39     | live TUI (`freebuff --continue <id>`)                  | preserved | preserved | —          | —          | —        | —     | —     | preserved  | preserved⁶ |
| JCode          | 1.11.7     | live TUI (`jcode --resume <id>`)                       | preserved | preserved | —          | —          | —        | —     | —     | preserved  | preserved³ |
| Mistral Vibe   | 3.2.9      | live TUI (`vibe --resume <id>`, unified v1 minor 10)   | preserved | preserved | —          | —          | —        | —     | —     | preserved  | preserved² |
| OpenCode       | 2.6.7      | live TUI + `opencode session export <id> --standalone` | preserved | preserved | —          | —          | —        | —     | —     | preserved  | preserved  |
| Pi             | 0.13.15    | live TUI (`pi --session <id>`)                         | preserved | preserved | —          | —          | —        | —     | —     | preserved  | preserved  |

¹ `src/parsers/antigravity.ts` now decodes protobuf `step 15` → `field 20` → `field 1` (text), `field 3` (thinking), and `field 7` (tool calls) directly.  
² Written in Vibe's native compaction shape: checkpoint-view chunk carries the `source: "injection"` opener + preserved user messages + `<compaction_summary>` closer, the projection chunk gets a `type: "checkpoint", kind: "compaction"` entry (`details.trigger: "imported"`), and `checkpoint.json` sets `compaction_count: 1`. Parser recovers the summary from `<compaction_summary>` in `manifest.checkpoint.chunks` (plus the legacy `[Imported conversation summary]` marker).  
³ Written as JCode's sibling `todos/<id>-plan.json` (`{ title: "Imported Summary", user_intention }`), which `src/parsers/jcode.ts` re-parses into `sessionNotes.compactSummary`.  
⁴ Emitted as `{ thinking, signature: "" }` on assistant nodes (matches `sessions.db` shape; provider cryptographic signature cannot be fabricated).  
⁵ Emitted in Devin's native compaction shape: a `role: "system"` node with "You are continuing work from a previous conversation thread…" + `<summary>` + `<conversation_history>` sections, column metadata `{"summarized_from": …}`, and a `summaries/history_<id>.md` file; decoded back into `sessionNotes.compactSummary` by `src/parsers/devin.ts`.  
⁶ Written to `run-state.json` → `sessionState.mainAgentState.compactionSummary` (`ConversationSummary`: `id`, `text`, `coveredMessages`, FNV-1a `anchor` matching the last history message, `createdAt`) — the same slot the runtime stages summaries into before applying them on the next request. `chat-messages.json` carries no compaction record in real Freebuff sessions. Parser reads it back from `run-state.json`.  
⁷ Written as Antigravity's native compaction step (found by decoding real `agy 1.6.x` conversation DBs): `step_type = 23`, `status = 3`, payload `field 30` = CompactionStep `{5: "<summary>…</summary>", 12: own step idx}` (field 11 chains to the previous compaction idx, field 1 is the sequence number, field 14 carries preserved artifacts). `src/parsers/antigravity.ts` recovers the summary from `field 30 → field 5`. Failed `/compact` attempts appear as type-23 steps with `status = 5` and no payload.
⁸ Written in Xibe's native wire-only compaction shape: `<id>.meta.json` gains `compactions: [{up_to_index, summary, created_at}]` (latest record replaces `messages[0..up_to_index)` with a synthetic user message on the provider request; `tokens_before`/`tokens_after` omitted when unmeasured). A leading `[Imported conversation summary]` placeholder line is kept so readers that ignore `compactions` still see the summary; the parser prefers the native record and falls back to the marker.

## Remaining native writers (not installed locally)

All remaining writers are unit-tested against synthetic fixtures in
[`src/__tests__/native-writers.test.ts`](../src/__tests__/native-writers.test.ts)
and remain strictly opt-in behind `--native`:

| Harness     | Writer file                 | Observed locally? | Notes               |
|:----------- |:--------------------------- |:----------------- |:------------------- |
| Claude Code | `src/writers/claude.ts`     | not installed     | Opt-in (`--native`) |
| Copilot     | `src/writers/copilot.ts`    | not installed     | Opt-in (`--native`) |
| Cursor      | `src/writers/cursor.ts`     | not installed     | Opt-in (`--native`) |
| Grok        | `src/writers/grok.ts`       | not installed     | Opt-in (`--native`) |
| Hermes      | `src/writers/hermes.ts`     | not installed     | Opt-in (`--native`) |
| Kilo Code   | `src/writers/kilo-code.ts`  | not installed     | Opt-in (`--native`) |
| Kimi        | `src/writers/kimi.ts`       | not installed     | Opt-in (`--native`) |
| MastraCode  | `src/writers/mastracode.ts` | not installed     | Opt-in (`--native`) |
| Muse        | `src/writers/muse.ts`       | not installed     | Opt-in (`--native`) |
| OMP         | `src/writers/omp.ts`        | not installed     | Opt-in (`--native`) |
| OpenHands   | `src/writers/openhands.ts`  | not installed     | Opt-in (`--native`) |
| Qwen Code   | `src/writers/qwen-code.ts`  | not installed     | Opt-in (`--native`) |
| ZCode       | `src/writers/zcode.ts`      | not installed     | Opt-in (`--native`) |

## Key native compatibility fixes verified on 2026-12-26

- **Antigravity (`agy 1.6.4`)**: `PRAGMA user_version = 1;` is required on the
  conversation SQLite DB for `GetConversationDetail` discovery. Writer now also
  emits planner thinking (`field 3`), tool calls (`field 7`), generic tool
  result steps (`step_type = 132`, `field 140`), and labeled compaction summary.
- **OpenCode (`v2.6.7`)**: `session_message.data` uses `model.id`, omits
  `id`/`metadata`/`type` from JSON blob, includes `files`/`agents` on user rows
  and `cost`/`tokens`/`rawFinish` on assistant rows, and stores `reasoning`,
  `text`, and `tool` parts in `session_part` (plus `type = "compaction"` rows).
  Verified end-to-end with `opencode session export <id> --standalone` exit `0`.
- **Mistral Vibe (`3.2.9`)**: writes directly to
  `~/.vibe/logs/session/unified/<uuid>/` (`mistral.vibe.unified-session-store/v1`,
  minor `10`) with canonical sorted-key JSON, matching SHA-256 digests,
  `reasoning` entries, `effect` tool entries, and native compaction artifacts
  (checkpoint-view `<compaction_summary>` chunk + `kind: "compaction"`
  projection entry + `compaction_count: 1`).
  Parser also falls back to compacted `projection_state` chunks.
- **Devin (`3000.18.13`)**: both parser and writer now resolve
  `%APPDATA%/devin/cli/sessions.db` on Windows and
  `~/Library/Application Support/devin/cli/sessions.db` on macOS, inserting
  brand-new sessions transactionally with linked `tool_calls`/`tool` nodes,
  `thinking`, and native compaction (system continuation node +
  `summaries/history_<id>.md` + `summarized_from` metadata) round-tripping.

## Latest smoke-test round-trip run

Measured on Windows with `bun run scripts/test-native-writers.ts` (injecting
`SMOKE_TEXT_MARKER`, `SMOKE_TOOL_MARKER`, `SMOKE_REASONING_MARKER`, and
`SMOKE_COMPACTION_MARKER`, then re-parsing and extracting each created session):

| Target         | Verified? | Re-parsed? | Text      | Tools     | Reasoning | Compaction |
|:-------------- |:---------:|:----------:|:---------:|:---------:|:---------:|:----------:|
| `codex`        | Yes       | Yes        | preserved | preserved | preserved | preserved  |
| `opencode`     | Yes       | Yes        | preserved | preserved | preserved | preserved  |
| `antigravity`  | Yes       | Yes        | preserved | preserved | preserved | preserved  |
| `pi`           | Yes       | Yes        | preserved | preserved | preserved | preserved  |
| `devin`        | Yes       | Yes        | preserved | preserved | preserved | preserved  |
| `mistral-vibe` | Yes       | Yes        | preserved | preserved | preserved | preserved  |
| `jcode`        | Yes       | Yes        | preserved | preserved | preserved | preserved  |
| `agentty`      | Yes       | Yes        | preserved | preserved | preserved | preserved  |
| `freebuff`     | Yes       | Yes        | preserved | preserved | preserved | preserved  |

## Reproducing & cleaning up

```bash
# Create synthetic test sessions (text + tool call + reasoning + compaction)
# for all locally installed CLIs with a native writer, and verify round-trips:
bun run scripts/test-native-writers.ts

# Remove ONLY the exact sessions recorded in ~/.continues/native-test-manifest.json:
bun run scripts/clean-native-tests.ts
```

Note: `continues` parsers in `src/parsers/` are strictly read-only. Writers in
`src/writers/` only create brand-new session IDs and never modify, overwrite,
or delete existing user sessions.
