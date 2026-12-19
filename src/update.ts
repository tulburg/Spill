// S-69: versions are GitHub Releases on the Spill repo (D-71). On launch the app asks whether a newer
// one is out; accepting downloads its zip, swaps the installed Spill.app for it and reopens Spill (D-70).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { version as VERSION } from "../package.json";
import { COMPILED } from "./self";

export { VERSION };
export const RELEASES = process.env.SPILL_RELEASES_URL ?? "https://api.github.com/repos/tulburg/Spill/releases/latest";

export interface Release {
  version: string;
  url: string; // the zip to install
  page: string;
  notes: string;
}

// "0.0.10" > "0.0.9": compare numerically, part by part.
export function newer(a: string, b: string): boolean {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}

let cached: { at: number; release: Release | null } | null = null;
// The latest release, if it is newer than this build. Checked at most every 10 minutes.
export async function checkUpdate(current = VERSION): Promise<Release | null> {
  if (cached && Date.now() - cached.at < 600_000) return cached.release && newer(cached.release.version, current) ? cached.release : null;
  const r = await fetch(RELEASES, { headers: { accept: "application/vnd.github+json", "user-agent": "spill-update-check" } });
  // 404: nothing released yet.
  if (r.status === 404) {
    cached = { at: Date.now(), release: null };
    return null;
  }
  if (!r.ok) throw new Error(`The update check failed: ${r.status} from GitHub`);
  const j = (await r.json()) as { tag_name?: string; html_url?: string; body?: string; assets?: { name: string; browser_download_url: string }[] };
  const zip = j.assets?.find((a) => a.name.endsWith(".zip"));
  const release = j.tag_name && zip ? { version: j.tag_name.replace(/^v/, ""), url: zip.browser_download_url, page: j.html_url ?? "", notes: j.body ?? "" } : null;
  cached = { at: Date.now(), release };
  return release && newer(release.version, current) ? release : null;
}

// The Spill.app this binary runs from (Spill.app/Contents/Resources/bin/spill), if it is installed.
export function installedApp(exe = process.execPath): string | null {
  const app = dirname(dirname(dirname(dirname(exe))));
  return COMPILED && app.endsWith(".app") ? app : null;
}

// Download the release, then hand over to a detached script that waits for Spill to quit, swaps the
// app bundle (the old one goes to the Trash folder) and opens the new one. appPid is the running app.
export async function installUpdate(release: Release, appPid?: number): Promise<string> {
  const app = installedApp();
  if (!app) throw new Error("This Spill runs from source, not an installed app: update it with git pull");
  const dir = join(homedir(), ".spill", "updates", release.version);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const r = await fetch(release.url, { headers: { "user-agent": "spill-update" } });
  if (!r.ok) throw new Error(`The download failed: ${r.status}`);
  const zip = join(dir, "Spill.zip");
  await Bun.write(zip, await r.arrayBuffer());
  const unzip = Bun.spawnSync(["ditto", "-x", "-k", zip, dir]);
  if (unzip.exitCode !== 0) throw new Error(`Could not unpack the download: ${unzip.stderr.toString().trim()}`);
  const fresh = join(dir, "Spill.app");
  if (!existsSync(join(fresh, "Contents", "Resources", "bin", "spill"))) throw new Error("The download has no Spill.app in it");
  // Our own download: clear the quarantine flag so macOS opens it like the app it replaces.
  Bun.spawnSync(["xattr", "-dr", "com.apple.quarantine", fresh]);
  const script = join(dir, "swap.sh");
  const trash = join(homedir(), ".Trash", `Spill ${Date.now()}.app`);
  writeFileSync(
    script,
    `#!/bin/sh
# Wait for Spill to quit (up to 30 s), swap the app, reopen it.
PID=${appPid ?? 0}
[ "$PID" -gt 0 ] && kill -TERM "$PID" 2>/dev/null
i=0; while [ "$PID" -gt 0 ] && kill -0 "$PID" 2>/dev/null && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done
mv ${JSON.stringify(app)} ${JSON.stringify(trash)} && mv ${JSON.stringify(fresh)} ${JSON.stringify(app)} || mv ${JSON.stringify(trash)} ${JSON.stringify(app)}
open ${JSON.stringify(app)}
`,
  );
  spawn("/bin/sh", [script], { detached: true, stdio: "ignore" }).unref();
  return `Installing Spill ${release.version}; Spill restarts on it`;
}
