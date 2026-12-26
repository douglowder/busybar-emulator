"use strict";
/*
 * Installed JavaScript apps, as the firmware's /api/apps routes manage them
 * (shapes and status codes from the bar's own /openapi.yaml). A package is the
 * .tgz that `busy-cli build` makes: one top folder named after the app id, with
 * appmeta/manifest.json, optional appmeta/settings.json and scripts/main.js.
 * Installed apps are unpacked under <dataDir>/apps/<id>/, and settings
 * documents are kept in <dataDir>/app-settings.json, which survives uninstall
 * as on the device.
 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");

const APP_ID_RE = /^[a-z0-9_-]+(\.[a-z0-9_-]+){2,}$/;
const MAX_PACKAGE = 100 * 1024 * 1024;

// message and errorCode are the firmware's own texts; detail says why, for the emulator's log.
class AppError extends Error {
  constructor(status, message, errorCode, detail) { super(message); this.status = status; this.errorCode = errorCode; this.detail = detail || message; }
}
const badRequest = (detail) => new AppError(400, "Bad Request", undefined, detail);
const cannotUnpack = (detail) => new AppError(400, "Cannot unpack", "unpack_error", detail);
const badManifest = (detail) => new AppError(400, "Invalid manifest", "manifest_error", detail);

/* ------------------------------- tar reader ------------------------------- */
// Regular files only, with ustar prefixes and pax/GNU long names. Returns Map<path, Buffer>.
function readTar(buf) {
  const files = new Map();
  let off = 0, longName = null;
  const field = (o, n) => { const s = buf.subarray(o, o + n); const z = s.indexOf(0); return s.subarray(0, z < 0 ? n : z).toString("utf8"); };
  while (off + 512 <= buf.length) {
    if (buf.subarray(off, off + 512).every((b) => b === 0)) break;
    let name = field(off, 100);
    const size = parseInt(field(off + 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(buf[off + 156] || 48);
    const prefix = field(off + 345, 155);
    if (prefix) name = prefix + "/" + name;
    const body = buf.subarray(off + 512, off + 512 + size);
    if (off + 512 + size > buf.length) throw cannotUnpack("Bad package: truncated tar");
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = body.toString("utf8").replace(/\0.*$/s, ""); continue; }
    if (type === "x") { const m = /\d+ path=([^\n]*)\n/.exec(body.toString("utf8")); if (m) longName = m[1]; continue; }
    if (type === "g") continue;
    if (longName) { name = longName; longName = null; }
    if (type !== "0" && type !== "\0") continue;
    name = path.posix.normalize(name.replace(/^\.\//, ""));
    if (name.startsWith("../") || path.posix.isAbsolute(name)) throw cannotUnpack("Bad package: path outside the package");
    files.set(name, Buffer.from(body));
  }
  return files;
}

function unpackPackage(buf) {
  let tar = buf;
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    try { tar = zlib.gunzipSync(buf); } catch (_) { throw cannotUnpack("Bad package: not gzip"); }
  }
  let files;
  try { files = readTar(tar); if (!files.size) throw cannotUnpack("Bad package: no files"); } catch (e) { if (e instanceof AppError) throw e; throw cannotUnpack("Bad package: not a tar archive"); }
  const manifests = [...files.keys()].filter((f) => /^([^/]+\/)?appmeta\/manifest\.json$/.test(f));
  if (manifests.length !== 1) throw badManifest("Bad package: expected one appmeta/manifest.json");
  const top = manifests[0].slice(0, manifests[0].indexOf("appmeta/"));
  let manifest;
  try { manifest = JSON.parse(files.get(manifests[0]).toString("utf8")); } catch (_) { throw badManifest("Bad manifest: not JSON"); }
  for (const key of ["id", "name", "version", "api_version", "author"]) {
    if (typeof manifest[key] !== "string" || !manifest[key]) throw badManifest(`Bad manifest: '${key}' required`);
  }
  if (!APP_ID_RE.test(manifest.id)) throw badManifest("Bad manifest: invalid id");
  const own = new Map();
  for (const [name, data] of files) if (name.startsWith(top)) own.set(name.slice(top.length), data);
  if (!own.has("scripts/main.js")) throw cannotUnpack("Bad package: scripts/main.js missing");
  return { manifest, files: own };
}

function semverAtMost(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0), pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0); }
  return true;
}

