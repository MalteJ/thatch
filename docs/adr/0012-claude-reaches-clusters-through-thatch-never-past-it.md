# ADR 0012: Claude reaches clusters through Thatch, never past it

**Status:** Proposed · **Date:** 2026-12-08

"Hook up Claude" lets the person's installed Claude Code CLI help in a
context's window: explain what fails, read objects, logs and events, and
propose changes. Thatch gives Claude **tools**, and nothing else: Claude
gets no kubeconfig, no shell and no files, and every change it proposes
is a card in the window that the person applies or rejects. In the UI the
feature is "Hook up Claude" and its panel the **Claude Agent**; Thatch
says that it uses the installed Claude Code CLI, and does not call itself
"Claude Code" nor use its logo (Agent SDK overview, branding).

## Context

A person who debugs a cluster with an LLM today pastes YAML into a chat,
or gives a coding agent `kubectl` and their kubeconfig. The first is
slow; the second gives the model every right the person has, on every
context of the kubeconfig, with nothing between a proposal and a change.

Thatch already holds what is needed for something better: the window's
binding to one context (ADR 0002), access reviews, the dry run → diff →
apply of a change (ADR 0007), and plugins that say what an application's
kinds mean and which actions it has (ADR 0008, ADR 0011).

## Decision

### The CLI, run by the backend, not the TypeScript Agent SDK

The backend (`crates/thatch-agent`) starts the person's `claude` as a
child process in print mode with stream-json in and out:

```
claude -p --input-format stream-json --output-format stream-json --verbose
  --include-partial-messages
  --mcp-config <tmp>/mcp.json --strict-mcp-config
  --tools "" (or the built-ins the person turned on, and Skill)
  --allowedTools mcp__thatch__* [Skill]
  --permission-prompt-tool mcp__thatch__permission --permission-mode default
  --setting-sources "" --settings '{"disableAllHooks":true}'
  [--add-dir <tmp>/skills] --append-system-prompt <rules>
  [--model <m>] (--session-id <uuid> | --resume <transcript.jsonl>)
```

The TypeScript Agent SDK is a library that runs the Claude Code binary
(Agent SDK overview: "A library that runs the Claude Code binary"; the
TypeScript reference: "The SDK bundles a native Claude Code binary for
your platform"). Using it would put a Node runtime, or a compiled
sidecar with a second, bundled CLI, into Thatch, only to speak the same
stream-json protocol to a CLI that headless mode documents for any
program (Run Claude Code programmatically: `--input-format stream-json`,
`--output-format stream-json`, `--include-partial-messages`). The
person already has the CLI, keeps it updated, and has agreed to its
terms; Thatch already finds programs on the login shell's PATH (exec
plugins). So: the CLI from Rust. The cost is that we parse the stream
ourselves; the panel's parser keeps only what the documented messages
carry (`system/init`, `stream_event` text deltas, `assistant`, `user`
tool results, `result` with `total_cost_usd` and `usage`).

`claude` is found on the login shell's PATH (with PATHEXT on Windows),
else in `~/.local/bin`; when it is missing, the setup says so and links
to the install guide. Stop sends SIGTERM to the process group (Windows:
`taskkill /T /F`), which the headless guide documents as ending the
run; a closed or switched window ends its session.

### One session, one window, one context

A session is bound to the window that started it, and through it to the
window's context (ADR 0002): its cluster is the window's binding, which
refuses another context, and a context the person marked read-only
refuses every request but reads. Thatch's MCP server runs in the
backend, on streamable HTTP at `127.0.0.1:<random>/mcp`, with a random
bearer token per session (checked in constant time), loopback `Host`
only and requests with an `Origin` refused, so that no web page can
reach it. One session per window; a second start attaches to it.

### Tools

Thatch's tools, `mcp__thatch__<name>`:

