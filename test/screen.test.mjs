// Draws each app's saved frames into a running emulator and compares /api/screen with
// the frame the BUSY Bar served for the same draws (test/fixtures/*.json).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { root, startServer } from "./server.mjs";

const fixtures = join(root, "test", "fixtures");
let server, base;
before(async () => { server = await startServer(); base = server.base; });
after(() => server?.stop());

const lit = (frame, i) => frame[i * 3] || frame[i * 3 + 1] || frame[i * 3 + 2];

for (const file of readdirSync(fixtures).filter((f) => f.endsWith(".json"))) {
  test(`/api/screen matches the bar for ${file}`, async () => {
    const { draws, bar } = JSON.parse(readFileSync(join(fixtures, file), "utf8"));
    await fetch(`${base}/api/display/draw`, { method: "DELETE" });
    for (const body of draws) {
      const res = await fetch(`${base}/api/display/draw`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.equal(res.status, 200, await res.text());
    }
    const emu = Buffer.from((await (await fetch(`${base}/api/screen?display=0`)).text()).trim(), "base64");
    const want = Buffer.from(bar, "base64");
    assert.equal(emu.length, 72 * 16 * 3);
    const wrong = [];
    for (let i = 0; i < 72 * 16; i++) if (Boolean(lit(emu, i)) !== Boolean(lit(want, i))) wrong.push(`(${i % 72},${Math.floor(i / 72)})`);
    assert.deepEqual(wrong, [], `lit pixels differ at ${wrong.slice(0, 10).join(" ")}`);
  });
}
