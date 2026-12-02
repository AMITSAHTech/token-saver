---
name: token-saver
description: >-
  Token optimization toolkit for AI agents. Provides tools that dramatically
  reduce token consumption: smart file reading, project mapping, symbol lookup,
  output compression, batch operations, and session caching. Use when working
  with any codebase to cut token costs by 50-90%.
---

# Token Saver

An MCP server that provides token-saving tools for AI agents. Install it once,
and every conversation automatically uses more efficient codebase exploration,
file reading, and output processing.

## Available Tools

| Tool | What it does | Token savings |
|------|-------------|---------------|
| `project_map` | Full project tree in one call | Replaces 10-50 `ls` calls |
| `project_context` | Auto-generated `.token-saver/context.md` repo summary | Replaces manifest + `ls` cold starts |
| `smart_read` | Read specific file sections | 60-90% vs full reads |
| `symbol_lookup` | Cached AST symbol finder with exact spans | Replaces grep + read_file |
| `file_outline` | AST structural outline of a file (~150 tok) | 85-95% vs reading full file |
| `dep_graph` | Import graph, impact analysis & cycle detection | Eliminates import-chain walking |
| `search_code` | Ranked BM25+AST semantic & exact code search | 70-85% vs grep dumps |
| `compress_output` | Compress logs/errors/traces | 70-95% reduction |
| `summarize_dir` | Directory intelligence summary | Replaces manual exploration |
| `batch_read` | Multi-file read in one call | Eliminates N-1 round-trips |
| `diff_summary` | Structured git diff summary | 80-95% vs raw diff |
| `token_cache` | Session result caching | Eliminates re-computation |
| `context_compact` | Compact transcripts & save/resume checkpoints | 70-95% history reduction |
| `context_budget` | Track session context pressure & top consumers | Prevents context rot |
| `scratchpad` | External goals, todos, verified facts & work ledger | Eliminates history re-narration |
| `loop_guard` | Detect duplicate failed retries, classify errors, snapshot/rollback good states | Eliminates retry storms |
| `smart_exec` | Run shell commands with automatic domain-aware compression | 70-95% terminal savings |
| `smart_test` | Targeted single-file/single-test runner with Delta Mode | 75-95% test loop savings |
| `subagent_scope` | Role/task tool scoping, model tier routing, brief/return compression & poll backoff | 60-92% subagent cost savings |
| `prompt_cache` | Audit/optimize prompts & schemas for KV cache hits | Up to 90% cached input discount |

### Dynamic Tool Filtering Gateway Tools (when running `token-saver proxy`)

| Tool | What it does | Token savings |
|------|-------------|---------------|
| `discover_tools` | BM25 + synonym search across gated MCP tools | 80-97% schema reduction/turn |
| `get_tool_schema` | JIT compact parameter signature hydration | ~75% smaller than raw JSON schema |
| `call_upstream_tool` | Execute any gated tool + output token cap guard | Prevents context floods |
| `batch_call_tools` | Parallel/sequential multi-tool execution | Eliminates N-1 round-trips |
| `tool_catalog_status` | Live savings, usage analytics, prune unused, pin/unpin | Observability & pruning |

## When to Use Each Tool

### Starting a new codebase exploration
1. `project_context` → read compact stack, commands & modules summary first
2. `project_map` → get the full tree in one call when deeper paths are needed
3. `summarize_dir` → understand key directories without opening files
4. `dep_graph` → map imports, reverse dependents & impacted tests
5. `symbol_lookup` / `file_outline` → inspect definitions & file structure

### Reading & editing code
- Need part of a file → `smart_read` with line ranges or patterns (SHA-256 skips unchanged re-reads)
- Need multiple files → `batch_read`
- Before risky edits / after green tests → `loop_guard(action="snapshot")`, and `rollback` if retries fail

### Testing, shell & outputs
- Iterating on tests → `smart_test` (targets impacted files + Delta Mode)
- Running builds/commands → `smart_exec`
- Compressing verbose logs or JSON → `compress_output` (`mode="auto"` or `"json"`)
- Git changes → `diff_summary`

### Context, memory, caching & subagents
- Store/retrieve intermediate payloads → `token_cache`
- Externalize plans, facts & completed steps → `scratchpad`
- Prune history / monitor turn budget → `context_compact`, `context_budget`
- Scope subagent tools, route models, compress briefs/returns & back off polls → `subagent_scope`
- Audit prompt-cache stability → `prompt_cache`
