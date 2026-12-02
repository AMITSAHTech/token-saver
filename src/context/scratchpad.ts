/**
 * External Workspace Scratchpad, Computation Ledger & Cross-Turn Memory
 * (ISSUE-16, ISSUE-42, ISSUE-43).
 *
 * Moves task plans, verified decisions/findings, and completed-work ledgers
 * out of the rolling LLM context window into `<cwd>/.token-saver/scratchpad.json`
 * (+ compact `.md` mirror), eliminating repetitive turn-by-turn history bloat.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { estimateTokens } from "../utils/tokens.js";

export type TodoStatus = "pending" | "in_progress" | "done" | "blocked";

export interface ScratchpadTodo {
  id: string;
  text: string;
  status: TodoStatus;
  updatedAt: number;
}

export interface ScratchpadFact {
  key: string;
  value: string;
  updatedAt: number;
}

export interface LedgerEntry {
  task: string;
  outcome: string;
  files?: string[];
  recordedAt: number;
}

export interface ScratchpadData {
  version: number;
  goal?: string;
  todos: ScratchpadTodo[];
  facts: Record<string, ScratchpadFact>;
  ledger: LedgerEntry[];
  updatedAt: number;
}

export class WorkspaceScratchpad {
  private jsonPath: string;
  private mdPath: string;
  private data: ScratchpadData;

  constructor(rootDir = process.cwd(), customDir?: string) {
    const dir = customDir ?? this.resolveDir(rootDir);
    this.jsonPath = path.join(dir, "scratchpad.json");
    this.mdPath = path.join(dir, "scratchpad.md");
    this.data = this.load();
  }

  private resolveDir(rootDir: string): string {
    const local = path.join(path.resolve(rootDir), ".token-saver");
    try {
      fs.mkdirSync(local, { recursive: true });
      return local;
    } catch {
      const home = path.join(os.homedir(), ".token-saver");
      fs.mkdirSync(home, { recursive: true });
      return home;
    }
  }

  private load(): ScratchpadData {
    try {
      if (fs.existsSync(this.jsonPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.jsonPath, "utf-8")) as ScratchpadData;
        if (parsed?.version === 1) {
          return {
            version: 1,
            goal: parsed.goal,
            todos: Array.isArray(parsed.todos) ? parsed.todos : [],
            facts: parsed.facts ?? {},
            ledger: Array.isArray(parsed.ledger) ? parsed.ledger : [],
            updatedAt: parsed.updatedAt ?? Date.now(),
          };
        }
      }
    } catch {
      // ignore corrupt file
    }
    return { version: 1, todos: [], facts: {}, ledger: [], updatedAt: Date.now() };
  }

  private save(): void {
    this.data.updatedAt = Date.now();
    try {
      fs.mkdirSync(path.dirname(this.jsonPath), { recursive: true });
      fs.writeFileSync(this.jsonPath, JSON.stringify(this.data, null, 2), "utf-8");
      fs.writeFileSync(this.mdPath, this.renderCompact(1200), "utf-8");
    } catch {
      // non-fatal
    }
  }

  getPaths(): { jsonPath: string; mdPath: string } {
    return { jsonPath: this.jsonPath, mdPath: this.mdPath };
  }

  getData(): ScratchpadData {
    return this.data;
  }

  setGoal(goal: string): void {
    this.data.goal = goal.trim();
    this.save();
  }

  upsertTodo(params: { id?: string; text?: string; status?: TodoStatus }): ScratchpadTodo {
    const now = Date.now();
    if (params.id) {
      const existing = this.data.todos.find((t) => t.id === params.id);
      if (existing) {
        if (params.text !== undefined) existing.text = params.text.trim();
        if (params.status !== undefined) existing.status = params.status;
        existing.updatedAt = now;
        this.save();
        return existing;
      }
    }

    const newId = params.id || `t${this.data.todos.length + 1}`;
    const created: ScratchpadTodo = {
      id: newId,
      text: (params.text || "Untitled task").trim(),
      status: params.status ?? "pending",
      updatedAt: now,
    };
    this.data.todos.push(created);
    this.save();
    return created;
  }

  setFact(key: string, value: string): ScratchpadFact {
    const cleanKey = key.trim();
    const entry: ScratchpadFact = {
      key: cleanKey,
      value: value.trim(),
      updatedAt: Date.now(),
    };
    this.data.facts[cleanKey] = entry;
    this.save();
    return entry;
  }

  logWork(params: { task: string; outcome: string; files?: string[] }): LedgerEntry {
    const entry: LedgerEntry = {
      task: params.task.trim(),
      outcome: params.outcome.trim(),
      ...(params.files && params.files.length > 0 ? { files: params.files } : {}),
      recordedAt: Date.now(),
    };
    // Deduplicate identical task names by updating latest outcome
    const idx = this.data.ledger.findIndex(
      (l) => l.task.toLowerCase() === entry.task.toLowerCase(),
    );
    if (idx !== -1) {
      this.data.ledger[idx] = entry;
    } else {
      this.data.ledger.push(entry);
      if (this.data.ledger.length > 50) {
        this.data.ledger.shift();
      }
    }
    this.save();
    return entry;
  }

  checkLedger(query: string): LedgerEntry[] {
    const tokens = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 1);
    if (tokens.length === 0) return [...this.data.ledger].reverse().slice(0, 10);

    return this.data.ledger
      .filter((entry) => {
        const hay = `${entry.task} ${entry.outcome} ${(entry.files ?? []).join(" ")}`.toLowerCase();
        return tokens.some((t) => hay.includes(t));
      })
      .reverse();
  }

  hasPendingWork(): boolean {
    return (
      Boolean(this.data.goal) ||
      this.data.todos.some((t) => t.status === "pending" || t.status === "in_progress")
    );
  }

  renderCompact(maxTokens = 600, query?: string): string {
    const q = query?.trim().toLowerCase();
    const factsList = Object.values(this.data.facts).filter((f) =>
      q ? `${f.key} ${f.value}`.toLowerCase().includes(q) : true,
    );
    const todosList = this.data.todos.filter((t) =>
      q ? `${t.id} ${t.text}`.toLowerCase().includes(q) : true,
    );
    const ledgerList = (q ? this.checkLedger(q) : [...this.data.ledger].reverse()).slice(0, 10);

    const statusIcon: Record<TodoStatus, string> = {
      done: "✅",
      in_progress: "🔄",
      blocked: "⛔",
      pending: "⬜",
    };

    const lines: string[] = [
      `# Workspace Scratchpad`,
      ...(this.data.goal ? [`**Goal:** ${this.data.goal}`] : []),
    ];

    if (todosList.length > 0) {
      lines.push(
        "",
        `## Tasks (${todosList.filter((t) => t.status === "done").length}/${todosList.length} done)`,
        ...todosList.map((t) => `  ${statusIcon[t.status]} [${t.id}] ${t.text}`),
      );
    }

    if (factsList.length > 0) {
      lines.push(
        "",
        `## Verified Facts & Decisions (${factsList.length})`,
        ...factsList.map((f) => `  - **${f.key}**: ${f.value}`),
      );
    }

    if (ledgerList.length > 0) {
      lines.push(
        "",
        `## Computation Ledger (${ledgerList.length})`,
        ...ledgerList.map(
          (l) =>
            `  - \`${l.task}\` → ${l.outcome}${l.files?.length ? ` [${l.files.join(", ")}]` : ""}`,
        ),
      );
    }

    if (lines.length === 1) {
      lines.push("(empty — use scratchpad to store goals, todos, facts, or completed work)");
    }

    let out = lines.join("\n");
    if (maxTokens > 0 && estimateTokens(out) > maxTokens) {
      const maxChars = maxTokens * 4;
      out = out.slice(0, maxChars - 35) + "\n... (truncated to token budget)";
    }
    return out;
  }

  clear(keepFacts = false): void {
    this.data = {
      version: 1,
      todos: [],
      facts: keepFacts ? this.data.facts : {},
      ledger: [],
      updatedAt: Date.now(),
    };
    this.save();
  }
}
