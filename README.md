<p align="center">
  <h1 align="center">🪙 Token Saver</h1>
  <p align="center">
    <strong>Cut your AI agent token costs by 50-90%</strong>
  </p>
  <p align="center">
    An MCP server, dynamic tool-filtering proxy, lifecycle hook suite, and CLI toolkit
    that slashes input, schema, exploration, execution, and subagent token waste for
    Antigravity, Claude Code, Cursor, Windsurf, and any MCP-compatible assistant.
  </p>
</p>

<p align="center">
  <a href="#-quick-start">Quick Start</a> •
  <a href="#-built-in-mcp-tools-20">Tools</a> •
  <a href="#-dynamic-tool-filtering-proxy">Proxy Gateway</a> •
  <a href="#-cli--lifecycle-hooks">CLI & Hooks</a> •
  <a href="#-how-it-works">How It Works</a> •
  <a href="#-contributing">Contributing</a>
</p>

---

## 🤔 The Problem

AI coding agents burn **40-60%+ of their token budget** on avoidable overhead:

| What agents waste tokens on | Typical waste | How Token Saver eliminates it |
|-----------------------------|--------------|-------------------------------|
| Eager-loading 30-100+ MCP tool schemas per turn | 3,000-30,000 tokens/turn | **Dynamic Tool Filtering Proxy** (5 compact meta-tools, 80-97% schema reduction) |
| Crawling directories & reading whole 500-line files | 2,000-10,000 tokens | `project_context`, `project_map`, `file_outline`, `smart_read`, `symbol_lookup`, `dep_graph` |
| Dumping raw test, build, install, diff & JSON logs | 2,000-20,000 tokens | `smart_test` (Delta Mode), `smart_exec`, `compress_output` (JSON pruner), `diff_summary` |
| Quadratic history re-send & duplicate file reads | 20-30% of session spend | `context_compact` (`prune_history`, `sliding_window`), `context_budget`, SHA-256 fingerprinting |
| Blind retry loops & broken patch piling | 2,000-15,000 tokens/loop | `loop_guard` (error classifier, circuit breaker, good-state `snapshot`/`rollback`) |
| Subagent schema bloat & frontier overuse on trivial tasks | 3,000-15,000 tokens/agent | `subagent_scope` (role/task tool scoping, economy model routing, brief/return/poll optimizers) |
| Broken KV prompt-cache prefixes | Up to 90% cost spike | `prompt_cache`, `cache-audit`, deterministic schema sorting |

All **43 token-optimization issues** mapped in [RESEARCH.md](RESEARCH.md) are implemented and tested.

---

## ⚡ Quick Start

### Option 1: Dynamic Tool Filtering Proxy (Biggest Savings — 80-97% Schema Reduction)

If you use multiple MCP servers (GitHub, Postgres, Supabase, Firebase, Slack, etc.), auto-migrate them behind Token Saver's gateway in one command:

```bash
# Auto-detects Antigravity/Claude/Cursor mcp_config.json, creates ~/.token-saver/proxy.json,
# backs up your config, and routes everything through Token Saver's 5 gateway meta-tools:
npx token-saver import-mcp --apply --lazy
```

Or configure `token-saver proxy` manually in your MCP config:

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

Expose all 20 built-in Token Saver tools directly (see [plugin/mcp_config.json](plugin/mcp_config.json)):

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

For restricted subagents, pass `--scope <role>` (e.g. `explorer`, `coder`, `tester`, `reviewer`, `minimal`) or `--read-only`:

```bash
npx token-saver --scope explorer --read-only
```

### Option 3: Antigravity / Claude Code Plugin + Lifecycle Hooks

Copy `plugin/` to your Antigravity plugins directory and install the autonomous lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`):

```bash
# Global plugin install (all projects)
cp -r plugin/ ~/.gemini/config/plugins/token-saver/

# Per-project plugin install
cp -r plugin/ .agents/plugins/token-saver/

