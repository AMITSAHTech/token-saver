/**
 * dep-graph — Import/Dependency Graph & Change Impact Analyzer (ISSUE-03).
 */

import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DependencyGraph } from "../ast/dep-graph.js";
import { sessionTracker } from "../context/tracker.js";
import { guardTextOutput } from "../utils/output-guard.js";

export function registerDepGraphTool(server: McpServer): void {
  server.tool(
    "dep_graph",
    "Explore import/dependency relationships and predict change impact across the codebase without walking imports manually. Supports file dependencies, reverse dependents, change impact analysis (including impacted tests), circular dependency detection, and project hub overview.",
    {
      action: z
        .enum(["file", "impact", "cycles", "overview"])
        .optional()
        .default("overview")
        .describe("file=imports & dependents for a file; impact=transitive blast radius + impacted tests; cycles=detect circular imports; overview=hubs/entrypoints/packages"),
      directory: z.string().optional().describe("Project root directory (defaults to cwd)"),
      file_path: z.string().optional().describe("Target file path (for file or impact actions)"),
      files: z.array(z.string()).optional().describe("Multiple changed file paths (for impact action)"),
      max_depth: z.number().optional().default(5).describe("Max transitive traversal depth (default: 5)"),
      mermaid: z.boolean().optional().default(false).describe("Include Mermaid flowchart in overview"),
    },
    async ({ action, directory, file_path, files, max_depth, mermaid }) => {
      const rootDir = path.resolve(directory || process.cwd());
      const graph = await DependencyGraph.build(rootDir);

      let outText: string;

      if (action === "file") {
        if (!file_path) {
          return { content: [{ type: "text" as const, text: "Error: `file_path` is required for action='file'." }] };
        }
        const res = graph.getFileDependencies(file_path, max_depth ?? 5);
        outText = [
          `# Dependencies for \`${res.file}\``,
          "",
          `## Direct Internal Imports (${res.directImports.length})`,
          ...(res.directImports.length > 0
            ? res.directImports.map(
                (i) => `  → \`${i.target}\` (L${i.line}: ${i.specifiers.slice(0, 6).join(", ")}${i.specifiers.length > 6 ? ", ..." : ""})`,
              )
            : ["  (none)"]),
          "",
          `## External Packages (${res.externalImports.length})`,
          ...(res.externalImports.length > 0
            ? res.externalImports.map((e) => `  📦 ${e.package} (${e.specifiers.slice(0, 4).join(", ")})`)
            : ["  (none)"]),
          "",
          `## Direct Dependents / Importers (${res.directDependents.length})`,
          ...(res.directDependents.length > 0
            ? res.directDependents.map((d) => `  ← \`${d}\``)
            : ["  (none)"]),
          "",
          `## Transitive Dependents (${res.transitiveDependents.length})`,
          ...(res.transitiveDependents.length > 0
            ? res.transitiveDependents.slice(0, 25).map((d) => `  ⇐ \`${d}\``)
            : ["  (none)"]),
        ].join("\n");
      } else if (action === "impact") {
        const targets = files && files.length > 0 ? files : file_path ? [file_path] : [];
        if (targets.length === 0) {
          return { content: [{ type: "text" as const, text: "Error: Provide `file_path` or `files` for action='impact'." }] };
        }
        const imp = graph.analyzeImpact(targets, max_depth ?? 8);
        outText = [
          `# Change Impact Analysis (${imp.changedFiles.length} file(s))`,
          `Changed: ${imp.changedFiles.map((f) => `\`${f}\``).join(", ")}`,
          "",
          `## Direct Dependents (${imp.directDependents.length})`,
          ...(imp.directDependents.length > 0 ? imp.directDependents.map((d) => `  - \`${d}\``) : ["  (none)"]),
          "",
          `## Transitive Blast Radius (${imp.transitiveDependents.length})`,
          ...(imp.transitiveDependents.length > 0
            ? imp.transitiveDependents.slice(0, 30).map((d) => `  - \`${d}\``)
            : ["  (none)"]),
          "",
          `## Impacted Test Files (${imp.impactedTests.length})`,
          ...(imp.impactedTests.length > 0
            ? imp.impactedTests.map((t) => `  🧪 \`${t}\``)
            : ["  (no direct/transitive test dependents found)"]),
        ].join("\n");
      } else if (action === "cycles") {
        const cycles = graph.detectCycles();
        outText =
          cycles.length === 0
            ? "# Circular Dependencies\n\n✅ No circular internal imports detected."
            : [
                `# Circular Dependencies (${cycles.length} found)`,
                "",
                ...cycles.map((c, idx) => `${idx + 1}. ${c.map((n) => `\`${n}\``).join(" → ")}`),
              ].join("\n");
      } else {
        const ov = graph.getOverview({ includeMermaid: mermaid ?? false });
        outText = [
          `# Dependency Graph Overview`,
          `- **Indexed files:** ${ov.totalFiles} | **Internal import edges:** ${ov.internalEdges} | **Cycles:** ${ov.cycleCount}`,
          "",
          "## Top Hub Files (Most Imported)",
          ...ov.hubFiles.map((h) => `  - \`${h.file}\` (imported by ${h.importedByCount}, imports ${h.importsCount})`),
          "",
          `## Entrypoints (${ov.entrypoints.length})`,
          ...(ov.entrypoints.slice(0, 15).map((e) => `  - \`${e}\``)),
          "",
          `## External Packages (${ov.externalPackages.length})`,
          ...ov.externalPackages.slice(0, 15).map((p) => `  - ${p.name} (used by ${p.usedByCount} file(s))`),
          ...(ov.mermaid ? ["", "## Graph", "```mermaid", ov.mermaid, "```"] : []),
        ].join("\n");
      }

      const guarded = guardTextOutput(outText, `dep_graph:${action}`, 4000);
      sessionTracker.recordToolCall({
        tool: "dep_graph",
        tokensEmitted: guarded.finalTokens,
        tokensSaved: Math.max(0, 2000 - guarded.finalTokens),
      });

      return { content: [{ type: "text" as const, text: guarded.text }] };
    },
  );
}
