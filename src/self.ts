// S-72: spill runs from source (bun src/cli.ts) in this repo and as one compiled binary when
// installed. These say which, and how to run spill itself again (for the background waker).
import { join } from "node:path";

export const COMPILED = import.meta.dir.startsWith("/$bunfs") || import.meta.dir.includes("~BUN");

export function selfCommand(...args: string[]): string[] {
  return COMPILED ? [process.execPath, ...args] : [process.execPath, join(import.meta.dir, "cli.ts"), ...args];
}
