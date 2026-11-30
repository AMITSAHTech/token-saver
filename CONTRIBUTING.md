# Contributing to Token Saver

Thank you for your interest in contributing! Token Saver is an open-source
project that helps AI agents work more efficiently by reducing token costs.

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
│   ├── index.ts              # MCP server entry point
│   ├── cli.ts                # CLI launcher
│   ├── tools/                # Individual MCP tools
│   │   ├── project-map.ts    # Project tree generation
│   │   ├── smart-read.ts     # Targeted file reading
│   │   ├── symbol-lookup.ts  # Code symbol finder
│   │   ├── compress-output.ts # Output compression
│   │   ├── search-code.ts    # Code search
│   │   ├── summarize-dir.ts  # Directory summaries
│   │   ├── batch-read.ts     # Multi-file batch reading
│   │   ├── diff-summary.ts   # Git diff summaries
│   │   └── cache.ts          # Session caching
│   └── utils/
│       ├── cache.ts          # LRU cache implementation
│       └── tokens.ts         # Token estimation utilities
├── plugin/                   # Antigravity plugin packaging
│   ├── plugin.json
│   ├── mcp_config.json
│   ├── rules/AGENTS.md
│   └── skills/token-saver/SKILL.md
├── tests/                    # Test suite
├── package.json
├── tsconfig.json
└── README.md
```

### Adding a New Tool

1. Create a new file in `src/tools/your-tool.ts`
2. Export a `registerYourTool(server: McpServer)` function
3. Import and call it in `src/index.ts`
4. Add tests in `tests/`
5. Update the plugin skill in `plugin/skills/token-saver/SKILL.md`
6. Update `README.md` with the new tool

### Design Principles

- **Every tool must save tokens.** If a tool doesn't measurably reduce token
  usage vs the alternative, it shouldn't exist.
- **Compact output.** Tools should return the minimum information needed.
  Include a "tokens saved" metric when possible.
- **Zero-config.** Tools should work out of the box with sensible defaults.
- **Gitignore-aware.** All file-scanning tools should respect `.gitignore`.
- **Cached when possible.** Use the LRU cache for expensive operations.

### Code Style

- TypeScript strict mode
- ESM modules (`.js` extensions in imports)
- Zod for parameter validation
- Clear JSDoc comments on exported functions

## Submitting Changes

1. Create a feature branch: `git checkout -b feature/my-tool`
2. Make your changes with clear commit messages
3. Run `npm run build && npm test`
4. Push and open a Pull Request

## Ideas for New Tools

- **AST-aware code reading** — Use tree-sitter for precise symbol extraction
- **Dependency graph** — Map imports/exports across the project
- **Test result summarizer** — Compress test suite output
- **API schema extractor** — Extract API types/routes without reading all files
- **Change impact analyzer** — Given a change, predict affected files
- **Context budget tracker** — Track token usage across a session

## License

By contributing, you agree that your contributions will be licensed under the
MIT License.
