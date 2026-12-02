/**
 * Smart Model Routing for Subtasks (ISSUE-34).
 *
 * Classifies subagent tasks by reasoning depth, blast radius, and risk to route
 * routine read/search/extract/format/test-triage work onto fast economy models
 * (5-15x cheaper) while reserving frontier models for architecture, security,
 * concurrency, and ambiguous debugging.
 */

export type ModelTier = "economy" | "standard" | "frontier";
export type ModelProvider = "antigravity" | "anthropic" | "openai" | "google";
export type RiskLevel = "low" | "medium" | "high";

export interface ModelRoutingInput {
  /** Natural-language description of the subtask */
  task?: string;
  /** Subagent role preset (`explorer`, `coder`, `tester`, `reviewer`, `compactor`, `minimal`, `full`) */
  role?: string;
  /** Approximate number of files touched/inspected */
  fileCount?: number;
  /** Number of tools exposed to the subagent */
  toolCount?: number;
  /** Read-only constraint flag */
  readOnly?: boolean;
  /** Explicit risk override */
  riskLevel?: RiskLevel;
  /** Optional provider focus */
  provider?: ModelProvider | "all";
}

export interface ModelCatalogTier {
  tier: ModelTier;
  relativeCost: number;
  costReductionVsFrontier: string;
  approxInputPer1MTokensUsd: number;
  models: Record<ModelProvider, string>;
}

export const MODEL_TIER_CATALOG: Record<ModelTier, ModelCatalogTier> = {
  economy: {
    tier: "economy",
    relativeCost: 0.08,
    costReductionVsFrontier: "~92%",
    approxInputPer1MTokensUsd: 0.4,
    models: {
      antigravity: "flash_lite",
      anthropic: "claude-haiku-4-5",
      openai: "gpt-4o-mini",
      google: "gemini-2.5-flash-lite",
    },
  },
  standard: {
    tier: "standard",
    relativeCost: 0.25,
    costReductionVsFrontier: "~75%",
    approxInputPer1MTokensUsd: 1.5,
    models: {
      antigravity: "flash",
      anthropic: "claude-sonnet-4-6",
      openai: "gpt-4o",
      google: "gemini-2.5-flash",
    },
  },
  frontier: {
    tier: "frontier",
    relativeCost: 1.0,
    costReductionVsFrontier: "0% (baseline)",
    approxInputPer1MTokensUsd: 5.0,
    models: {
      antigravity: "pro",
      anthropic: "claude-opus-4-6",
      openai: "o3",
      google: "gemini-2.5-pro",
    },
  },
};

export interface ModelRoutingRecommendation {
  tier: ModelTier;
  complexityScore: number;
  recommendedModel: string;
  modelsByProvider: Record<ModelProvider, string>;
  costReductionPercent: string;
  estimatedSavingsPer100kTokensUsd: number;
  reasons: string[];
  escalationRule: string;
}

const ECONOMY_SIGNALS_RE =
  /\b(list|find|grep|search|locate|count|check|extract|format|prettier|eslint|lint|sort|rename|boilerplate|summarize|summary|classify|categorize|inventory|scan|outline|map|compact|prun(?:e|ing)|trivial|simple|quick|lookup|status)\b/gi;

const STANDARD_SIGNALS_RE =
  /\b(implement|write|create|edit|fix|bug|test|unit\s+test|integration\s+test|refactor|migrate|convert|add\s+endpoint|handler|component|feature|verify|review|audit|compare)\b/gi;

const FRONTIER_SIGNALS_RE =
  /\b(architect(?:ure)?|security|vulnerab(?:le|ility)|cve|auth(?:entication|orization)?|cryptograph|race\s+condition|deadlock|concurren(?:t|cy)|distributed|consensus|memory\s+leak|root\s+cause|cross[- ]cutting|database\s+migration|schema\s+redesign|multi[- ]service|planner|design\s+system|subtle|complex|ambiguous|performance\s+bottleneck)\b/gi;

function countMatches(re: RegExp, text: string): string[] {
  const hits = new Set<string>();
  const copy = new RegExp(re.source, re.flags);
  let m: RegExpExecArray | null;
  while ((m = copy.exec(text)) !== null) {
    hits.add(m[0].toLowerCase());
  }
  return [...hits];
}

