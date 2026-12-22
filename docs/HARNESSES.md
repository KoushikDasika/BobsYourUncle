# Harnesses: hook payloads and envelopes

`bbyu harness hook <session-start|post-tool|prompt-submit|turn-end> --harness <name>`
reads the harness's JSON on stdin and prints that harness's envelope. All logic
is in the CLI (`src/cli/hook.ts`); each harness gets a thin adapter written by
`bbyu harness install <name>`. The hook never blocks and always exits 0. Errors go to
`.bbyu/hook-error.log`, and the hook prints nothing.

What each event does:

| Event | bbyu |
|---|---|
| session-start | Snapshots the working tree as the baseline (a commit object built through a scratch index; HEAD, the index and refs are untouched) and prints the `bbyu harness prime` brief: suite costs, rules, top findings, the flake cause classes seen with the fix for each, the open quarantines with days to expiry, and the detection floor. A resumed or compacted session keeps its baseline. |
| post-tool | Only when the call changed a test or test-support file (or a shell command left one changed): new tier-0 findings and the weakened guard against the baseline. It prints at most three lines, each one finding plus its fix, and never repeats a note. When the guard passes 2 s it is handed to a detached `bbyu harness hook guard`, and its notes arrive at the next prompt. |
| prompt-submit | Prints what the background guard and the turn-end hunt left, at most three lines. |
| turn-end | Snapshots the working tree; prints nothing. When the turn (since the previous turn-end, or the baseline) added or changed test files of a suite that can run single files, it queues them and starts one detached `bbyu harness hook hunt`, which runs `bbyu flake hunt` on them within `flake.hook_budget_s` (60 s). Each classed flake becomes one note for the next prompt: the class, the test, the repro id and the fix; a clean hunt says nothing (`bbyu change diff` shows it). A turn that ends while a queued hunt has not started adds its files to it. Above `ab.max_load`, or while another bbyu process holds the suite (a run leaves `.bbyu/holds/<suite>.<pid>.<n>` while it runs), no hunt starts and the next prompt gets one line saying why. Without a session-start baseline nothing is hunted. |

Each entry below records the stdin fields bbyu reads, the envelope it prints and
where the adapter lives, with the date it was checked against the harness's
documentation.

## Claude Code

Checked 2026-12-20 against https://code.claude.com/docs/en/hooks, and on 2026-12-22 against https://code.claude.com/docs/en/plugins-reference for the plugin's `bin/` folder and `${CLAUDE_PLUGIN_ROOT}`.

- Adapter: the plugin in `plugins/claude/` (`hooks/hooks.json`, `.mcp.json`, `skills/bbyu/SKILL.md`, `bin/bbyu`), listed in `.claude-plugin/marketplace.json`: `/plugin marketplace add KoushikDasika/BobsYourUncle`, then `/plugin install bbyu@bobsyouruncle`.
- The plugin needs no bbyu installed. `bin/bbyu` is a POSIX `sh` launcher that runs, in this order: `BBYU_BIN`; a bbyu on `PATH` that is not a launcher; the executable it fetched earlier (`~/.local/share/bbyu/exe/<version>/`, or `exe/<version>/` under `CLAUDE_PLUGIN_DATA` when the home cannot be written); the one mise installed; a download of its own version from the GitHub release, checked against the release's `SHA256SUMS`. `BBYU_NO_DOWNLOAD=1` turns the download off. A hook never waits for a download and never fails: with no executable, session-start starts the fetch in the background and prints one line saying so, and the other hooks print nothing. Any other call (the MCP server, `bbyu` in the Bash tool) waits for the fetch. Releases hold Linux and macOS builds for x64 and arm64; on another platform the launcher says so and the hooks stay quiet.
- Claude Code puts a plugin's `bin/` on the Bash tool's `PATH` only, so the plugin's hooks and its MCP server name the launcher in full. The hooks are in shell form (`"command": "sh \"${CLAUDE_PLUGIN_ROOT}/bin/bbyu\" harness hook … --harness claude"`), which every harness that reads the plugin expands; the MCP server is `"command": "sh"` with the launcher as its first argument. Or run `bbyu harness install claude`, which writes `.claude/settings.local.json` hooks, a `.mcp.json` entry enabled by `enabledMcpjsonServers`, and `.claude/rules/bbyu.md`, all excluded from git. With `--shared` it writes `.claude/settings.json`, `.mcp.json` and a `CLAUDE.md` section instead.
- The hooks `bbyu harness install claude` writes are in exec form (`"command": "bbyu", "args": ["harness", "hook", …]`): with `args`, `command` is resolved on PATH and spawned with no shell, so this route needs bbyu on `PATH`. `enabledMcpjsonServers` and `.claude/rules/*.md` are documented in the settings and hooks references.
- stdin: `session_id`, `prompt_id`, `transcript_path`, `cwd`, `scratchpad_dir`, `permission_mode`, `effort`, `hook_event_name` (and `agent_id`, `agent_type` inside a subagent). On PostToolUse also `tool_name`, `tool_input` (`file_path` for Edit, Write and MultiEdit; `notebook_path` for NotebookEdit; `command` for Bash), `tool_response` and `tool_use_id`. On SessionStart also `source` (`startup`, `resume`, `clear`, `compact`).
- Envelope: `{"hookSpecificOutput":{"hookEventName":"<Event>","additionalContext":"…"}}` on SessionStart, PostToolUse and UserPromptSubmit. PostToolUse takes context only this way; SessionStart and UserPromptSubmit also accept plain stdout. Stop prints nothing, because a decision or context there can keep the agent working.
- Matchers: PostToolUse on `Edit|Write|MultiEdit|NotebookEdit|Bash`; SessionStart on `startup|resume|clear|compact`.

