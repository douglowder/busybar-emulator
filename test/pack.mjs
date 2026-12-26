// Packs a test app the way `busy-cli build` does: one top folder named after the app id, as a .tgz.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";

export function pack(workDir, { id, version = "1.0.0", apiVersion = "27.12.0", settings, scripts = { "main.js": "" } }) {
  const dir = join(workDir, id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "appmeta"), { recursive: true });
  writeFileSync(join(dir, "appmeta", "manifest.json"), JSON.stringify({ format_version: 1, id, name: "Test App", version, api_version: apiVersion, author: "Tests" }));
  if (settings) writeFileSync(join(dir, "appmeta", "settings.json"), JSON.stringify(settings));
  for (const [name, text] of Object.entries(scripts)) {
    const file = join(dir, "scripts", name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  const out = join(workDir, `${id}-${version}.tgz`);
  execFileSync("tar", ["-czf", out, "-C", workDir, id]);
  return readFileSync(out);
}

export async function installPackage(base, body) {
  const staged = await (await fetch(`${base}/api/apps/stage`, { method: "POST", body })).json();
  if (!staged.install_key) throw new Error(`stage failed: ${JSON.stringify(staged)}`);
  const res = await fetch(`${base}/api/apps/install?install_key=${staged.install_key}`, { method: "POST" });
  if (!res.ok) throw new Error(`install failed: ${res.status}`);
}
