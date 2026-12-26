// Launching, quitting and input for installed apps run in the emulator.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startServer } from "./server.mjs";
import { pack, installPackage } from "./pack.mjs";

let server, pkgDir;
before(async () => { server = await startServer(); pkgDir = mkdtempSync(join(tmpdir(), "busybar-pkg-")); });
after(() => { server?.stop(); rmSync(pkgDir, { recursive: true, force: true }); });

const DRAW = (id) => `
const draw = (text) => fetch("http://localhost/api/display/draw", { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ application_name: "${id}", elements: [{ id: "t", type: "text", text, font: "small", x: 0, y: 0, color: "#FFFFFFFF" }] }) });
`;
async function install(id, main, extra = {}) {
  await installPackage(server.base, pack(pkgDir, { id, scripts: { "main.js": DRAW(id) + main, ...extra } }));
}
const post = (path) => fetch(server.base + path, { method: "POST" });
const running = async () => { const r = await fetch(`${server.base}/api/apps/running`); return r.status === 200 ? (await r.json()).app_id : null; };
const litPixels = async () => {
  const frame = Buffer.from((await (await fetch(`${server.base}/api/screen?display=0`)).text()).trim(), "base64");
  let n = 0; for (let i = 0; i < 72 * 16; i++) if (frame[i * 3] || frame[i * 3 + 1] || frame[i * 3 + 2]) n++;
  return n;
};
const stored = (id) => JSON.parse(readFileSync(join(server.dataDir, "app-storage", `${id}.json`), "utf8"));
async function until(check, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return true; await sleep(25); }
  return false;
}

test("an app draws, and Back quits it and frees the screen", async () => {
  await install("app.test.back", `
draw("HI").then(() => {
  const unbind = listen("input", (e) => { if (e.key === "back" && e.action === "short") unbind(); });
});`);
  assert.equal((await post("/api/apps/launch?app_id=app.test.back")).status, 200);
  assert.ok(await until(async () => (await litPixels()) > 0), "the app drew");
  assert.equal(await running(), "app.test.back");
  await post("/api/input?key=back");
  assert.ok(await until(async () => (await running()) === null), "the app exited");
  assert.equal(await litPixels(), 0);
});

test("an app with no handles exits by itself", async () => {
  await install("app.test.done", `localStorage.setItem("ran", "yes");`);
  await post("/api/apps/launch?app_id=app.test.done");
  assert.ok(await until(async () => (await running()) === null));
  assert.equal(stored("app.test.done").ran, "yes");
});

test("quit stops timers, and a second quit is refused", async () => {
  await install("app.test.quit", `let n = 0; setInterval(() => { n++; localStorage.setItem("n", String(n)); }, 20);`);
  await post("/api/apps/launch?app_id=app.test.quit");
  assert.ok(await until(async () => { try { return Number(stored("app.test.quit").n) > 2; } catch { return false; } }));
  assert.equal((await post("/api/apps/quit")).status, 200);
  const n = stored("app.test.quit").n;
  await sleep(100);
  assert.equal(stored("app.test.quit").n, n, "the interval stopped");
  const again = await post("/api/apps/quit");
  assert.equal(again.status, 409);
});

test("an app imports its own modules and sees only the bar's globals", async () => {
  await install("app.test.globals", `
import { word } from "./lib/word.js";
localStorage.setItem("seen", [word, typeof process, typeof require, typeof fetch, typeof listen, typeof localStorage].join(","));`,
  { "lib/word.js": "export const word = 'ok';" });
  await post("/api/apps/launch?app_id=app.test.globals");
  assert.ok(await until(async () => (await running()) === null));
  assert.equal(stored("app.test.globals").seen, "ok,undefined,undefined,function,function,object");
});

test("localStorage persists between launches", async () => {
  await install("app.test.store", `localStorage.setItem("runs", String(Number(localStorage.getItem("runs") || 0) + 1));`);
  for (let i = 0; i < 2; i++) { await post("/api/apps/launch?app_id=app.test.store"); await until(async () => (await running()) === null); }
  assert.equal(stored("app.test.store").runs, "2");
});

