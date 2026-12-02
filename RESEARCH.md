# Token Saver — Deep Research & Issue Tracker

> **Purpose:** Exhaustive analysis of how AI agents work, where they waste tokens,
> and what tools/automations can fix each problem. This is the master backlog for
> the Token Saver open-source project.
>
> **Last updated:** 2026-12-01
> **Status:** Research complete — ready for prioritization and implementation

---

## Table of Contents

1. [How AI Agents Actually Work (Internals)](#1-how-ai-agents-actually-work)
2. [The Token Economy — Where Money Burns](#2-the-token-economy)
3. [Waste Category 1: Codebase Exploration & Discovery](#3-waste-1-codebase-exploration)
4. [Waste Category 2: MCP & Tool Schema Bloat](#4-waste-2-mcp-tool-schema-bloat)
5. [Waste Category 3: Context Window Inflation](#5-waste-3-context-window-inflation)
6. [Waste Category 4: Retry Loops & Failed Attempts](#6-waste-4-retry-loops)
7. [Waste Category 5: Output Verbosity](#7-waste-5-output-verbosity)
8. [Waste Category 6: Subagent & Delegation Overhead](#8-waste-6-subagent-overhead)
9. [Waste Category 7: Prompt Caching Misses](#9-waste-7-prompt-caching-misses)
10. [Waste Category 8: Redundant Re-computation](#10-waste-8-redundant-re-computation)
11. [Existing Solutions & Competitive Landscape](#11-existing-solutions)
12. [Automation Opportunities — What Token Saver Can Build](#12-automation-opportunities)
13. [Issue Backlog (Prioritized)](#13-issue-backlog)

---

## 1. How AI Agents Actually Work

### 1.1 The Agentic Loop Architecture

Every AI coding agent (Antigravity, Claude Code, Cursor, Windsurf) runs the
same fundamental loop:

```
┌─────────────────────────────────────────────────────────┐
│  TURN N                                                  │
│                                                          │
│  INPUT to LLM:                                           │
│  ┌──────────────────────────────────────────────────┐    │
│  │ System Prompt          (~2,000-8,000 tokens)     │    │
│  │ Tool Definitions       (~3,000-30,000 tokens)    │    │
│  │ Rules / Skills loaded  (~500-5,000 tokens)       │    │
│  │ Conversation History   (~0-200,000 tokens)       │    │
│  │   - User messages                                │    │
│  │   - Assistant responses                          │    │
│  │   - Tool calls + tool results (THE BIG ONE)      │    │
│  │ Current user message   (~50-500 tokens)          │    │
│  └──────────────────────────────────────────────────┘    │
│                                                          │
│  OUTPUT from LLM:                                        │
│  ┌──────────────────────────────────────────────────┐    │
│  │ Either: Text response to user                    │    │
│  │ Or:     Tool call (name + JSON arguments)        │    │
│  │ Or:     Both                                     │    │
│  └──────────────────────────────────────────────────┘    │
│                                                          │
│  IF tool call → Harness executes → captures output       │
│              → appends to history → GOTO TURN N+1        │
│  IF text only → display to user → WAIT for next input    │
└─────────────────────────────────────────────────────────┘
```

**Key insight:** The ENTIRE history (system prompt + tools + all previous turns)
is re-sent on EVERY turn. This is why costs compound quadratically in long
agentic sessions.

### 1.2 What Gets Sent Per Turn (Token Breakdown)

| Component | Tokens | Sent every turn? | Can be optimized? |
|-----------|--------|:-:|:-:|
| System prompt | 2,000–8,000 | ✅ Always | ⚡ Prompt caching |
| Tool definitions (MCP + built-in) | 3,000–30,000 | ✅ Always | 🔥 HUGE opportunity |
| Rules (AGENTS.md, GEMINI.md) | 500–5,000 | ✅ Always | ⚡ Prompt caching |
| Skills (loaded on demand) | 0–3,000 | Only when activated | ✅ Already optimized |
| Conversation history | 0–200,000+ | ✅ Always (growing) | 🔥 HUGE opportunity |
| Current user message | 50–500 | ✅ | Minimal |
| **Total per turn** | **5,500–246,000+** | | |

### 1.3 How MCP Tools Work

```
Agent (LLM)                    MCP Host/Harness              MCP Server
    │                               │                            │
    │  "I want to call tool X"      │                            │
    │  (structured JSON output)     │                            │
    │──────────────────────────────►│                            │
    │                               │  JSON-RPC request          │
    │                               │───────────────────────────►│
    │                               │                            │
    │                               │  JSON-RPC response         │
    │                               │◄───────────────────────────│
    │                               │                            │
    │  Tool result appended to      │                            │
    │  conversation history         │                            │
    │◄──────────────────────────────│                            │
    │                               │                            │
    │  ENTIRE history re-sent       │                            │
    │  on next LLM call             │                            │
    │──────────────────────────────►│                            │
```

**Critical facts:**
- Tool schemas are injected into EVERY turn's system prompt
- Tool results stay in conversation history FOREVER (until compaction)
- Each MCP server's full tool catalog is eagerly loaded at session start
- A complex tool schema can be 300–1,000 tokens EACH
- Connecting 5 MCP servers with 10 tools each = ~15,000 tokens of schemas per turn

### 1.4 Antigravity-Specific Architecture

Antigravity adds several layers on top of base MCP:

- **Progressive disclosure:** Skills are name+description only until activated
  (saves tokens — good design)
- **Rules hierarchy:** AGENTS.md / GEMINI.md loaded based on CWD traversal
- **Plugin system:** Bundles skills + rules + MCP + hooks into namespaced units
- **Subagents:** Can spawn isolated agents with clean/inherited context
- **Workflows:** Script-driven orchestration with `agent()`, `parallel()`, `pipeline()`
- **Swarms:** Multi-agent coordination via message board

**Antigravity-specific waste vectors:**
- Many installed plugins = many MCP servers = massive tool schema injection
- Subagent spawning includes full system prompt re-send
- Workflow orchestration has coordination overhead tokens
- Rules loaded from multiple hierarchy levels add up

---

## 2. The Token Economy

### 2.1 Real-World Cost Breakdown

Based on industry research and telemetry analysis:

| Session type | Total tokens | Wasted tokens | Waste % | Dollar cost (est.) |
|-------------|-------------|--------------|---------|-------------------|
| Simple bug fix | 50,000 | 20,000 | 40% | $0.15–$0.50 |
| Feature implementation | 200,000 | 100,000 | 50% | $0.60–$2.00 |
| Codebase exploration | 150,000 | 90,000 | 60% | $0.45–$1.50 |
| Complex refactoring | 500,000 | 250,000 | 50% | $1.50–$5.00 |
| Long debugging session | 1,000,000+ | 500,000+ | 50%+ | $3.00–$10.00+ |

### 2.2 Input vs Output Token Ratio

**Agents operate at ~100:1 input-to-output ratio.**

This means for every 1 token the agent generates, it processes 100 tokens of
input (system prompt + tools + history). Optimizing INPUT tokens has 100× more
impact than optimizing output tokens.

### 2.3 Where the 40-50% Waste Goes

```
┌────────────────────────────────────────────────────────────┐
│              TOKEN SPEND BREAKDOWN                         │
│                                                            │
│  ████████████████████░░░░░░░░░░░░░░░░░  30-45%            │
│  Codebase Exploration & Discovery                          │
│  (ls, find, grep, reading whole files)                     │
│                                                            │
│  ██████████████░░░░░░░░░░░░░░░░░░░░░░░  20-30%            │
│  Context Window Inflation                                  │
│  (re-sending history, verbose tool outputs)                │
│                                                            │
│  ██████████░░░░░░░░░░░░░░░░░░░░░░░░░░░  15-25%            │
│  Failed Retry Loops                                        │
│  (wrong patches, repeated errors, dead ends)               │
│                                                            │
│  █████░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░  5-15%             │
│  Background Telemetry & Summaries                          │
│  (agent_summary polls, progress updates)                   │
│                                                            │
│  ████░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░  10-20%            │
│  ACTUAL PROBLEM SOLVING (THE VALUE)                        │
└────────────────────────────────────────────────────────────┘
```

---

## 3. Waste Category 1: Codebase Exploration & Discovery

**Impact: 30-45% of total tokens | Priority: 🔴 CRITICAL**

### 3.1 The Problem

Agents start every task with ZERO structural understanding of the codebase.
They brute-force discovery through text-matching, burning massive tokens.

### 3.2 Specific Waste Patterns

| Pattern | What the agent does | Tokens wasted | Frequency |
|---------|-------------------|--------------|-----------|
| **Directory crawling** | Runs `ls` → `ls src/` → `ls src/components/` → ... 20+ times | ~2,000 | Every new task |
| **Full file dumps** | Reads entire 500-line file to find one function | ~2,000 | 5-15× per task |
| **Grep flooding** | `grep -r "pattern"` returns hundreds of matches | ~3,000 | 3-10× per task |
| **Wrong file reading** | Opens file, realizes it's wrong, opens another | ~1,500 | 2-5× per task |
| **Re-reading files** | Reads same file again 3 turns later (forgot content) | ~2,000 | 2-8× per task |
| **Config file scanning** | Reads package.json, tsconfig.json, etc. one by one | ~1,000 | Every task |
| **Import chain walking** | Follows import → import → import to find definition | ~3,000 | 2-5× per task |

### 3.3 Automation Opportunities

- [x] **ISSUE-01:** Pre-indexed project map (tree + file types + sizes)
- [x] **ISSUE-02:** AST-based symbol index (function/class locations cached) *(Implemented via `src/ast/parser.ts` + `src/ast/symbol-index.ts` + `symbol_lookup` & `file_outline`)*
- [x] **ISSUE-03:** Import/dependency graph pre-computation *(Implemented via `src/ast/dep-graph.ts` + `dep_graph` tool)*
- [x] **ISSUE-04:** "Smart file opener" that reads only the relevant section
- [x] **ISSUE-05:** Project context file (auto-generated `.token-saver/context.md`) *(Implemented in `src/context/project-context.ts`, `project_context` tool & `token-saver init`)*
- [x] **ISSUE-06:** Semantic code search (BM25/TF-IDF, no LLM needed) *(Implemented via `src/ast/semantic-search.ts` + upgraded `search_code`)*

---

## 4. Waste Category 2: MCP & Tool Schema Bloat

**Impact: 2,000–30,000 tokens PER TURN | Priority: 🔴 CRITICAL**

### 4.1 The Problem

Every MCP tool's full JSON schema (name, description, parameters, types,
constraints, examples) is injected into the system prompt on EVERY turn.

### 4.2 The Math

| Scenario | Tools connected | Schema tokens/turn | 30-turn session total |
|----------|:-:|:-:|:-:|
| Minimal (built-in only) | 15 | ~3,000 | ~90,000 |
| Typical developer | 30 | ~8,000 | ~240,000 |
| Power user (many plugins) | 60+ | ~15,000-30,000 | ~450,000-900,000 |

**30,000 tokens per turn × 30 turns = 900,000 tokens just on tool schemas
the agent NEVER uses.**

### 4.3 Specific Issues

| Issue | Description | Impact |
|-------|------------|--------|
| **Eager loading** | ALL tool schemas loaded at session start | Full overhead from turn 1 |
| **Verbose descriptions** | Tool descriptions written for humans, not token-efficient | 2-5× longer than needed |
| **Unused tools** | Agent uses 3-5 tools per turn, but sees 30-60 schemas | 85%+ of schemas are dead weight |
| **Redundant params** | Auth/config params in schemas that could be handled at runtime | Unnecessary token bloat |
| **Dynamic invalidation** | MCP server connect/disconnect breaks prompt cache prefix | Cache misses = full re-billing |
| **Nested object schemas** | Deeply nested JSON schemas with verbose type definitions | Exponential token growth |

### 4.4 Automation Opportunities

- [x] **ISSUE-07:** Dynamic tool filtering — only inject schemas for relevant tools *(Implemented in v0.2 via `token-saver proxy`)*
- [x] **ISSUE-08:** Schema minification — compress tool descriptions & JSON schemas *(Implemented in `src/proxy/sanitizer.ts`)*
- [x] **ISSUE-09:** Tool usage tracking — identify and hide never-used tools *(Implemented via `src/proxy/usage-tracker.ts` + `tool_catalog_status(usage/prune_unused)`)*
- [x] **ISSUE-10:** Lazy tool hydration — meta-tool that loads schemas on demand *(Implemented via `get_tool_schema` + lazy upstream spawning)*
- [x] **ISSUE-11:** Schema deduplication — shared parameter types defined once *(Implemented via `deduplicateSingleSchema` + `deduplicateCatalogSchemas` `$defs`/`$ref` in `src/proxy/sanitizer.ts` & `gateway.ts`)*
- [x] **ISSUE-12:** Tool catalog optimizer proxy (like ToolHive/vMCP) *(Implemented via `src/proxy/gateway.ts`)*

---

## 5. Waste Category 3: Context Window Inflation

**Impact: 20-30% of total tokens | Priority: 🔴 CRITICAL**

### 5.1 The Problem

In an agentic loop, every step COMPOUNDS:
- Turn 1: System + tools + user message = 10K tokens
- Turn 5: Same + 4 turns of tool calls/results = 25K tokens
- Turn 10: Same + 9 turns = 50K tokens
- Turn 20: Same + 19 turns = 100K+ tokens

By turn 20, the agent is re-processing 100K+ tokens of history to generate
a 200-token response. That's a 500:1 ratio.

### 5.2 The Compounding Cost Formula

```
Total input tokens for N turns ≈ N × base_cost + N × (N-1)/2 × avg_turn_size

Example: 20 turns, 5K base, 3K per turn:
  = 20 × 5000 + 20 × 19/2 × 3000
  = 100,000 + 570,000
  = 670,000 tokens
  
But only ~60,000 tokens of ACTUAL NEW CONTENT were added.
The other 610,000 tokens were RE-PROCESSING old history.
```

### 5.3 What Stays in History (And Shouldn't)

| Content type | Stays in history? | Should it? | Tokens wasted |
|-------------|:-:|:-:|:-:|
| Raw `git diff` output | ✅ Forever | ❌ Should be summarized | 2,000-10,000 |
| Full file contents from `read_file` | ✅ Forever | ❌ Should be pruned after use | 1,000-5,000 |
| Test suite output (500+ lines) | ✅ Forever | ❌ Should extract failures only | 2,000-15,000 |
| Build/compile error logs | ✅ Forever | ❌ Should extract error lines only | 1,000-10,000 |
| npm install output | ✅ Forever | ❌ Should be "installed OK" or errors only | 500-5,000 |
| Previous failed patch attempts | ✅ Forever | ⚠️ Should be summarized | 500-2,000 each |
| Intermediate reasoning chains | ✅ Forever | ❌ Should be compacted | 500-3,000 |

### 5.4 Automation Opportunities

- [x] **ISSUE-13:** Automatic context compaction when window exceeds threshold *(Implemented in `src/context/compactor.ts`, `src/tools/context-compact.ts`, and `src/hooks/lifecycle-hook.ts`)*
- [x] **ISSUE-14:** Tool output size limiter (cap output at N tokens, truncate/summarize) *(Implemented via `src/utils/output-guard.ts` + CCR cache spill)*
- [x] **ISSUE-15:** History pruning — drop raw tool outputs after they've been "used" *(Implemented via `pruneConversationHistory()` in `src/context/history-pruner.ts` + `context_compact(action="prune_history")`)*
- [x] **ISSUE-16:** Scratchpad/notepad system — write findings to file, not context *(Implemented via `src/context/scratchpad.ts` + `scratchpad` tool)*
- [x] **ISSUE-17:** Sliding window with sticky summaries for long sessions *(Implemented via `applySlidingWindowWithSticky()` in `src/context/history-pruner.ts` + `context_compact(action="sliding_window")`)*
- [x] **ISSUE-18:** Turn-level token budgeting (hard caps per component) *(Implemented via `allocateTurnBudget()` in `src/context/tracker.ts` + `context_budget(action="turn_budget")`)*

---

## 6. Waste Category 4: Retry Loops & Failed Attempts

**Impact: 15-25% of total tokens | Priority: 🟠 HIGH**

### 6.1 The Problem

When an agent encounters an error, it often:
1. Reads the error
2. Makes a small change
3. Runs the test again
4. Gets a DIFFERENT error (or the same one)
5. Repeats steps 1-4 five or more times

Each retry re-sends the ENTIRE growing history.

### 6.2 Common Failure Patterns

| Pattern | Description | Tokens per retry | Typical retries |
|---------|-----------|:--:|:--:|
| **Blind retry** | Same command, same args, hoping for different result | 500-2,000 | 2-3 |
| **Micro-patch loop** | Small code changes without understanding root cause | 1,000-3,000 | 3-7 |
| **Wrong file editing** | Editing wrong file, running test, failing, repeat | 2,000-5,000 | 2-4 |
| **Syntax error cascade** | Fixing one syntax error, creating another | 500-1,500 | 2-5 |
| **Test suite re-run** | Running FULL test suite when only one test matters | 2,000-15,000 | 3-5 |
| **Hallucination spiral** | Agent invents non-existent APIs or patterns | 1,000-5,000 | 2-5 |

### 6.3 The Stochastic Variance Problem

Benchmark studies (SWE-bench) show that identical tasks can differ by **up to
30× in total token consumption** depending on whether the agent hits a
successful trajectory early or falls into a debugging rabbit hole.

### 6.4 Automation Opportunities

- [x] **ISSUE-19:** Duplicate tool call detector — block identical failed calls *(Implemented in `src/guards/loop-guard.ts`, `PreToolUse` hook & `gateway.ts`)*
- [x] **ISSUE-20:** Error classifier — transient (retry with backoff) vs semantic (escalate) *(Implemented via `classifyError()` + `loop_guard`)*
- [x] **ISSUE-21:** Circuit breaker — hard cap on retries per sub-task (e.g., max 5) *(Implemented via mutation-epoch-aware circuit breaker in `LoopGuard`)*
- [x] **ISSUE-22:** Error message compressor — extract only file:line:error from stack traces *(Implemented via `compressStackTrace` in `src/shell/compressor.ts`)*
- [x] **ISSUE-23:** Targeted test runner — run only the specific failing test, not full suite *(Implemented in `src/shell/test-runner.ts` + `smart_test` with framework auto-detection, DependencyGraph impact resolution, and Delta Mode)*
- [x] **ISSUE-24:** Rollback mechanism — revert to last good state instead of piling patches *(Implemented in `src/guards/rollback.ts` + `loop_guard(action="snapshot"|"rollback"|"list_snapshots")`)*

---

## 7. Waste Category 5: Output Verbosity

**Impact: Variable, 70-95% reducible | Priority: 🟠 HIGH**

### 7.1 The Problem

Tool outputs are designed for humans (or for completeness), not for LLM
context efficiency. A 500-line npm install log could be "npm install OK"
(3 tokens vs ~2,000 tokens).

### 7.2 Worst Offenders

| Command/Tool | Typical output size | Useful info | Waste ratio |
|-------------|:--:|:--:|:--:|
| `npm install` | 2,000 tokens | "OK" or error | 99.8% waste |
| `git diff` (10 files) | 5,000-15,000 tokens | File list + key changes | 80-90% waste |
| `git log` | 2,000-5,000 tokens | Recent commits summary | 70-80% waste |
| Test suite output | 2,000-20,000 tokens | Pass/fail + failures | 85-95% waste |
| Build/compile output | 1,000-10,000 tokens | Success or error lines | 90-95% waste |
| `cat` large file | 2,000-10,000 tokens | The 10 lines needed | 95-99% waste |
| `find` / `ls -R` | 500-5,000 tokens | Directory structure | 50-70% waste |
| API response (JSON) | 1,000-10,000 tokens | Specific fields needed | 60-90% waste |
| Stack trace | 500-3,000 tokens | Root cause + first frames | 70-85% waste |

### 7.3 Automation Opportunities

- [x] **ISSUE-25:** Shell output interceptor — compress before entering context *(Implemented via `src/shell/compressor.ts`, `smart_exec`, `token-saver exec`, & `PreToolUse` overwrite)*
- [x] **ISSUE-26:** Git output formatter — structured summaries for diff/log/status *(Implemented via `diff_summary` + `parseGitOutput`)*
- [x] **ISSUE-27:** Test result parser — pass/fail summary with only failure details *(Implemented via `parseTestRunner` in `compressor.ts`)*
- [x] **ISSUE-28:** Build log filter — extract only errors and warnings *(Implemented via `parseBuildLint` in `compressor.ts`)*
- [x] **ISSUE-29:** JSON response pruner — extract only requested fields *(Implemented in `src/utils/json-pruner.ts`, `output-guard.ts`, & `compress_output(mode="json")`)*
- [x] **ISSUE-30:** Stack trace collapser — keep error + top 3 frames only *(Implemented via `compressStackTrace` in `compressor.ts`)*

---

## 8. Waste Category 6: Subagent & Delegation Overhead

**Impact: 5-15% of total tokens | Priority: 🟡 MEDIUM**

### 8.1 The Problem

When agents spawn subagents, each subagent gets its own context window, but:
- The system prompt is re-sent (2,000-8,000 tokens per subagent)
- Tool schemas are re-injected (3,000-15,000 tokens per subagent)
- Parent → child context passing often includes redundant info
- Subagent results, when returned to parent, bloat parent's history
- Background subagents (progress monitoring) run on timers, consuming tokens

### 8.2 Specific Patterns

| Pattern | Tokens wasted | Description |
|---------|:--:|------------|
| System prompt duplication | 2,000-8,000/subagent | Each subagent re-processes identical system prompt |
| Tool schema duplication | 3,000-15,000/subagent | Subagent gets ALL tools, uses 1-2 |
| Over-briefing | 1,000-5,000/subagent | Parent sends too much context in brief |
| Verbose return values | 500-5,000/return | Subagent returns full trace instead of summary |
| Background polling | ~500/poll × N polls | Progress checks that add no value |

### 8.3 Automation Opportunities

- [x] **ISSUE-31:** Subagent tool filtering — subagents only get relevant tool schemas *(Implemented in `src/subagent/tool-scope.ts`, `subagent_scope`, `createLocalMcpServer({ scope })`, `token-saver [proxy] --scope`, and gateway runtime enforcement)*
- [x] **ISSUE-32:** Brief optimizer — minimize context passed to subagents *(Implemented via `optimizeSubagentBrief()` + `subagent_scope(action="optimize_brief")`)*
- [x] **ISSUE-33:** Return value compressor — subagents return only essential results *(Implemented via `compressSubagentReturn()` + `subagent_scope(action="compress_return")`)*
- [x] **ISSUE-34:** Smart delegation routing — use cheaper models for simple subtasks *(Implemented in `src/subagent/model-router.ts`, `subagent_scope(action="route")`, and `token-saver route-task`)*
- [x] **ISSUE-35:** Background poll optimizer — reduce polling frequency, batch updates *(Implemented via `optimizePollingSchedule()` + `deduplicatePollHistory()` + `subagent_scope(action="optimize_poll")`)*

---

## 9. Waste Category 7: Prompt Caching Misses

**Impact: Up to 90% cost reduction when optimized | Priority: 🔴 CRITICAL**

### 9.1 How Prompt Caching Works

Providers (Anthropic, OpenAI, Google) cache the KV attention states for prompt
prefixes. If the beginning of your prompt matches a cached prefix, those tokens
are billed at 10-25% of normal rate and skip prefill computation.

**Cache hit = 75-90% cost reduction on cached portion.**

### 9.2 What Breaks the Cache

| Cache breaker | Impact | Fixability |
|--------------|--------|:--:|
| Dynamic timestamps in system prompt | Invalidates entire prefix | ✅ Easy — move to end |
| MCP server connect/disconnect | Changes tool definition block | ⚠️ Needs stable ordering |
| Tool schema ordering changes | Prefix mismatch | ✅ Sort deterministically |
| Session-specific variables in system | Breaks prefix match | ✅ Move to user message |
| Plugin enable/disable mid-session | Changes available tools | ⚠️ Hard to fix |
| Rules changing based on CWD | Alters early system context | ⚠️ Moderate difficulty |

### 9.3 Automation Opportunities

- [x] **ISSUE-36:** Prompt structure optimizer — ensure static-first, dynamic-last ordering *(Implemented in `src/cache/prompt-optimizer.ts` + `prompt_cache`)*
- [x] **ISSUE-37:** Tool schema stabilizer — deterministic ordering to maximize cache hits *(Implemented via `stabilizeTools()` + sorted gateway schemas)*
- [x] **ISSUE-38:** Cache hit rate monitor — track and alert on cache miss spikes *(Implemented via `CacheHitMonitor` in `prompt-optimizer.ts`)*
- [x] **ISSUE-39:** Dynamic content isolator — quarantine changing content to prompt suffix *(Implemented via `optimizePromptPayload()`)*

---

## 10. Waste Category 8: Redundant Re-computation

**Impact: Varies, 100% eliminable | Priority: 🟡 MEDIUM**

### 10.1 The Problem

Agents frequently re-compute or re-fetch information they already processed
in the same session:
- Re-reading a file they read 5 turns ago
- Re-analyzing a dependency tree they already mapped
- Re-summarizing code they already understood
- Re-searching for symbols they already found

### 10.2 Common Redundancies

| Redundancy | Frequency per session | Tokens per repeat |
|-----------|:--:|:--:|
| Re-reading same file | 2-8× | 500-2,000 |
| Re-searching same pattern | 2-5× | 300-1,000 |
| Re-analyzing project structure | 2-4× | 1,000-3,000 |
| Re-looking up same symbol/definition | 2-6× | 500-1,500 |
| Re-running same diagnostic command | 2-4× | 500-2,000 |

### 10.3 Automation Opportunities

- [x] **ISSUE-40:** Session-level operation cache (key-value with TTL) *(Disk-backed LRU cache in `src/utils/cache.ts` + `token_cache`)*
- [x] **ISSUE-41:** File content fingerprinting — skip re-read if unchanged *(SHA-256 `FileFingerprintTracker` in `smart_read`, `batch_read` & `PreToolUse` hook)*
- [x] **ISSUE-42:** Computation ledger — log what was computed, check before re-doing *(Implemented via `log_work` / `check_work` in `WorkspaceScratchpad`)*
- [x] **ISSUE-43:** Cross-turn memory — persistent scratchpad for session state *(Persisted in `.token-saver/scratchpad.json` + `SessionStart` hook)*

---

## 11. Existing Solutions & Competitive Landscape

### 11.1 Direct Competitors

| Project | Focus | Approach | Gap Token Saver fills |
|---------|-------|---------|----------------------|
| **token-optimizer-mcp** | File/code compression | Python MCP server, smart chunking | No tool schema optimization, no agent rules |
| **Headroom** | Output compression | Reversible compression (CCR) | Compression-only, no exploration/discovery tools |
| **ToolHive / vMCP** | Tool schema management | Gateway proxy, semantic routing | Enterprise-focused, no file/code tools |
| **Serena (oraios)** | AST code navigation | Tree-sitter symbol extraction | Code-nav only, no compression/caching/diffing |
| **jcodemunch-mcp** | Symbol-level code reading | Symbol extraction MCP | Narrow scope — only code reading |
| **RTK (Rust Token Killer)** | Shell output compression | Terminal interceptor | Shell-only, doesn't address file reading or MCP |
| **Caveman** | Output brevity | Agent prompt skill | Just a prompt instruction, no tooling |
| **Repomix / Aider Repo Maps** | Repo structure mapping | Compressed repo map | Not an MCP server, limited to structure only |
| **ppgranger/token-saver** | CLI output compression | 36 priority-ordered processors, `can_handle()` + ratio fallback, command-chain splitting (`&&`), `clean()` pass, Delta Mode across test/lint runs | CLI-only; add Delta Mode, chain splitting, & K8s/Docker/Terraform processors to our `src/shell/compressor.ts` |

### 11.2 What's Missing in the Market

**No single project combines ALL of:**
1. ✅ Smart file/code reading tools (we have smart_read, symbol_lookup)
2. ✅ Project intelligence (we have project_map, summarize_dir)
3. ✅ Output compression (we have compress_output, diff_summary)
4. ✅ Batch operations (we have batch_read)
5. ✅ Session caching (we have token_cache)
6. ❌ MCP schema optimization (tool filtering, minification)
7. ❌ Context window management (auto-compaction, pruning)
8. ❌ Retry/error intelligence (circuit breakers, dedup)
9. ❌ Prompt cache optimization (prefix stabilization)
10. ❌ Agent behavioral rules that ENFORCE token efficiency
11. ❌ Token usage analytics and reporting
12. ❌ Cross-agent compatibility (Antigravity + Claude + Cursor + Windsurf)

**Token Saver's differentiator: we cover 1-5 already. Building 6-12 makes us
the ONLY comprehensive solution.**

---

## 12. Automation Opportunities — What Token Saver Can Build

### 12.1 Tier 1: Highest Impact (Build First)

| ID | Tool/Feature | Saves | Effort |
|----|-------------|-------|--------|
| **ISSUE-07** | Dynamic tool schema filtering | 10,000-25,000 tokens/session | High |
| **ISSUE-13** | Auto context compaction | 50,000-200,000 tokens/session | High |
| **ISSUE-19** | Duplicate tool call detector | 5,000-30,000 tokens/session | Medium |
| **ISSUE-36** | Prompt prefix optimizer | 75-90% cost reduction via caching | Medium |
| **ISSUE-25** | Shell output interceptor | 5,000-50,000 tokens/session | Medium |

### 12.2 Tier 2: High Impact (Build Second)

| ID | Tool/Feature | Saves | Effort |
|----|-------------|-------|--------|
| **ISSUE-02** | AST-based symbol index | 10,000-30,000 tokens/session | High |
| **ISSUE-05** | Auto-generated project context | 5,000-15,000 tokens/session | Medium |
| **ISSUE-14** | Tool output size limiter | 5,000-20,000 tokens/session | Low |
| **ISSUE-21** | Circuit breaker for retries | 10,000-50,000 tokens/session | Medium |
| **ISSUE-22** | Error message compressor | 3,000-15,000 tokens/session | Low |
| **ISSUE-40** | Session operation cache | 5,000-20,000 tokens/session | Low |

### 12.3 Tier 3: Medium Impact (Build Third)

| ID | Tool/Feature | Saves | Effort |
|----|-------------|-------|--------|
| **ISSUE-03** | Import/dependency graph | 5,000-15,000 tokens/session | High |
| **ISSUE-08** | Schema minification | 3,000-10,000 tokens/turn | Medium |
| **ISSUE-16** | Scratchpad/notepad system | 10,000-50,000 tokens/session | Medium |
| **ISSUE-23** | Targeted test runner | 5,000-30,000 tokens/session | Medium |
| **ISSUE-31** | Subagent tool filtering | 5,000-15,000 tokens/subagent | Medium |
| **ISSUE-34** | Model routing for subtasks | 50-80% cost reduction on subtasks | Low |

### 12.4 Tier 4: Research & Future (Explore)

| ID | Tool/Feature | Potential | Notes |
|----|-------------|----------|-------|
| **ISSUE-10** | Lazy tool hydration meta-tool | Very high | Requires MCP proxy architecture |
| **ISSUE-15** | History pruning middleware | Very high | Requires harness-level integration |
| **ISSUE-17** | Sliding window + sticky summaries | Very high | Needs LLM for summarization |
| **ISSUE-38** | Cache hit rate analytics | Medium | Observability layer |
| **ISSUE-24** | Auto-rollback mechanism | High | Complex state management |

---

## 13. Issue Backlog (Prioritized)

### 🔴 P0 — Critical (Build in v0.2)

| # | Issue | Category | Status |
|---|-------|----------|--------|
| ISSUE-07 | Dynamic tool schema filtering proxy | MCP Bloat | ✅ DONE (`src/proxy/*`, `token-saver proxy`, `token-saver import-mcp`) |
| ISSUE-13 | Auto context compaction at threshold | Context Inflation | ✅ DONE (`src/context/*`, `src/hooks/lifecycle-hook.ts`, `context_compact`) |
| ISSUE-14 | Tool output size limiter (cap tokens) | Context Inflation | ✅ DONE (`src/utils/output-guard.ts` + CCR cache spill across tools & proxy) |
| ISSUE-19 | Duplicate tool call detector & blocker | Retry Loops | ✅ DONE (`src/guards/loop-guard.ts`, `PreToolUse` hook, `gateway.ts`, `loop_guard`) |
| ISSUE-22 | Stack trace / error message compressor | Output Verbosity | ✅ DONE (`compressStackTrace` + `extractErrors` in `src/shell/compressor.ts`) |
| ISSUE-25 | Shell output interceptor middleware | Output Verbosity | ✅ DONE (`token-saver exec`, `smart_exec`, `PreToolUse` overwrite) |
| ISSUE-36 | Prompt structure optimizer for caching | Cache Misses | ✅ DONE (`src/cache/prompt-optimizer.ts`, `prompt_cache`, `token-saver cache-audit`) |

### 🟠 P1 — High (Build in v0.3)

| # | Issue | Category | Status |
|---|-------|----------|--------|
| ISSUE-02 | AST-based symbol index (tree-sitter) | Exploration | ✅ DONE (`src/ast/parser.ts`, `CodebaseSymbolIndex`, `symbol_lookup`, `file_outline`) |
| ISSUE-05 | Auto-generated project context file | Exploration | ✅ DONE (`src/context/project-context.ts`, `project_context`, `token-saver init`) |
| ISSUE-08 | Tool schema minification engine | MCP Bloat | ✅ DONE (`src/proxy/sanitizer.ts`) |
| ISSUE-21 | Circuit breaker for retry loops | Retry Loops | ✅ DONE (`LoopGuard` circuit breaker + `PreToolUse` hook) |
| ISSUE-26 | Git output structured formatter | Output Verbosity | ✅ DONE (`diff_summary` + `parseGitOutput`) |
| ISSUE-27 | Test result parser (pass/fail + failures) | Output Verbosity | ✅ DONE (`parseTestRunner` in `src/shell/compressor.ts`) |
| ISSUE-40 | Session-level operation cache | Re-computation | ✅ DONE (`src/utils/cache.ts` disk-backed LRU + `token_cache`) |
| ISSUE-41 | File content fingerprinting (skip re-reads) | Re-computation | ✅ DONE (`src/utils/file-fingerprint.ts`, `smart_read`, `batch_read`, `PreToolUse` hook) |

### 🟡 P2 — Medium (Build in v0.4)

| # | Issue | Category | Status |
|---|-------|----------|--------|
| ISSUE-03 | Import/dependency graph builder | Exploration | ✅ DONE (`src/ast/dep-graph.ts`, `dep_graph`) |
| ISSUE-06 | Semantic code search (BM25/TF-IDF) | Exploration | ✅ DONE (`src/ast/semantic-search.ts`, upgraded `search_code`) |
| ISSUE-09 | Tool usage tracking + hide unused | MCP Bloat | ✅ DONE (`src/proxy/usage-tracker.ts`, `tool_catalog_status`) |
| ISSUE-10 | Lazy tool hydration meta-tool | MCP Bloat | ✅ DONE (`get_tool_schema` + lazy spawning in `gateway.ts`) |
| ISSUE-16 | External scratchpad/notepad system | Context Inflation | ✅ DONE (`src/context/scratchpad.ts`, `scratchpad`) |
| ISSUE-23 | Targeted test runner (single test) | Retry Loops | ✅ DONE (`src/shell/test-runner.ts`, `smart_test`) |
| ISSUE-28 | Build log error/warning extractor | Output Verbosity | ✅ DONE (`parseBuildLint` in `src/shell/compressor.ts`) |
| ISSUE-31 | Subagent tool scope filtering | Subagent Overhead | ✅ DONE (`src/subagent/tool-scope.ts`, `subagent_scope`, `--scope`) |
| ISSUE-34 | Model routing for cheap subtasks | Subagent Overhead | ✅ DONE (`src/subagent/model-router.ts`, `subagent_scope(route)`) |
| ISSUE-42 | Computation ledger (what was done) | Re-computation | ✅ DONE (`log_work` / `check_work` in `scratchpad`) |

### 🟢 P3 — Low / Research (v0.5+)

| # | Issue | Category | Status |
|---|-------|----------|--------|
| ISSUE-01 | Pre-indexed project map | Exploration | ✅ DONE (project_map) |
| ISSUE-04 | Smart file opener (sections only) | Exploration | ✅ DONE (smart_read) |
| ISSUE-11 | Schema parameter deduplication | MCP Bloat | ✅ DONE (`deduplicateSingleSchema` + `deduplicateCatalogSchemas`) |
| ISSUE-12 | Tool catalog optimizer proxy | MCP Bloat | ✅ DONE (`src/proxy/gateway.ts`) |
| ISSUE-15 | History pruning middleware | Context Inflation | ✅ DONE (`src/context/history-pruner.ts`, `prune_history`) |
| ISSUE-17 | Sliding window + sticky summaries | Context Inflation | ✅ DONE (`applySlidingWindowWithSticky`, `sliding_window`) |
| ISSUE-18 | Turn-level token budgeting | Context Inflation | ✅ DONE (`allocateTurnBudget` in `tracker.ts`, `turn_budget`) |
| ISSUE-20 | Error classifier (transient vs semantic) | Retry Loops | ✅ DONE (`classifyError()` in `src/guards/loop-guard.ts`) |
| ISSUE-24 | Auto-rollback to last good state | Retry Loops | ✅ DONE (`src/guards/rollback.ts`, `loop_guard(snapshot/rollback)`) |
| ISSUE-29 | JSON response field pruner | Output Verbosity | ✅ DONE (`src/utils/json-pruner.ts`, `output-guard.ts`, `compress_output`) |
| ISSUE-30 | Stack trace collapser (frames) | Output Verbosity | ✅ DONE (compress_output) |
| ISSUE-32 | Subagent brief optimizer | Subagent Overhead | ✅ DONE (`optimizeSubagentBrief` in `delegation-optimizer.ts`) |
| ISSUE-33 | Return value compressor | Subagent Overhead | ✅ DONE (`compressSubagentReturn` in `delegation-optimizer.ts`) |
| ISSUE-35 | Background poll optimizer | Subagent Overhead | ✅ DONE (`optimizePollingSchedule` in `delegation-optimizer.ts`) |
| ISSUE-37 | Tool schema stable ordering | Cache Misses | ✅ DONE (`stabilizeTools()` + sorted gateway schemas) |
| ISSUE-38 | Cache hit rate analytics dashboard | Cache Misses | ✅ DONE (`CacheHitMonitor` + `prompt_cache(monitor_status)`) |
| ISSUE-39 | Dynamic content isolator | Cache Misses | ✅ DONE (`optimizePromptPayload()` suffix isolation) |
| ISSUE-43 | Cross-turn persistent memory | Re-computation | ✅ DONE (`scratchpad.json` + `SessionStart` hook) |

---

## Summary Statistics

| Metric | Value |
|--------|-------|
| Total issues identified | 43 |
| Issues implemented (P0-P3) | **43 / 43 (100% complete)** |
| Issues already solved in v0.1 | 5 (project_map, smart_read, compress_output, diff_summary, token_cache) |
| P0 Critical issues | 7 |
| P1 High issues | 8 |
| P2 Medium issues | 10 |
| P3 Low/Research issues | 18 |
| Waste categories mapped | 8 |
| Estimated total addressable savings | 50-90% of agent token spend |
| Competitive products analyzed | 8 |

---

> **Implementation complete (43 / 43):** All P0, P1, P2, and P3 optimizations
> identified in this research document are implemented, integrated across the
> standalone MCP server, Dynamic Tool Filtering Proxy gateway, CLI, and
> Antigravity/Claude lifecycle hooks, and covered by automated tests.
