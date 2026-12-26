// The /api/apps store routes, with packages packed by the system tar in a temp folder.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./server.mjs";
import { pack as packApp } from "./pack.mjs";

const ID = "app.test.store";
let server, pkgDir;

const SETTINGS = (version) => ({
  format_version: 1, version,
  fields: {
    mode: { label: "Mode", type: "enum", default: "a", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
    count: { label: "Count", type: "integer", default: 3, min: 1, max: 9 },
    more: { label: "More", type: "group", fields: { on: { label: "On", type: "boolean", default: false } } },
  },
});
function pack({ id = ID, version = "1.0.0", apiVersion = "27.12.0", settingsVersion = 1 } = {}) {
  return packApp(pkgDir, { id, version, apiVersion, settings: SETTINGS(settingsVersion), scripts: { "main.js": "console.log('hi');\n" } });
}

const call = async (method, path, body) => {
  const res = await fetch(server.base + path, { method, body, headers: body && !(body instanceof Buffer) ? { "content-type": "application/json" } : undefined });
  return { status: res.status, body: await res.json() };
};

async function install(opts) {
  const staged = await call("POST", "/api/apps/stage", pack(opts));
  assert.equal(staged.status, 200, JSON.stringify(staged.body));
  const done = await call("POST", `/api/apps/install?install_key=${staged.body.install_key}`);
  assert.equal(done.status, 200);
  return staged.body;
}

before(async () => { server = await startServer(); pkgDir = mkdtempSync(join(tmpdir(), "busybar-pkg-")); });
after(() => { server?.stop(); rmSync(pkgDir, { recursive: true, force: true }); });

test("stage, install and list", async () => {
  const staged = await install();
  assert.equal(staged.staged.id, ID);
  assert.equal(staged.installed, undefined);
  const again = await call("POST", "/api/apps/stage", pack({ version: "1.1.0" }));
  assert.equal(again.body.installed.version, "1.0.0");
  const list = await call("GET", "/api/apps/list");
  assert.deepEqual(list.body.apps.map((a) => [a.id, a.version]), [[ID, "1.0.0"]]);
});

test("an install key works once", async () => {
  const staged = await call("POST", "/api/apps/stage", pack());
  assert.equal((await call("POST", `/api/apps/install?install_key=${staged.body.install_key}`)).status, 200);
  assert.deepEqual(await call("POST", `/api/apps/install?install_key=${staged.body.install_key}`), { status: 400, body: { error: "Bad Request" } });
});

test("stage refuses bad packages and newer API versions", async () => {
  assert.deepEqual(await call("POST", "/api/apps/stage", Buffer.from("nope")), { status: 400, body: { error: "Cannot unpack", error_code: "unpack_error" } });
  assert.equal((await call("POST", "/api/apps/stage", pack({ id: "Bad.Id" }))).body.error_code, "manifest_error");
  const newer = await call("POST", "/api/apps/stage", pack({ apiVersion: "99.0.0" }));
  assert.equal(newer.status, 409);
  assert.equal(newer.body.error_code, "api_mismatch");
});

test("settings start at the defaults, take a valid document, and reset", async () => {
  await install();
  const path = `/api/apps/settings?app_id=${ID}`;
  assert.deepEqual((await call("GET", path)).body, { version: 1, values: { mode: "a", count: 3, more: { on: false } } });
  const doc = { version: 1, values: { mode: "b", count: 9, more: { on: true }, extra: 1 } };
  assert.equal((await call("PUT", path, JSON.stringify(doc))).status, 200);
  assert.deepEqual((await call("GET", path)).body, { version: 1, values: { mode: "b", count: 9, more: { on: true } } });
  for (const bad of [{ ...doc, version: 2 }, { version: 1, values: { mode: "c", count: 1, more: { on: true } } }, { version: 1, values: { mode: "a", count: 10, more: { on: true } } }, { version: 1, values: { mode: "a", count: 1 } }]) {
    assert.deepEqual(await call("PUT", path, JSON.stringify(bad)), { status: 400, body: { error: "Bad Request" } }, JSON.stringify(bad));
  }
  assert.equal((await call("DELETE", path)).status, 200);
  assert.equal((await call("GET", path)).body.values.mode, "a");
});

test("a new settings version drops the stored values", async () => {
  await install();
  const path = `/api/apps/settings?app_id=${ID}`;
  await call("PUT", path, JSON.stringify({ version: 1, values: { mode: "b", count: 2, more: { on: true } } }));
  await install({ settingsVersion: 2 });
  assert.deepEqual((await call("GET", path)).body, { version: 2, values: { mode: "a", count: 3, more: { on: false } } });
});

test("uninstall removes the app and keeps its settings", async () => {
  await install({ settingsVersion: 2 });
  const path = `/api/apps/settings?app_id=${ID}`;
  await call("PUT", path, JSON.stringify({ version: 2, values: { mode: "b", count: 5, more: { on: false } } }));
  assert.equal((await call("DELETE", `/api/apps?app_id=${ID}`)).status, 200);
  assert.deepEqual((await call("GET", "/api/apps/list")).body.apps, []);
  assert.deepEqual(await call("DELETE", `/api/apps?app_id=${ID}`), { status: 404, body: { error: "Not Found" } });
  assert.deepEqual(await call("GET", "/api/apps/settings?app_id=bad"), { status: 400, body: { error: "Bad Request" } });
  await install({ settingsVersion: 2 });
  assert.equal((await call("GET", path)).body.values.count, 5);
});