/* ------------------------------ settings docs ----------------------------- */
function fieldDefaults(fields) {
  const out = {};
  for (const [id, f] of Object.entries(fields || {})) out[id] = f.type === "group" ? fieldDefaults(f.fields) : f.default;
  return out;
}
// Every field present and valid; unknown keys dropped. Returns the cleaned values or throws.
function checkValues(fields, values, where) {
  if (!values || typeof values !== "object" || Array.isArray(values)) throw badRequest(`Bad settings: '${where || "values"}' must be an object`);
  const out = {};
  for (const [id, f] of Object.entries(fields || {})) {
    const at = where ? `${where}.${id}` : id, v = values[id];
    if (v === undefined) throw badRequest(`Bad settings: '${at}' missing`);
    const bad = () => badRequest(`Bad settings: '${at}' is not a valid ${f.type}`);
    switch (f.type) {
      case "group": out[id] = checkValues(f.fields, v, at); continue;
      case "boolean": if (typeof v !== "boolean") throw bad(); break;
      case "integer":
        if (!Number.isInteger(v) || (f.min != null && v < f.min) || (f.max != null && v > f.max)) throw bad();
        break;
      case "enum": if (!(f.options || []).some((o) => o.value === v)) throw bad(); break;
      case "geolocation": if (!v || typeof v !== "object") throw bad(); break;
      default: if (typeof v !== "string") throw bad();
    }
    out[id] = v;
  }
  return out;
}

function createAppStore({ dataDir, apiSemver }) {
  const appsDir = path.join(dataDir, "apps");
  const settingsFile = path.join(dataDir, "app-settings.json");
  const staged = new Map();   // install_key → { manifest, files }

  const appDir = (id) => path.join(appsDir, id);
  function readJsonFile(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { return null; } }
  function manifestOf(id) { return APP_ID_RE.test(id) ? readJsonFile(path.join(appDir(id), "appmeta", "manifest.json")) : null; }
  function info(m) {
    const out = { id: m.id, name: m.name, version: m.version, api_version: m.api_version, author: m.author, description: m.description || "", is_debug: !!m.is_debug };
    if (fs.existsSync(path.join(appDir(m.id), "appmeta", "icon_front_8x8.png"))) out.icon_path = `/ext/user_assets/${m.id}/appmeta/icon_front_8x8.png`;
    return out;
  }
  function checkId(id) { if (typeof id !== "string" || !APP_ID_RE.test(id)) throw badRequest("missing or invalid app_id"); }
  function requireApp(id) { checkId(id); const m = manifestOf(id); if (!m) throw new AppError(404, "Not Found", undefined, `no app ${id} installed`); return m; }

  function stage(buf) {
    if (buf.length > MAX_PACKAGE) throw new AppError(413, "Application package too large");
    const pkg = unpackPackage(buf);
    if (!semverAtMost(pkg.manifest.api_version, apiSemver)) {
      throw new AppError(409, "API version required by the application is not compatible with the firmware", "api_mismatch");
    }
    let key; do { key = crypto.randomInt(1, 2 ** 31 - 1); } while (staged.has(key));
    staged.set(key, pkg);
    const old = manifestOf(pkg.manifest.id);
    return Object.assign({ result: "OK", install_key: key, staged: info(pkg.manifest) }, old ? { installed: info(old) } : {});
  }

  function install(keyParam) {
    const key = Number(keyParam), pkg = staged.get(key);
    if (!Number.isInteger(key) || !pkg) throw badRequest("unknown or used install_key");
    staged.delete(key);
    const dir = appDir(pkg.manifest.id);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [name, data] of pkg.files) { const file = path.join(dir, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); }
    return pkg.manifest;
  }

  function list() {
    let ids = [];
    try { ids = fs.readdirSync(appsDir); } catch (_) {}
    return ids.map(manifestOf).filter(Boolean).map(info);
  }

  function remove(id) { requireApp(id); fs.rmSync(appDir(id), { recursive: true, force: true }); }

  function schemaOf(id) {
    requireApp(id);
    const schema = readJsonFile(path.join(appDir(id), "appmeta", "settings.json"));
    if (!schema) throw new AppError(404, "Application has no settings schema");
    if (!Number.isInteger(schema.version) || !schema.fields) throw new AppError(503, "Invalid settings schema");
    return schema;
  }
  function allSettings() { return readJsonFile(settingsFile) || {}; }
  function saveSettings(all) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = settingsFile + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(all, null, 1)); fs.renameSync(tmp, settingsFile);
  }
  // A stored document from another schema version is dropped, as on the device.
  function getSettings(id) {
    const schema = schemaOf(id), all = allSettings(), doc = all[id];
    if (doc && doc.version === schema.version) return doc;
    all[id] = { version: schema.version, values: fieldDefaults(schema.fields) };
    saveSettings(all);
    return all[id];
  }
  function putSettings(id, body) {
    const schema = schemaOf(id);
    if (!body || body.version !== schema.version) throw badRequest("Bad settings: version does not match the application settings");
    const all = allSettings();
    all[id] = { version: schema.version, values: checkValues(schema.fields, body.values) };
    saveSettings(all);
  }
  function resetSettings(id) {
    const schema = schemaOf(id), all = allSettings();
    all[id] = { version: schema.version, values: fieldDefaults(schema.fields) };
    saveSettings(all);
  }

  return { stage, install, list, remove, manifestOf, appDir, requireApp, getSettings, putSettings, resetSettings, checkId };
}

module.exports = { createAppStore, AppError, MAX_PACKAGE, readTar };