## Codex

Checked 2026-12-20 against https://developers.openai.com/codex/hooks (now served at learn.chatgpt.com/docs/hooks) and against the JSON schemas built into codex-cli 0.179.0 (`post-tool-use.command.input` and `.output`).

- Adapter: `bbyu harness install codex` writes `.codex/hooks.json`, a marked `[mcp_servers.bbyu]` block in `.codex/config.toml`, and an `AGENTS.md` section. Codex runs project hooks only after you trust them with `/hooks`, and a changed hook needs trusting again.
- Hooks are in shell form (`"command": "bbyu harness hook post-tool --harness codex"`).
- stdin: `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `turn_id`. On PostToolUse also `tool_name`, `tool_use_id`, `tool_input`, `tool_response`, and when present `parent_tool_use_id`, `tool_target_is_remote`, `workspace_cwd`. File edits come as `tool_name: "apply_patch"`, with the patch text in `tool_input.command`. bbyu reads the `*** Add File:`, `*** Update File:`, `*** Move to:` and `*** Delete File:` lines. A `Bash` call names no files, so bbyu asks git which tests changed since the baseline.
- Envelope: `hookSpecificOutput.additionalContext` on PostToolUse (plain stdout is ignored there), SessionStart and UserPromptSubmit. The schema allows `hookEventName`, `additionalContext` and `updatedMCPToolOutput`, and no extra keys. Stop takes JSON only, so bbyu prints nothing. Exit 2 would block, and bbyu never exits 2.
- Matchers: PostToolUse on `apply_patch|Edit|Write|Bash` (Codex also lets `Edit` and `Write` match apply_patch); SessionStart on `startup|resume|clear|compact`.

## OpenCode

Checked 2026-12-20 against https://opencode.ai/docs/plugins/ and https://opencode.ai/docs/mcp-servers/, the plugin type definitions in `@opencode-ai/plugin` 1.18.15, and the opencode 1.18.32 binary.

- Adapter: `bbyu harness install opencode` writes `.opencode/plugins/bbyu/` (`index.js` and a `package.json`). OpenCode loads `.js` files and plugin package directories from `.opencode/plugins/`.
- The documentation pages do not describe the plugin API; its build guide (opencode.ai/build/plugins) returned 404. The shape comes from the published type definitions, and the installed binary was checked to trigger the same hooks. A module exports `{ id, server }`, and `server({ directory, … })` returns hooks. The plugin uses `tool.execute.after` (input `{ tool, sessionID, callID, args }`, output `{ title, output, metadata }`), `chat.message`, `event`, and `experimental.chat.system.transform` (output `{ system: string[] }`). The `v2` entry in that package version has no tool or session hooks, so bbyu does not use it.
- stdin (written by the plugin): `{ "tool": "<name>", "args": { … } }`. The edit and write tools give `args.filePath`.
- Envelope: plain text. The plugin appends a post-tool note to the tool's output, and puts the session-start brief and pending notes into the system prompt.

## Grok Build

Checked 2026-12-20 against https://docs.grok.com/build/features/hooks, /build/features/mcp-servers and /build/features/project-rules (the Terminal UI, `grok`).

- Adapter: `bbyu harness install grok` writes `.grok/hooks/bbyu.json`, `.grok/rules/bbyu.md` and a marked `[mcp_servers.bbyu]` block in `.grok/config.toml`. Project hooks run only in a trusted folder (`/hooks-trust` or `--trust`).
- Hooks are in shell form. Grok also runs Claude-format hooks from `.claude/settings.json`. When `GROK_HOOK_EVENT` is set and `.grok/hooks/bbyu.json` exists, `--harness claude` prints nothing, so a project with both installs gets each note once.
- stdin: `hookEventName`, `sessionId`, `cwd`, `workspaceRoot`; for tool events also `toolName` and `toolInput`. The documentation does not list `toolInput` keys per tool, so bbyu reads the first of `file_path`, `filePath`, `path`, `notebook_path`, `target_file` and `file`. When it finds none, it asks git.
- Envelope: the documentation says stdout is ignored for passive events and documents no context field for the Terminal UI. bbyu prints the Claude envelope, which is what Grok reads from Claude-format hooks; an agent can rely on the rules file, the MCP tools and `bbyu check` whether or not the note shows in band. The desktop Agents Window uses other (snake_case) event names and is not covered.

## HoorayHarness

Checked 2026-12-20 against the source: `lib/hooray_harness/agent/skills/plugins/hooks.ex` and `lib/hooray_harness/tools/policy/hooks/claude_command.ex`; and on 2026-12-22 `plugins/mcp_servers.ex`, `tools/policy/safety/sandbox.ex` and `sandbox/mounts.ex` for where a command finds its programs.

- Adapter: the Claude plugin, loaded as is: `hooray plugin marketplace add KoushikDasika/BobsYourUncle` (a GitHub `owner/repo`, a git URL or a directory), then `hooray plugin install bbyu@bobsyouruncle --yes`. In a checkout of the harness the same commands are `mix hooray.plugin …`. A hook's command runs with `bash -c`, with `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` in its environment; a placeholder in an exec-form `args` entry would be single-quoted and not expanded, which is one reason the plugin's hooks are in shell form.
- bbyu itself comes from mise: `mise use github:KoushikDasika/BobsYourUncle` in the project. An agent's command and the gate run behind the harness's wall through `mise exec`, with a scratch home in place of yours: they see the tools the project's `mise.toml` names and the app's own, never `~/.local/bin` or the plugin's `bin/`. `mise exec` does not install there, so run `mise install` first. The plugin's hooks and MCP server run outside that wall with the app's `PATH`; the launcher finds the bbyu mise installed in mise's data folder, and with none it fetches its own into the plugin's data folder. `bbyu harness install hooray` prints these steps and the verify line; `--write` adds `bbyu check --new` to `hooray.json` `verify.commands`.
- stdin: Claude's keys: `session_id`, `cwd`, `hook_event_name`, `tool_name` (mapped to Claude's tool names), `tool_input` (mapped to Claude's keys, so `file_path`), `tool_response` (`{ "output": … }`), and `prompt`, `source` or `reason` when they apply.
- Envelope: as Claude. HoorayHarness reads `hookSpecificOutput.additionalContext` (or `systemMessage`), and treats plain stdout as context on UserPromptSubmit and SessionStart.

## Anything else, and CI

Use the `AGENTS.md` section, `bbyu check --base origin/main` in the gate, and `bbyu harness mcp`. The gate reads git alone, so it works in a fresh checkout; CI needs the history to find the merge base (`fetch-depth: 0` with `actions/checkout`), and without it the check exits 2 and never passes.