/**
 * Compute complexity score (0-100) and recommend the cheapest safe model tier.
 */
export function recommendModelRoute(input: ModelRoutingInput): ModelRoutingRecommendation {
  const text = `${input.task ?? ""}`.trim();
  const role = input.role?.trim().toLowerCase();
  const reasons: string[] = [];
  let score = 25;

  // 1. Role prior
  if (role === "minimal" || role === "compactor") {
    score -= 15;
    reasons.push(`low-complexity role "${role}"`);
  } else if (role === "explorer" || role === "research" || role === "researcher") {
    score -= 10;
    reasons.push(`read-only exploration role "${role}"`);
  } else if (role === "tester" || role === "verifier") {
    score += 10;
    reasons.push(`verification role "${role}"`);
  } else if (role === "reviewer" || role === "auditor" || role === "coder" || role === "implementer") {
    score += 15;
    reasons.push(`implementation/review role "${role}"`);
  } else if (role === "full" || role === "coordinator") {
    score += 35;
    reasons.push(`broad coordinator role "${role}"`);
  }

  // 2. Linguistic complexity signals
  if (text.length > 0) {
    const economyHits = countMatches(ECONOMY_SIGNALS_RE, text);
    const standardHits = countMatches(STANDARD_SIGNALS_RE, text);
    const frontierHits = countMatches(FRONTIER_SIGNALS_RE, text);

    if (economyHits.length > 0) {
      score -= Math.min(20, economyHits.length * 8);
      reasons.push(`routine ops (${economyHits.slice(0, 3).join(", ")})`);
    }
    if (standardHits.length > 0) {
      score += Math.min(16, standardHits.length * 8);
      reasons.push(`code/test authoring (${standardHits.slice(0, 3).join(", ")})`);
    }
    if (frontierHits.length > 0) {
      score += Math.min(55, frontierHits.length * 25);
      reasons.push(`high-reasoning signals (${frontierHits.slice(0, 3).join(", ")})`);
    }
  }

  // 3. Structural blast radius signals
  if (typeof input.fileCount === "number") {
    if (input.fileCount <= 2) {
      score -= 8;
      reasons.push(`narrow scope (${input.fileCount} file(s))`);
    } else if (input.fileCount >= 10) {
      score += 25;
      reasons.push(`wide blast radius (${input.fileCount} files)`);
    } else if (input.fileCount >= 4) {
      score += 10;
      reasons.push(`multi-file scope (${input.fileCount} files)`);
    }
  }

  if (input.readOnly === true && score < 60) {
    score -= 6;
    reasons.push("read-only sandbox");
  }

  if (input.riskLevel === "high") {
    score = Math.max(score, 75);
    reasons.push("explicit high-risk flag");
  } else if (input.riskLevel === "low") {
    score = Math.min(score, 30);
    reasons.push("explicit low-risk flag");
  }

  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  const tier: ModelTier =
    clamped >= 65 ? "frontier" : clamped >= 32 ? "standard" : "economy";

  const spec = MODEL_TIER_CATALOG[tier];
  const baselineUsd = MODEL_TIER_CATALOG.frontier.approxInputPer1MTokensUsd;
  const savingsPer100k = Number(
    (((baselineUsd - spec.approxInputPer1MTokensUsd) / 1_000_000) * 100_000).toFixed(3),
  );

  const chosenProvider: ModelProvider =
    input.provider && input.provider !== "all" ? input.provider : "antigravity";

  const escalationRule =
    tier === "economy"
      ? "Escalate to `standard` if output fails schema/test validation or `loop_guard` records >= 2 consecutive errors."
      : tier === "standard"
        ? "Escalate to `frontier` if cross-file invariants break or root-cause debugging exceeds 2 attempts."
        : "Already on `frontier` tier; inspect `loop_guard` / `dep_graph` before spawning deeper retries.";

  return {
    tier,
    complexityScore: clamped,
    recommendedModel: spec.models[chosenProvider],
    modelsByProvider: { ...spec.models },
    costReductionPercent: spec.costReductionVsFrontier,
    estimatedSavingsPer100kTokensUsd: savingsPer100k,
    reasons: reasons.length > 0 ? reasons : ["default subtask baseline"],
    escalationRule,
  };
}