test("launch refuses unknown and invalid ids", async () => {
  assert.equal((await post("/api/apps/launch?app_id=app.test.nothing")).status, 404);
  assert.equal((await post("/api/apps/launch?app_id=nope")).status, 400);
});

test("a new launch replaces the running app, and uninstall stops it", async () => {
  await install("app.test.one", `setInterval(() => {}, 1000);`);
  await install("app.test.two", `setInterval(() => {}, 1000);`);
  await post("/api/apps/launch?app_id=app.test.one");
  await post("/api/apps/launch?app_id=app.test.two");
  assert.equal(await running(), "app.test.two");
  assert.equal((await fetch(`${server.base}/api/apps?app_id=app.test.two`, { method: "DELETE" })).status, 200);
  assert.equal(await running(), null);
});

test("the context follows the bar's runtime where it differs from Node", async () => {
  await install("app.test.bar", `
const seen = [];
const tryIt = (fn) => { try { return String(fn()); } catch (err) { return err.name + ": " + err.message; } };
for (const name of ["Settings", "queueMicrotask", "URLSearchParams", "TextEncoder", "AbortSignal", "Blob", "Intl", "Reflect"]) seen.push(name + "=" + typeof globalThis[name]);
seen.push("findLast=" + typeof [].findLast, "groupBy=" + typeof Object.groupBy, "debug=" + typeof console.debug);
seen.push("id=" + typeof setTimeout(() => {}, 1));
seen.push("noDelay=" + tryIt(() => setTimeout(() => {})));
seen.push("extraArg=" + tryIt(() => setTimeout(() => {}, 1, "x")));
seen.push("abort=" + tryIt(() => new AbortController().abort()));
seen.push("searchParams=" + typeof new URL("http://localhost/?a=1").searchParams);
seen.push("listen=" + tryIt(() => listen("nothing", () => {})));
seen.push("number=" + (1234.5).toLocaleString());
seen.push("date=" + new Date(0).toLocaleDateString());
fetch("http://localhost/api/apps/running").then((r) => { seen.push("running=" + r.status); return fetch("http://localhost/api/nothing-here"); })
  .then((r) => { seen.push("unknown=" + r.status); return fetch("http://localhost/api/version"); })
  .then((r) => { seen.push("version=" + r.status); localStorage.setItem("seen", seen.join(",")); });`);
  await post("/api/apps/launch?app_id=app.test.bar");
  assert.ok(await until(async () => (await running()) === null));
  assert.deepEqual(stored("app.test.bar").seen.split(","), [
    "Settings=undefined", "queueMicrotask=undefined", "URLSearchParams=undefined", "TextEncoder=undefined",
    "AbortSignal=undefined", "Blob=undefined", "Intl=undefined", "Reflect=undefined",
    "findLast=undefined", "groupBy=undefined", "debug=undefined", "id=number",
    "noDelay=Error: Wrong argument count", "extraArg=Error: Wrong argument count",
    "abort=TypeError: (intermediate value).abort is not a function", "searchParams=undefined",
    "listen=TypeError: Unknown event type", "number=1234.5", "date=Thu Jan 01 1970",
    "running=403", "unknown=403", "version=200",
  ]);
});

test("an app with top-level await fails to start but is reported as running, as on the bar", async () => {
  await install("app.test.tla", `await Promise.resolve(); localStorage.setItem("ran", "yes");`);
  assert.equal((await post("/api/apps/launch?app_id=app.test.tla")).status, 200);
  await sleep(100);
  assert.equal(await running(), "app.test.tla");
  assert.match(server.output.join(""), /Await expression is not allowed here/);
  assert.throws(() => stored("app.test.tla"));
  assert.equal((await post("/api/apps/quit")).status, 200);
});
