// S-70 req 17: .spill/SPILL.md, the instructions every agent reads, and the versions Spill has shipped.
// A project's copy that matches a shipped version was never edited, so spill setup may replace it.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "./store";
import TEMPLATE from "../.spill/SPILL.md" with { type: "text" };

export const RULES: string = TEMPLATE;
export const rulesHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

// Every earlier version. Add the current one's hash here before changing SPILL.md (a test checks).
export const SHIPPED = new Set([
  "280988bea3f9d67e",
  "3093086e86996662",
  "367b76565fcf3e5e",
  "3cb06abf73d3eb4d",
  "45e32a5de2616080",
  "54016f6e8fbf141e",
  "551113a2b81f6d7f",
  "74705cb4059ab171",
  "7f02fc8ad4263e95",
  "8bf507e5e8930ca4",
  "9f6188f885c5e6e8",
  "a7d92b70bad6d054",
  "a7f4e2a1c063f37e",
  "cc03c1d76385bbc1",
  "cc7617dfbe83fcc2",
  "ddd4144f3f440133",
  "e6bb89b0d7c505f9",
  "f01395fb9738432f",
]);

export type RulesState = "current" | "old" | "edited" | "missing";
export function rulesState(dir: string): RulesState {
  const f = join(dir, "SPILL.md");
  if (!existsSync(f)) return "missing";
  const text = readFileSync(f, "utf8");
  return text === RULES ? "current" : SHIPPED.has(rulesHash(text)) ? "old" : "edited";
}

export function rulesNote(store: Store): string | null {
  return rulesState(store.dir) === "old" ? "This project's .spill/SPILL.md is out of date: run `spill setup` in the project's folder, then read it again." : null;
}
