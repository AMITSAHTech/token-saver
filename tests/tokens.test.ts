import { describe, it, expect } from "vitest";
import { estimateTokens, formatTokenSavings } from "../src/utils/tokens.js";

describe("Token Estimation", () => {
  it("should estimate tokens at ~4 chars per token", () => {
    const text = "Hello, World!"; // 13 chars → ~4 tokens
    const tokens = estimateTokens(text);
    expect(tokens).toBe(4); // ceil(13/4) = 4
  });

  it("should handle empty strings", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("should handle code content", () => {
    const code = 'function hello() { return "world"; }';
    const tokens = estimateTokens(code);
    expect(tokens).toBeGreaterThan(0);
    expect(tokens).toBe(Math.ceil(code.length / 4));
  });
});

describe("Token Savings Formatting", () => {
  it("should format savings correctly", () => {
    const result = formatTokenSavings(1000, 200);
    expect(result).toContain("800 tokens saved");
    expect(result).toContain("80.0%");
  });

  it("should handle zero original tokens", () => {
    const result = formatTokenSavings(0, 0);
    expect(result).toContain("0 tokens saved");
  });

  it("should handle no savings", () => {
    const result = formatTokenSavings(100, 100);
    expect(result).toContain("0 tokens saved");
    expect(result).toContain("0.0%");
  });
});