- reads: `list_kinds`, `list`, `get` (without `managedFields`, a `path`
  to read part of an object), `events`, `logs` (tail, previous run),
  `timeline` (an object's life: owner, conditions, containers, events),
  `who_am_i`, `can_i`. A Secret is never shown with its values: its
  `data` and `stringData` become the list of its keys. Answers are cut
  at about 24 000 characters, with a hint how to read less
  (`MAX_MCP_OUTPUT_TOKENS` is 25 000 tokens by default, env vars).
- the plugins' knowledge: `plugin_knowledge` (kinds, status rules,
  glossary), and each action and flow of an active, granted plugin as a
  tool, `action_<plugin>_<id>` and `flow_<plugin>_<id>`, its input
  schema from the action's `ask` steps. Its description says "(action
  id <id>)", so that a plugin's skill can name the action by its id.
- `propose_change({op: create|patch|delete, object|target+patch,
  reason})`: never applies by itself. The server runs it as a dry run
  first (POST, merge PATCH with the object's `resourceVersion`, DELETE
  with `dryRun: ["All"]` and preconditions, ADR 0007); a refusal goes
  back to Claude without bothering the person. Otherwise the window gets
  a card with the diff of before and after; **Apply** makes it, with the
  resourceVersion seen (a conflict is said to Claude), **Edit** lets the
  person change the patch and runs the dry run again, **Reject** takes
  an optional reason. Unanswered after 15 minutes, the card times out.
  A plugin's action works the same way: its card opens the action's own
  steps in the panel, with Claude's answers filled in.
- `permission`: the CLI's permission prompt tool. Claude Code's own
  tools are off; the person may turn on WebFetch and WebSearch per
  context, and each use is a card (Allow once / Deny).
- `skill_file`: a file of a loaded skill, by path.

A read-only context answers `propose_change` and the plugins' tools with
"read-only context, no changes"; the person may also turn proposals off
per context.

Tool calls wait for the person, so the server's per-server `timeout` in
the MCP config and `MCP_TOOL_TIMEOUT` are 30 minutes: HTTP requests
otherwise time out after 60 seconds, and the idle check after 5 minutes
(env vars: `MCP_TOOL_TIMEOUT`, `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`, "A
per-server `timeout` … raises that server's idle window").

Every call is in the session's **audit log** (tool, parameters with
Secret values removed, answer, duration), the panel's Activity tab.

### Authentication: an API key or a cloud provider, never a subscription

