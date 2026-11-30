<p align="center">
  <h1 align="center">🪙 Token Saver</h1>
  <p align="center">
    <strong>Cut your AI agent token costs by 50-90%</strong>
  </p>
  <p align="center">
    An MCP server & toolkit that gives AI agents (Antigravity, Claude, Cursor, Copilot)
    smarter, more efficient tools for codebase exploration, file reading, and output processing.
  </p>
</p>

<p align="center">
  <a href="#-quick-start">Quick Start</a> •
  <a href="#-tools">Tools</a> •
  <a href="#-how-it-works">How It Works</a> •
  <a href="#-installation">Installation</a> •
  <a href="#-contributing">Contributing</a>
</p>

---

## 🤔 The Problem

AI coding agents waste **massive** amounts of tokens on routine operations:

| What agents do today | Tokens wasted |
|---------------------|--------------|
| Run `ls` 20 times to explore a project | ~2,000 tokens |
| `read_file` on a 500-line file to find one function | ~2,000 tokens |
| `grep` + `read_file` × 5 to find a definition | ~5,000 tokens |
| Raw `git diff` output for 10 changed files | ~8,000 tokens |
| Full build log piped into context | ~15,000 tokens |
| Re-analyzing the same file across conversation turns | ~2,000+ tokens/turn |

**Token Saver replaces all of these with compact, targeted alternatives.**

## ⚡ Quick Start

### Option 1: Dynamic Tool Filtering Proxy (Biggest Savings — 80-97% schema reduction!)

If you connect multiple MCP servers (GitHub, Supabase, Firebase, Slack, etc.),
auto-migrate them behind Token Saver's gateway with one command:

```bash
# Auto-detects Antigravity/Claude/Cursor mcp_config.json, creates ~/.token-saver/proxy.json,
# backs up your config, and routes everything through Token Saver's 5 gateway tools:
npx token-saver import-mcp --apply --lazy
```

Or configure `token-saver proxy` manually:

```json
{
  "mcpServers": {
    "token-saver": {
      "command": "npx",
      "args": ["-y", "token-saver", "proxy"]
    }
  }
}
```

### Option 2: Standalone Mode (Works with any MCP client)

Add to your MCP config (`mcp_config.json`, `claude_desktop_config.json`, etc.):

```json
{
  "mcpServers": {
    "token-saver": {
      "command": "npx",
      "args": ["-y", "token-saver"]
    }
  }
}
```

### Option 2: Antigravity Plugin

Copy the `plugin/` directory to your Antigravity plugins folder:

```bash
# Global install (all projects)
cp -r plugin/ ~/.gemini/config/plugins/token-saver/

# Per-project install
cp -r plugin/ .agents/plugins/token-saver/
```

### Option 3: Clone & Build

```bash
git clone https://github.com/amitsah/token-saver.git
cd token-saver
npm install
npm run build
```

Then point your MCP config to the built binary:

```json
{
  "mcpServers": {
    "token-saver": {
      "command": "node",
      "args": ["/path/to/token-saver/dist/index.js"]
    }
  }
}
```

## 🛠 Tools

### 📁 `project_map`
> *Replaces 10-50 directory exploration calls*

Generate a complete project structure map in one call. Respects `.gitignore`,
shows file types and sizes.

```
Agent: "Show me the project structure"
Before: ls → ls src/ → ls src/components/ → ls src/utils/ → ... (20 calls)
After:  project_map (1 call, same info)
```

### 📖 `smart_read`
> *60-90% fewer tokens than full file reads*

Read only what you need: specific line ranges, regex pattern matches,
head/tail, or stripped versions without comments and blank lines.

```
Agent: "Show me the handleAuth function"
Before: read_file auth.ts (500 lines, ~2000 tokens)
After:  smart_read auth.ts pattern="handleAuth" (20 lines, ~80 tokens)
```

### 🔍 `symbol_lookup`
> *Replaces grep + read_file combos*

Find function, class, type, or variable definitions across the codebase.
Returns the definition with minimal context.

```
Agent: "Where is UserService defined?"
Before: grep -r "class UserService" → read_file x.ts → read_file y.ts
After:  symbol_lookup "UserService" kinds=["class"] (1 call)
```

### 🗜 `compress_output`
> *70-95% reduction on verbose output*

Automatically compresses logs, error traces, command output. Modes:
auto-detect, dedup, errors-only, stack-trace collapse, head+tail.

```
Agent: "Run the tests and tell me what failed"
Before: 500-line test output dumped into context (~2000 tokens)
After:  compress_output → 15-line error summary (~60 tokens)
```

### 🔎 `search_code`
> *Compact search results with context*

Search for code patterns with file:line references and minimal context.
Much more efficient than grep output.

### 📊 `summarize_dir`
> *Instant directory intelligence*

Get file counts by type, total size, detected frameworks, and key files
without reading anything.

### 📚 `batch_read`
> *N files in 1 call*

Read sections from multiple files in a single request. Eliminates N-1
round-trip tool calls.

### 📝 `diff_summary`
> *80-95% smaller than raw git diff*

Structured git change summary: files changed, additions/deletions,
change locations — without the verbose unified diff.

### 💾 `token_cache`
> *Zero re-computation*

Store and retrieve computed results across conversation turns. Cache
analysis results, summaries, or any data you'll need again.

## 🧠 How It Works

Token Saver is an [MCP (Model Context Protocol)](https://modelcontextprotocol.io/)
server. When connected to an AI agent:

1. **Tool Discovery** — The agent sees Token Saver's tools alongside its built-in ones
2. **Smart Routing** — The agent's rules (from `AGENTS.md`) guide it to prefer
   Token Saver tools over wasteful alternatives
3. **Compact Responses** — Every tool is designed to return the minimum tokens
   needed, with savings metrics included in the output

```
┌──────────────┐     MCP/stdio     ┌──────────────────┐
│  AI Agent    │◄──────────────────►│  Token Saver     │
│  (Antigravity│     Tools:        │  MCP Server      │
│   Claude,    │  project_map      │                  │
│   Cursor)    │  smart_read       │  ┌─────────────┐ │
│              │  symbol_lookup    │  │ LRU Cache   │ │
│              │  compress_output  │  │ (500 entries)│ │
│              │  search_code      │  └─────────────┘ │
│              │  batch_read       │                  │
│              │  diff_summary     │  ┌─────────────┐ │
│              │  token_cache      │  │ Gitignore   │ │
│              │  summarize_dir    │  │ Aware       │ │
└──────────────┘                   │  └─────────────┘ │
                                   └──────────────────┘
```

## 📊 Expected Savings

Based on typical coding agent sessions:

| Session type | Before | After | Savings |
|-------------|--------|-------|---------|
| Codebase exploration | ~15,000 tokens | ~3,000 tokens | **80%** |
| Bug investigation | ~20,000 tokens | ~5,000 tokens | **75%** |
| Code review | ~25,000 tokens | ~8,000 tokens | **68%** |
| Build/test debugging | ~30,000 tokens | ~4,000 tokens | **87%** |

## 🤝 Contributing

We welcome contributions! See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

### Ideas for future tools:
- 🌳 **AST-powered reading** — Tree-sitter based precise symbol extraction
- 🔗 **Dependency graph** — Map imports/exports across the project
- 📈 **Context budget tracker** — Real-time token usage dashboard
- 🧪 **Test result summarizer** — Smart test output compression
- 🔄 **Change impact analyzer** — Predict affected files from a change

## 📄 License

MIT — see [LICENSE](LICENSE)

## ⭐ Star History

If Token Saver saves you tokens (and money!), consider giving it a star!
