/**
 * diff-summary — Compact summary of git changes.
 * Token savings: 80-95% vs raw git diff output.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { execSync } from "node:child_process";
import { estimateTokens, formatTokenSavings } from "../utils/tokens.js";

export function registerDiffSummaryTool(server: McpServer): void {
  server.tool(
    "diff_summary",
    "Get a compact, structured summary of git changes (staged, unstaged, or between commits). Shows files changed, lines added/removed without verbose raw diff output. Saves 80-95% tokens vs raw git diff.",
    {
      directory: z.string().optional().describe("Git repo directory (defaults to cwd)"),
      mode: z.enum(["staged", "unstaged", "all", "last_commit", "between"]).optional().default("all").describe("What changes to summarize"),
      from_ref: z.string().optional().describe("Start ref for 'between' mode"),
      to_ref: z.string().optional().describe("End ref for 'between' mode"),
      include_hunks: z.boolean().optional().default(false).describe("Include compact change hunks"),
    },
    async ({ directory, mode, from_ref, to_ref, include_hunks }) => {
      const dir = directory || process.cwd();
      const m = mode ?? "all";
      try {
        let diffCmd: string;
        switch (m) {
          case "staged": diffCmd = "git diff --cached"; break;
          case "unstaged": diffCmd = "git diff"; break;
          case "last_commit": diffCmd = "git diff HEAD~1 HEAD"; break;
          case "between": diffCmd = `git diff ${from_ref ?? "main"} ${to_ref ?? "HEAD"}`; break;
          default: diffCmd = "git diff HEAD";
        }

        const rawDiff = execSync(diffCmd, { cwd: dir, encoding: "utf-8" });
        const rawTokens = estimateTokens(rawDiff);
        const numstat = execSync(`${diffCmd} --numstat`, { cwd: dir, encoding: "utf-8" }).trim();

        const fileDiffs = numstat.split("\n").filter((l) => l.trim()).map((line) => {
          const [add, del, ...fp] = line.split("\t");
          return {
            file: fp.join("\t"),
            additions: parseInt(add) || 0,
            deletions: parseInt(del) || 0,
            status: (parseInt(add) || 0) > 0 && (parseInt(del) || 0) > 0 ? "modified" : (parseInt(add) || 0) > 0 ? "added" : "deleted",
          };
        });

        const totalAdded = fileDiffs.reduce((s, f) => s + f.additions, 0);
        const totalDeleted = fileDiffs.reduce((s, f) => s + f.deletions, 0);

        const lines = [
          `# Git Diff Summary [${m}]`, "",
          `**${fileDiffs.length} files changed** | +${totalAdded} additions | -${totalDeleted} deletions`, "",
          "## Changed Files",
          ...fileDiffs.map((f) => `  ${f.status === "added" ? "🟢" : f.status === "deleted" ? "🔴" : "🟡"} ${f.file} (+${f.additions}/-${f.deletions})`),
        ];

        if (include_hunks && rawDiff) {
          const hunks = rawDiff.split("\n")
            .filter((l) => l.startsWith("@@") || l.startsWith("diff --git"))
            .map((l) => l.startsWith("diff") ? `\n--- ${l.replace("diff --git ", "")}` : `  ${l}`);
          if (hunks.length > 0) lines.push("", "## Change Locations", ...hunks);
        }

        const result = lines.join("\n");
        const savings = formatTokenSavings(rawTokens, estimateTokens(result));
        return { content: [{ type: "text" as const, text: `${lines[0]}\n# ${savings}\n${lines.slice(1).join("\n")}` }] };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Error: ${err}. Is this a git repository?` }] };
      }
    },
  );
}
