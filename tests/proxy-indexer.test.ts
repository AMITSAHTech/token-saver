import { describe, it, expect } from "vitest";
import { ToolSearchIndex, tokenize } from "../src/proxy/indexer.js";
import type { IndexedTool } from "../src/proxy/types.js";

function makeTool(
  serverName: string,
  originalName: string,
  description: string,
  params: string[] = [],
): IndexedTool {
  const properties: Record<string, { type: string }> = {};
  for (const p of params) properties[p] = { type: "string" };

  return {
    qualifiedName: `${serverName}__${originalName}`,
    serverName,
    originalName,
    isBuiltin: false,
    rawDescription: description,
    description,
    securityWarnings: [],
    inputSchema: { type: "object", properties },
    compactSignature: `${serverName}__${originalName}()`,
    minifiedSchema: { type: "object", properties },
    rawSchemaTokens: 200,
    compactTokens: 20,
    minifiedSchemaTokens: 60,
    category: serverName,
    keywords: tokenize(`${originalName} ${description}`),
    usageCount: 0,
    pinned: false,
  };
}

describe("ToolSearchIndex (BM25 + Synonyms + Fuzzy)", () => {
  it("tokenizes camelCase, snake_case, and kebab-case identifiers while filtering stop words", () => {
    expect(tokenize("getPullRequest_byId-v2")).toEqual([
      "get",
      "pull",
      "request",
      "id",
      "v2",
    ]);
  });

  it("matches tools across domain synonyms (database query -> execute_sql)", () => {
    const index = new ToolSearchIndex();
    index.rebuild([
      makeTool("github", "create_pull_request", "Open a new PR on GitHub", ["title", "branch"]),
      makeTool("postgres", "execute_sql", "Run a PostgreSQL statement", ["statement"]),
      makeTool("slack", "post_message", "Send a chat message to a channel", ["channel", "text"]),
    ]);

    const results = index.search("database query");
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].tool.qualifiedName).toBe("postgres__execute_sql");
  });

  it("prioritizes exact name matches and supports server filtering", () => {
    const index = new ToolSearchIndex();
    index.rebuild([
      makeTool("github", "list_issues", "List repository issues"),
      makeTool("linear", "list_issues", "List Linear team issues"),
      makeTool("github", "get_issue", "Get a single issue by number"),
    ]);

    const exact = index.search("get_issue");
    expect(exact[0].tool.qualifiedName).toBe("github__get_issue");

    const linearOnly = index.search("issues", { serverFilter: "linear" });
    expect(linearOnly).toHaveLength(1);
    expect(linearOnly[0].tool.serverName).toBe("linear");
  });

  it("falls back to trigram fuzzy matching on typos", () => {
    const index = new ToolSearchIndex();
    index.rebuild([
      makeTool("github", "create_pull_request", "Open a PR"),
      makeTool("slack", "list_channels", "List channels"),
    ]);

    const fuzzy = index.search("create_pul_reqest");
    expect(fuzzy.length).toBeGreaterThan(0);
    expect(fuzzy[0].tool.originalName).toBe("create_pull_request");
  });

  it("returns grouped catalog overview", () => {
    const index = new ToolSearchIndex();
    index.rebuild([
      makeTool("github", "a_tool", "A"),
      makeTool("github", "b_tool", "B"),
      makeTool("supabase", "run_sql", "Run SQL"),
    ]);

    const overview = index.getCatalogOverview();
    expect(overview).toEqual([
      { serverName: "github", count: 2, sampleTools: ["a_tool", "b_tool"] },
      { serverName: "supabase", count: 1, sampleTools: ["run_sql"] },
    ]);
  });
});
