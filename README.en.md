# opencode-codex-tui-auth (`codex-tui`)

[中文 → README.md](README.md)

Magpie / OpenCode provider plugin that runs ChatGPT Codex models through the official `codex app-server` (the same Rust engine backing Codex TUI) with per-account isolated `CODEX_HOME`, enabling **omp, pi, Claude Code, OpenCode**, and any other gateway client to use ChatGPT models with native dynamic tool calls, streaming reasoning summaries, and live session continuation.

## Key Features

- **Client-agnostic**: Exposes standard OpenAI Chat Completions (`@ai-sdk/openai-compatible`) to Magpie so any agent can call `codex-tui/*` models.
- **Native JSON-RPC (`codex app-server`), no PTY scraping**:
  - Uses `isolatedDynamicTools: true` so upstream requests contain only the caller's instructions and tool schemas—no built-in shell/patch tools or prompt pollution.
  - Passes caller tools through native `dynamicTools` + `item/tool/call` callbacks with transparent aliasing for reserved names (`exec`, `wait`, etc.).
  - Parks turns while waiting for client tool outputs to preserve live upstream WebSocket state and prompt cache hits.
  - Replays cold-start or cross-account history via `thread/inject_items` with no paste-size limits.
- **Per-account isolation**: Each account stores its credentials and state under `~/.local/state/codex-tui/accounts/<id>` (`cli_auth_credentials_store = "file"`) and inherits Magpie's per-account proxy configuration automatically.
- **Flexible sign-in**: ChatGPT Device Code (recommended for headless VPS), browser OAuth, or importing an existing `~/.codex/auth.json`.
- **Live models & quota**: Discovers models and reasoning efforts via `model/list` and reads subscription rate limits via `account/rateLimits/read`.
- **Auto-install CLI**: Requires official `codex` CLI `>= 0.180.0`, with automatic platform binary download via Magpie's `auth.cli` hook when missing.

## Usage

```bash
magpie plugin add /path/to/opencode-codex-tui-auth
# or from GitHub:
magpie plugin add github:Boomboomdunce/opencode-codex-tui-auth
```

Add an account under **Providers → Add → Codex (codex TUI)**, then pick `codex-tui/<model>` from any agent.

## Development & Tests

Zero external runtime dependencies; compatible with Node.js >= 22 and Bun:

```bash
npm run check
npm test
bun test test/*.test.mjs
```

## License

MIT