# Auto-install lifecycle hooks (budget alerts, duplicate-read/loop blocking, optional shell wrapping)
npx token-saver install-hooks --intercept-shell
```

See [plugin/hooks.example.json](plugin/hooks.example.json), [plugin/rules/AGENTS.md](plugin/rules/AGENTS.md), and [plugin/skills/token-saver/SKILL.md](plugin/skills/token-saver/SKILL.md).

### Option 4: Clone & Build From Source

```bash
git clone https://github.com/amitsah/token-saver.git
cd token-saver
npm install
npm run build
npm test
```

Point your MCP client to the built binary:

```json
{
  "mcpServers": {
    "token-saver": {
      "command": "node",
      "args": ["/path/to/token-saver/dist/cli.js"]
    }
  }
}
```

---

## 🛠 Built-in MCP Tools (20)

### Exploration, AST & Dependency Analysis

| Tool | What it does | Token savings |
|------|-------------|---------------|
| `project_context` | Auto-generated `.token-saver/context.md` stack, scripts & exported modules summary | Eliminates cold-start `ls` + manifest reads |
| `project_map` | Gitignore-aware project tree with file types & sizes in one call | Replaces 10-50 `ls`/`find` calls |
| `summarize_dir` | Directory counts, detected frameworks & key files without reading contents | Replaces manual dir exploration |
| `file_outline` | AST structural outline of a file (classes, functions, signatures, spans) | 85-95% vs reading whole file |
| `symbol_lookup` | Cached TypeScript/multi-language AST symbol finder with exact line ranges | Replaces `grep` + `read_file` chains |
| `dep_graph` | Import graph, transitive reverse-impacted tests, and cycle detection | Eliminates manual import walking |
| `search_code` | Ranked BM25+AST semantic search & exact/regex code search | 70-85% vs raw grep dumps |
| `smart_read` | Targeted line ranges, regex pattern matches, comment-stripping, SHA-256 skip unchanged | 60-90% vs full file reads |
| `batch_read` | Multi-file section reading + unchanged-file fingerprint deduplication | Eliminates N-1 round-trips |

### Shell Execution, Targeted Testing & Output Compression

| Tool | What it does | Token savings |
|------|-------------|---------------|
| `smart_test` | Auto-detects `vitest`/`jest`/`pytest`/`go`/`cargo`/`flutter`, targets impacted tests via `dep_graph`, runs Delta Mode (`[NEW]`/`[RESOLVED]`/`[UNCHANGED]`) | 75-95% test-loop savings |
| `smart_exec` | Executes shell commands with domain-aware ANSI/progress/build/test compression | 70-95% terminal output savings |
| `compress_output` | Compresses verbose logs, stack traces, diffs & JSON (`keep_fields`/`drop_fields` field pruner) | 70-95% reduction |
| `diff_summary` | Structured git diff statistics, hunks & key changes without verbose patch dumps | 80-95% vs raw `git diff` |

### Context, Memory, Caching & Resilience

| Tool | What it does | Token savings |
|------|-------------|---------------|
| `token_cache` | Disk-backed LRU session cache & CCR overflow payload retrieval (`cacheGet`/`cacheSet`) | Eliminates re-computation |
| `scratchpad` | Persistent workspace goals, todos, verified facts, & computation ledger (`log_work`/`check_work`) | Prevents cross-turn re-narration |
| `context_compact` | Deterministic transcript compaction, `prune_history`, `sliding_window` + sticky summaries, checkpoint save/resume | 70-95% history reduction |
| `context_budget` | Monitors session pressure (`healthy`/`warning`/`critical`) and computes `turn_budget` per-component allocations | Prevents context rot |
| `loop_guard` | Duplicate failed-call blocker, transient vs semantic error classifier, circuit breaker, good-state `snapshot`/`rollback` | Eliminates retry storms & patch piling |
| `prompt_cache` | Reorders prompts static-first/dynamic-last, checks workspace cache breakers, monitors hit rates | Up to 90% KV cache savings |
| `subagent_scope` | Role/task tool scoping (`explorer`/`coder`/`tester`/`reviewer`), economy/standard/frontier model routing, brief/return compressors & poll backoff | 60-92% subagent cost savings |

---

## 🌐 Dynamic Tool Filtering Proxy

When running `token-saver proxy` (supporting `hybrid`, `gateway`, and `dynamic` exposure modes):

| Gateway Meta-Tool | Purpose |
|-------------------|---------|
| `discover_tools` | Zero-dependency BM25 + domain-synonym + trigram search across all gated MCP tools |
| `get_tool_schema` | On-demand compact signature / minified JSON hydration with `$defs`/`$ref` parameter deduplication |
| `call_upstream_tool` | Routes calls to connected or lazily spawned upstreams + LoopGuard + reversible JSON/CCR output capping |
| `batch_call_tools` | Executes multiple upstream or local calls in parallel in a single turn |
| `tool_catalog_status` | Live schema savings metrics, prefix hash, pin/unpin, usage analytics, and `prune_unused` |

---

## 💻 CLI & Lifecycle Hooks

```bash
token-saver                                      # Start standalone MCP server on stdio
token-saver --scope explorer --read-only         # Start standalone MCP server restricted to read-only explorer tools
token-saver proxy [options]                      # Start Dynamic Tool Filtering Proxy (--mode hybrid|gateway|dynamic, --scope, --task)
token-saver import-mcp [--apply --lazy]          # Import Antigravity/Claude/Cursor MCP config into proxy.json
token-saver init [dir]                           # Generate .token-saver/context.md repo summary
token-saver exec [--b64 <b64> | -- <cmd>]        # Run a shell command with domain-aware output compression
token-saver compact <file> [--analyze]           # Compact or analyze a .jsonl/.json/.md transcript offline
token-saver route-task "<task>" [--role <role>]  # Recommend economy/standard/frontier model tier for a subtask
token-saver cache-audit [dir]                    # Audit workspace rules & configs for KV prompt-cache breakers
token-saver install-hooks [--project] [--intercept-shell]  # Install Antigravity hooks.json
token-saver stats [--config <path>]              # Measure raw vs gateway schema tokens/turn
```

---

## 🧠 How It Works

```
┌──────────────┐     MCP/stdio     ┌────────────────────────────────────────┐
│  AI Agent    │◄──────────────────►│           Token Saver (MCP / Proxy)    │
│ (Antigravity,│   20 Local Tools  │  • AST / DepGraph / BM25 Search         │
│  Claude,     │   or 5 Gateway    │  • Reversible Output Guard & JSON Pruner│
│  Cursor,     │   Meta-Tools      │  • LoopGuard + Snapshot Auto-Rollback   │
│  Windsurf)   │                   │  • Subagent Scoper & Model Router       │
└──────┬───────┘                   │  • Disk LRU Cache + Scratchpad Memory   │
       │                           └───────────────┬────────────────────────┘
       │ Lifecycle Hooks                           │ Lazy / Sandboxed MCP
       ▼                                           ▼
┌──────────────┐                   ┌────────────────────────────────────────┐
│  CLI Hook    │                   │ Upstream MCPs (GitHub, Postgres, etc.) │
│  Pre/Post    │                   └────────────────────────────────────────┘
└──────────────┘
```

---

## 📊 Expected Savings

| Session type | Without Token Saver | With Token Saver | Typical Reduction |
|--------------|---------------------|------------------|-------------------|
| Multi-MCP tool schemas | ~15,000-30,000 tok/turn | ~500-1,500 tok/turn | **80-97%** |
| Codebase exploration | ~15,000 tokens | ~2,500 tokens | **~83%** |
| Build/test retry debugging | ~30,000 tokens | ~4,000 tokens | **~87%** |
| Subagent delegation & polling | ~12,000 tok/worker | ~1,500-3,000 tok/worker | **60-90%** |

---

## 🤝 Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, architecture overview, and style guidelines.

## 📄 License

MIT — see [LICENSE](LICENSE).