The Agent SDK overview says: "Unless previously approved, Anthropic does
not allow third party developers to offer claude.ai login or rate limits
for their products, including agents built on the Claude Agent SDK."
Thatch offers an Anthropic API key, kept in the OS keychain through the
vault (ADR 0002's), or a cloud provider (Bedrock, Vertex AI, Foundry)
that the login shell's environment sets up; the setup says why, in
those words. It checks a key with the Models API (`GET /v1/models`).

To keep the CLI from falling back on the person's own claude.ai login:

- `CLAUDE_CONFIG_DIR` is Thatch's own (`<app data>/claude/config`):
  settings, sessions and credentials live under it (env vars; the
  credentials file and the macOS keychain entry are keyed to it,
  authentication), so the person's login in `~/.claude` is not seen,
  and `~/.claude` is never written;
- the child's environment is the login shell's without any
  `ANTHROPIC_*`, `CLAUDE_*` or `MCP_*` variable, with only the key
  (`ANTHROPIC_API_KEY`) or the provider's variables added. An API key
  comes before a subscription in the documented precedence, and "in
  non-interactive mode (-p), the key is always used when present";
- before the start, `claude auth status --json` must say `api_key` from
  `ANTHROPIC_API_KEY` (or `third_party` with the chosen provider) and
  Thatch's config directory; after the start, the `init` message's
  `apiKeySource` must agree, before anything is shown. Otherwise the
  session is stopped with the reason;
- `--setting-sources ""` loads no user or project settings (no
  `apiKeyHelper`, no hooks), and `disableAllHooks`.

What stays open: managed (policy) settings still apply, as the CLI
documents, and could set an `apiKeyHelper`; the init check would then
stop the session. `--bare`, which never reads OAuth or the keychain, is
not used, because in bare mode Claude has no Skill tool and the skills
of the plugins would not work.

### Skills of plugins

A plugin may bring skills (`contributions.skills`). The skills of the
plugins active in the window's context are written into the session's
temporary directory, `<tmp>/skills/.claude/skills/<name>/…`, which is
passed with `--add-dir` ("When you add a directory with `--add-dir` …
Claude Code loads the skills in that directory's `.claude/skills/`",
skills). The person's `~/.claude/skills` is not touched. The system
prompt lists them. Thatch's own rules are no skill: they are in the
appended system prompt and the tools' descriptions.

### System prompt

`--append-system-prompt` says: the role (the Claude Agent in Thatch),
the context and namespace, that only `mcp__thatch__*` tools reach the
cluster, to read before proposing, never to ask for Secret values, that
changes are proposals the person applies (or, read-only, not at all),
that there is no shell, and what the active plugins and skills are.

### Sessions

A session has an id Thatch chooses (`--session-id`); its transcript is
under Thatch's config directory. "Resume" passes the transcript's path
to `--resume`. The panel keeps the conversation while it is hidden.

### Use from your terminal

The panel can show `claude mcp add --transport http thatch-<context>
<url> --header "Authorization: Bearer <token>"`: the person's own Claude
Code then uses the same tools for this window's session, and changes
still wait for Apply in the window. The token is the session's, ends
with it, and can be revoked. The plugins' skills can be exported to a
folder, or installed into `~/.claude/skills/thatch-<name>/` only after
the window lists the files it will write and the person confirms.

### Not in this version

- **exec**: running a command in a container. When it comes, each
  command is a card the person confirms, with the container and the
  command line shown; never a standing allowance.
- Several sessions per window, or a session across contexts.
- A session that outlives its window.

## Consequences

- The person needs the CLI and an API key or a cloud provider; a
  subscription alone does not do.
- Claude sees what the person's identity may read in one context, less
  Secret values; it changes nothing the person did not apply.
- Plugins become more useful to Claude: their actions are tools, their
  skills its knowledge.
- The stream-json protocol is the CLI's; a change in it is a change
  here. The fake `claude` of the tests plays recorded streams.

## Sources

Read on 2026-12-08 from code.claude.com/docs (Claude Code 2.1.337):

- Agent SDK overview: branding ("Claude Agent", not "Claude Code"), the
  claude.ai login sentence, "A library that runs the Claude Code binary".
- Agent SDK TypeScript reference: the bundled binary, `apiKeySource`
  on the init message, the stream messages' types.
- Run Claude Code programmatically (headless): stream-json, partial
  messages, bare mode, SIGTERM.
- CLI reference: `--tools`, `--allowedTools`, `--mcp-config`,
  `--strict-mcp-config`, `--permission-prompt-tool`,
  `--permission-mode`, `--setting-sources`, `--settings`, `--add-dir`,
  `--append-system-prompt`, `--resume`, `--session-id`, `--bare`.
- Environment variables: `CLAUDE_CONFIG_DIR`, `MCP_TOOL_TIMEOUT`,
  `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`, `MAX_MCP_OUTPUT_TOKENS`, the
  provider variables.
- Authentication: precedence, `claude auth status`, credential storage.
- Errors: what the permission prompt tool must return
  (`{"behavior":"allow","updatedInput":…}` or `{"behavior":"deny",
  "message":…}`). The tool's input is not documented; Thatch reads
  `tool_name` and `input`.
- MCP: HTTP servers, `headers`, tool names `mcp__<server>__<tool>`.
- Skills: skills from `--add-dir` directories.
- Legal and compliance: what products built on Claude Code may say.
