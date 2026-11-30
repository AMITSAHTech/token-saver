# Token Saver — Agent Rules

## Token Efficiency Guidelines

When this plugin is active, follow these rules to minimize token consumption:

### File Reading
- **ALWAYS** prefer `smart_read` over `read_file` when you only need part of a
  file (specific lines, a function, or a pattern match).
- **ALWAYS** use `batch_read` when you need to read sections from 2+ files
  instead of making separate `read_file` calls.
- **NEVER** read an entire large file (>200 lines) unless you truly need every
  line. Use `smart_read` with `head`, `tail`, `start_line/end_line`, or
  `pattern` to get just what you need.

### Codebase Exploration
- **ALWAYS** use `project_map` as your first step when exploring a new codebase
  or directory, instead of running multiple `ls`, `find`, or `tree` commands.
- **ALWAYS** use `summarize_dir` before diving into a directory to understand
  its purpose without reading individual files.
- **ALWAYS** use `symbol_lookup` to find function/class/type definitions
  instead of `grep` + `read_file` combos.
- **ALWAYS** use `search_code` for code searches instead of `grep` or manual
  file scanning.

### Output Processing
- **ALWAYS** use `compress_output` to process verbose command outputs (build
  logs, test results, error traces) before reasoning about them.
- **ALWAYS** use `diff_summary` instead of raw `git diff` output.

### Caching
- **ALWAYS** check `token_cache` before re-computing expensive analyses or
  summaries that you've already performed in this session.
- **ALWAYS** store important computed results in `token_cache` for later reuse.
