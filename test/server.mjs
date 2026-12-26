// Starts server.js on a free loopback port with its own data folder, for tests.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function freePort() {
  return new Promise((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
}

export async function startServer() {
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), "busybar-emu-"));
  const child = spawn(process.execPath, ["--experimental-vm-modules", "--no-warnings=ExperimentalWarning", "server.js"], {
    cwd: root, env: { ...process.env, PORT: String(port), BUSY_DATA_DIR: dataDir }, stdio: ["ignore", "pipe", "pipe"],
  });
  const output = [];
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => { output.push(String(d)); if (String(d).includes("emulator running")) resolve(); });
    child.stderr.on("data", (d) => output.push(String(d)));
    child.on("exit", (code) => reject(new Error(`server exited with ${code}`)));
  });
  return {
    base: `http://127.0.0.1:${port}`, dataDir, output,
    stop() { child.kill(); rmSync(dataDir, { recursive: true, force: true }); },
  };
}
