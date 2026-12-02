# Token Saver — Agent Rules

## Token Efficiency Guidelines

When this plugin is active, follow these rules to minimize token consumption:

### File Reading
- **ALWAYS** use `file_outline` before reading an unfamiliar large file (>150 lines),
  then call `smart_read` on only the exact `[startLine, endLine]` range needed.
- **ALWAYS** prefer `smart_read` over `read_file` when you only need part of a
  file (specific lines, a function, or a pattern match).
- **ALWAYS** use `batch_read` when you need to read sections from 2+ files
  instead of making separate `read_file` calls.
- **NEVER** read an entire large file (>200 lines) unless you truly need every
  line. Use `smart_read` with `head`, `tail`, `start_line/end_line`, or
  `pattern` to get just what you need.

### Codebase Exploration
- **ALWAYS** call `project_context` (or read `.token-saver/context.md` if present)
  FIRST when starting in a repository to get stack, commands, and exported modules
  in a single ~500-1000 token call.
- **ALWAYS** use `project_map` when you need a deeper file tree instead of
  running multiple `ls`, `find`, or `tree` commands.
- **ALWAYS** use `summarize_dir` before diving into a directory to understand
  its purpose without reading individual files.
- **ALWAYS** use `symbol_lookup` to find function/class/type definitions
  instead of `grep` + `read_file` combos.
- **ALWAYS** use `dep_graph(action="file" | "impact")` to trace imports,
  reverse dependents, or impacted test files instead of manually walking import
  chains.
- **ALWAYS** use `search_code` (supports natural-language `mode="semantic"`
  BM25+AST chunk search as well as exact/regex) instead of `grep` or manual
  file scanning.

### Output Processing & Shell Execution
- **ALWAYS** prefer `smart_test` when iterating on tests after edits so only
  impacted test files (or a single failing test name) run with Delta Mode
  (`[NEW]`/`[RESOLVED]`/`[UNCHANGED]`) instead of re-running the full suite.
- **ALWAYS** prefer `smart_exec` over raw shell commands when running builds,
  tests, `npm install`, or linters so ANSI noise, passing tests, and verbose
  logs are compressed automatically before entering context.
- **ALWAYS** use `compress_output` to process verbose command outputs (build
  logs, test results, error traces) before reasoning about them.
- **ALWAYS** use `diff_summary` instead of raw `git diff` output.

### Caching
- **ALWAYS** check `token_cache` before re-computing expensive analyses or
  summaries that you've already performed in this session.
- **ALWAYS** store important computed results in `token_cache` for later reuse.

### Context Budget & Compaction
- Check `context_budget` when working on long multi-step tasks; if pressure
  reaches `warning` or `critical`, save state with
  `context_compact(action="checkpoint")` or compact transcripts with
  `context_compact(action="compact")`.
- At the start of a continuation session, check `context_compact(action="resume")`
  before re-exploring the codebase from scratch.
- Use `scratchpad` to externalize multi-step plans, verified facts, and
  completed work (`log_work` / `check_work`) instead of repeating plans in
  chat or redoing earlier analyses.

### Loop Guard & Retry Discipline
- **NEVER** repeat the exact same failing tool call or shell command without
  first editing code or changing arguments.
- When a command or tool fails repeatedly, use `loop_guard(action="classify_error", error_text=...)`
  or `symbol_lookup` / `smart_read` on the failing line instead of blind retries,
  and save `loop_guard(action="snapshot")` before risky edits so you can cleanly
  `loop_guard(action="rollback")` instead of piling broken patches.

### Prompt Cache Hygiene
- Never embed volatile timestamps, UUIDs, or step counters at the top of static
  system instructions or rule files (`AGENTS.md`, `GEMINI.md`); run
  `prompt_cache(action="audit_workspace")` when configuring a project.

### Dynamic MCP Gateway (When `discover_tools` is present)
- **ALWAYS** call `discover_tools` first when you need an external/MCP tool
  (GitHub, Postgres, Supabase, Firebase, Slack, etc.) instead of guessing
  tool names.
- **ALWAYS** call `get_tool_schema` (default `compact` format) to verify
  required parameters before invoking an unfamiliar upstream tool.
- **ALWAYS** prefer `batch_call_tools` when running 2+ independent upstream
  tool calls to eliminate round-trip turns.
- If `call_upstream_tool` reports that an oversized payload was capped and stored
  in `token_cache`, fetch it with `token_cache(action="get", key=...)` only if
  you genuinely need the omitted lines.

### Subagent Delegation Hygiene
- When spawning specialized subagents or configuring isolated tool sessions,
  use `subagent_scope(role=..., task=...)` (or `--scope <role> --read-only`)
  so subagents receive only task-relevant schemas AND route routine/search/format
  subtasks to economy models (`flash_lite`/`haiku`/`gpt-4o-mini`) via
  `subagent_scope(action="route", task=...)` before escalating to frontier models.
