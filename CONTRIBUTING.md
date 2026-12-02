# Contributing to Token Saver

Thank you for your interest in contributing! Token Saver is an open-source
project that helps AI agents work more efficiently by cutting token consumption
across code exploration, MCP schemas, context compaction, retry guards, and subagent delegation.

## Getting Started

1. **Fork** this repository
2. **Clone** your fork:
   ```bash
   git clone https://github.com/YOUR_USERNAME/token-saver.git
   cd token-saver
   ```
3. **Install dependencies:**
   ```bash
   npm install
   ```
4. **Build:**
   ```bash
   npm run build
   ```
5. **Run tests:**
   ```bash
   npm test
   ```

## Development

### Project Structure

```
token-saver/
├── src/
│   ├── index.ts                      # MCP server entry point & scope-filtered local registry
│   ├── cli.ts                        # CLI launcher (proxy, import-mcp, exec, init, route-task, etc.)
│   ├── ast/                          # TS/multi-language AST parser, symbol index, dep-graph & BM25 search
│   ├── cache/                        # KV prompt-cache prefix stabilizer, auditor & hit monitor
│   ├── context/                      # Compactor, history pruner, sliding window, scratchpad & tracker
│   ├── guards/                       # Loop guard, error classifier, circuit breaker & snapshot rollback
│   ├── hooks/                        # Antigravity & Claude lifecycle hook middleware
│   ├── proxy/                        # Dynamic Tool Filtering Gateway, sanitizer, $defs dedup & usage tracker
│   ├── shell/                        # Command-aware output compressor & targeted single-test runner
│   ├── subagent/                     # Subagent tool scope filter, model router & delegation optimizer
│   ├── tools/                        # Individual MCP tool definitions (20 built-in tools)
│   └── utils/                        # Disk LRU cache, SHA-256 fingerprinting, JSON pruner & output guard
├── plugin/                           # Antigravity plugin packaging
│   ├── plugin.json
│   ├── mcp_config.json
│   ├── hooks.example.json
│   ├── rules/AGENTS.md
│   └── skills/token-saver/SKILL.md
├── tests/                            # Vitest unit & integration test suites
├── package.json
├── tsconfig.json
├── README.md
└── RESEARCH.md                       # Complete backlog & architecture notes (43/43 implemented)
```

### Adding or Extending a Tool

1. Add or extend logic in the appropriate domain module under `src/` and expose via `src/tools/`.
2. Export `registerYourTool(server: McpServer)` and register it in `src/index.ts`.
3. If tool count changes, update expected `totalIndexedTools` in `tests/proxy-gateway.test.ts` and consider subagent preset inclusion in `src/subagent/tool-scope.ts`.
4. Add unit/integration tests in `tests/`.
5. Update `plugin/skills/token-saver/SKILL.md`, `plugin/rules/AGENTS.md` (if behavioral rule applies), and `README.md`.

### Design Principles

- **Every feature must measurably save tokens.** Avoid adding high-schema-cost tools when an action fits cleanly on an existing domain tool.
- **Compact & deterministic output.** Prefer structured summaries, Delta Mode, and deterministic key ordering (to protect provider KV prompt caches).
- **Reversible compression.** When large JSON or shell logs are trimmed, spill full payloads to `token_cache` or disk logs so zero data is lost.
- **Zero-config & gitignore-aware.** Tools work out of the box with sensible defaults.

### Code Style

- TypeScript strict mode
- ESM modules (`.js` extensions in relative imports)
- Zod for parameter validation
- Clear JSDoc comments on exported functions

## Submitting Changes

1. Create a feature branch: `git checkout -b feature/my-improvement`
2. Make your changes with clear commit messages
3. Run `npm run build && npm test`
4. Push and open a Pull Request
