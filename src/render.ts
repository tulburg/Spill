// S-44: spill.design.screenshot. Renders with headless WebKit (src/render.swift), compiled once
// into ~/.spill/bin and rebuilt when the source changes.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Designs } from "./designs";

// S-72: bundled, so the installed binary can build the renderer too.
import SOURCE_TEXT from "./render.swift" with { type: "text" };

function renderer(): string {
  const hash = Bun.hash(SOURCE_TEXT).toString(36);
  const bin = join(homedir(), ".spill", "bin", `spill-render-${hash}`);
  if (existsSync(bin)) return bin;
  mkdirSync(join(homedir(), ".spill", "bin"), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), "spill-swift-"));
  const source = join(dir, "render.swift");
  writeFileSync(source, SOURCE_TEXT);
  const r = Bun.spawnSync(["swiftc", "-O", "-o", bin, source], { stderr: "pipe" });
  rmSync(dir, { recursive: true, force: true });
  if (r.exitCode !== 0) throw new Error(`Could not build the renderer (needs the Xcode command line tools): ${r.stderr.toString().trim()}`);
  return bin;
}

export function screenshot(designs: Designs, a: { spec: string; node: string; scale?: number }): Uint8Array {
  const scale = Math.min(4, Math.max(0.25, a.scale ?? 1));
  const page = designs.page(a);
  const dir = mkdtempSync(join(tmpdir(), "spill-render-"));
  try {
    const html = join(dir, "page.html");
    const png = join(dir, "out.png");
    writeFileSync(html, page.html);
    const r = Bun.spawnSync([renderer(), html, png, String(page.width), String(page.height), String(scale), a.node], { stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`Render failed: ${r.stderr.toString().trim()}`);
    return readFileSync(png);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
