import { describe, it, expect } from "vitest";
import {
  deduplicateCatalogSchemas,
  deduplicateSingleSchema,
  minifyJsonSchema,
} from "../src/proxy/sanitizer.js";
import { pruneJsonText, pruneJsonValue } from "../src/utils/json-pruner.js";
import { guardTextOutput } from "../src/utils/output-guard.js";
import { compressShellOutput } from "../src/shell/compressor.js";

describe("Schema Deduplication (ISSUE-11) & JSON Response Field Pruner (ISSUE-29)", () => {
  describe("ISSUE-11: Schema Parameter Deduplication", () => {
    it("deduplicates repeated property definitions within a single schema into $defs", () => {
      const addressBlock = {
        type: "object",
        properties: {
          street: { type: "string", description: "Street line one" },
          city: { type: "string", description: "Destination city name" },
          country: { type: "string", description: "ISO-3166 country code" },
        },
        required: ["street", "city"],
      };

      const minified = minifyJsonSchema({
        type: "object",
        properties: {
          billing_address: addressBlock,
          shipping_address: addressBlock,
        },
      });

      expect(minified.$defs).toBeDefined();
      const props = minified.properties as Record<string, Record<string, unknown>>;
      expect(props.billing_address.$ref).toMatch(/^#\/\$defs\//);
      expect(props.shipping_address.$ref).toBe(props.billing_address.$ref);
    });

    it("leaves non-duplicate schemas untouched", () => {
      const schema = {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "number" },
        },
      };
      expect(deduplicateSingleSchema(schema)).toEqual(schema);
    });

    it("extracts shared parameter definitions across multi-tool catalogs into sharedDefs", () => {
      const ownerProp = {
        type: "string",
        description: "Repository owner username or organization handle",
      };
      const repoProp = {
        type: "string",
        description: "Repository name slug without .git suffix",
      };

      const res = deduplicateCatalogSchemas([
        {
          name: "github__get_issue",
          inputSchema: { type: "object", properties: { owner: ownerProp, repo: repoProp, num: { type: "number" } } },
        },
        {
          name: "github__list_pulls",
          inputSchema: { type: "object", properties: { owner: ownerProp, repo: repoProp, state: { type: "string" } } },
        },
      ]);

      expect(res.deduplicatedRefs).toBe(4);
      expect(Object.keys(res.sharedDefs).length).toBe(2);
      expect(res.tokensSaved).toBeGreaterThan(0);
      const p0 = res.tools[0].inputSchema.properties as Record<string, Record<string, unknown>>;
      expect(p0.owner.$ref).toMatch(/^#\/\$defs\//);
    });
  });

  describe("ISSUE-29: JSON Response Field Pruner", () => {
    it("drops empty values, boilerplate URLs, and summarizes oversized arrays", () => {
      const bloated = {
        id: 101,
        title: "Fix auth cache",
        body: null,
        labels: [],
        meta: {},
        user: {
          login: "octocat",
          avatar_url: "https://avatars.example.com/u/1",
          followers_url: "https://api.example.com/users/octocat/followers",
          node_id: "MDQ6VXNlcjE=",
        },
        items: Array.from({ length: 20 }, (_, i) => ({ idx: i, note: "" })),
      };

      const res = pruneJsonValue(bloated, { maxArrayItems: 5 });
      const val = res.value as Record<string, unknown>;
      expect(val.id).toBe(101);
      expect(val.title).toBe("Fix auth cache");
      expect(val.body).toBeUndefined();
      expect(val.labels).toBeUndefined();
      expect(val.meta).toBeUndefined();

      const user = val.user as Record<string, unknown>;
      expect(user.login).toBe("octocat");
      expect(user.avatar_url).toBeUndefined();
      expect(user.followers_url).toBeUndefined();
      expect(user.node_id).toBeUndefined();

      const items = val.items as Array<unknown>;
      expect(items).toHaveLength(6); // 5 kept + 1 omission summary
      expect(String(items[5])).toContain("+15 more items omitted");
      expect(res.removedFieldCount).toBeGreaterThan(5);
    });

    it("supports explicit keepFields & dropFields and integrates into compressShellOutput + guardTextOutput", () => {
      const largeJson = JSON.stringify({
        status: "ok",
        avatar_url: "https://img.example.com/a.png",
        secret_debug: "internal-noise",
        entries: Array.from({ length: 40 }, (_, i) => ({
          id: i,
          followers_url: `https://api.example.com/f/${i}`,
          gists_url: `https://api.example.com/g/${i}`,
          empty: null,
        })),
      });

      const pruned = pruneJsonText(largeJson, {
        keepFields: ["avatar_url"],
        dropFields: ["secret_debug"],
      });
      expect(pruned.isJson).toBe(true);
      expect(pruned.prunedText).toContain("avatar_url");
      expect(pruned.prunedText).not.toContain("secret_debug");
      expect(pruned.tokensSaved).toBeGreaterThan(100);

      const shellRes = compressShellOutput(largeJson);
      expect(shellRes.domain).toBe("json");
      expect(shellRes.tokensSaved).toBeGreaterThan(100);

      const guarded = guardTextOutput(largeJson, "github__list_issues", 350);
      expect(guarded.wasCapped).toBe(true);
      expect(guarded.text).toContain("JSON Pruner");
    });
  });
});
