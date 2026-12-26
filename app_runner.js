"use strict";
/*
 * Runs one installed JavaScript app at a time, as the firmware does. The app's
 * scripts load as ES modules (vm.SourceTextModule, which needs
 * `node --experimental-vm-modules`) in a vm context whose globals are what the
 * bar's runtime gives an app: console, fetch with Request/Response/Headers/URL,
 * timers, localStorage, listen() and Settings, plus the web classes
 * @busy-app/busy-lib touches. A vm context is not a security boundary, which is
 * why the server listens on loopback by default.
 *
 * Device calls: a package built without --addr calls http://localhost, which
 * the context's fetch sends to this emulator. Other URLs go to the network.
 *
 * Lifecycle: the runner counts the app's open handles (each timer, each
 * unsettled fetch, its input listener). At zero the app has exited, as on the
 * bar. Quitting drops every handle and aborts the app's requests.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { AppError } = require("./app_store");

function createAppRunner({ store, dataDir, deviceBase, log, onExit }) {
  const storageDir = path.join(dataDir, "app-storage");
  let app = null;   // { id, handles: Set, listener, alive, aborts: Set, timers: Map }

  function finish(a, reason) {
    if (!a.alive) return;
    a.alive = false;
    for (const [id, t] of a.timers) (t.kind === "interval" ? clearInterval : clearTimeout)(id);
    a.timers.clear();
    for (const c of a.aborts) c.abort(new Error("app quit"));
    a.aborts.clear();
    a.handles.clear();
    a.listener = null;
    if (app === a) app = null;
    log(`app ${a.id} ${reason}`);
    onExit(a.id, reason);
  }
  // After the microtask queue drains, so code after an app's await can still add a handle.
  function checkExit(a) {
    setImmediate(() => { if (a.alive && a.started && a.handles.size === 0 && !a.listener) finish(a, "exited: no handles left"); });
  }
  function track(a, kind) { const h = { kind }; a.handles.add(h); return h; }
  function untrack(a, h) { a.handles.delete(h); checkExit(a); }

  // Silent once the app has quit: on the bar its code stops with it.
  function makeConsole(a) {
    const id = a.id;
    const out = (level) => (...args) => {
      if (!a.alive) return;
      const text = args.map((v) => (typeof v === "string" ? v : (() => { try { return JSON.stringify(v); } catch (_) { return String(v); } })())).join(" ");
      (level === "error" ? process.stderr : process.stdout).write(`[${id}] ${text}\n`);
      log(`${id}: ${text}`, level);
    };
    return { log: out("log"), info: out("log"), debug: out("log"), warn: out("warn"), error: out("error") };
  }

  function makeStorage(id) {
    const file = path.join(storageDir, `${id}.json`);
    let data = {};
    try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) {}
    const save = () => { fs.mkdirSync(storageDir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };
    return {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(data, String(k)) ? data[String(k)] : null),
      setItem: (k, v) => { data[String(k)] = String(v); save(); },
      removeItem: (k) => { delete data[String(k)]; save(); },
      clear: () => { data = {}; save(); },
      key: (i) => Object.keys(data)[i] ?? null,
      get length() { return Object.keys(data).length; },
    };
  }

  function makeFetch(a) {
    return async function appFetch(input, init) {
      if (!a.alive) throw new Error("app is not running");
      // A clone, so the app can pass the same Request again, as it can on the bar.
      const req = new Request(input instanceof Request ? input.clone() : input, init);
      const url = new URL(req.url);
      const device = url.hostname === "localhost" && (url.port === "" || url.port === "80");
      const target = device ? deviceBase() + url.pathname + url.search : url.href;
      const ctl = new AbortController();
      const onAbort = () => ctl.abort(req.signal.reason);
      if (req.signal.aborted) onAbort(); else req.signal.addEventListener("abort", onAbort);
      const h = track(a, "fetch");
      a.aborts.add(ctl);
      try {
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
        return await fetch(target, { method: req.method, headers: req.headers, body: body && body.byteLength ? body : undefined, signal: ctl.signal });
      } finally {
        a.aborts.delete(ctl);
        req.signal.removeEventListener("abort", onAbort);
        untrack(a, h);
      }
    };
  }

  function makeTimers(a) {
    const add = (kind, setter, clearer) => (fn, ms, ...args) => {
      if (!a.alive) return 0;
      const h = track(a, kind);
      const id = setter(() => {
        if (!a.alive) return;
        if (kind === "timeout") { a.timers.delete(id); untrack(a, h); }
        try { fn(...args); } catch (err) { a.console.error(`uncaught: ${err && err.stack || err}`); }
      }, ms);
      a.timers.set(id, { kind, h });
      return id;
    };
    const remove = (clearer) => (id) => {
      const t = a.timers.get(id); if (!t) return;
      clearer(id); a.timers.delete(id); untrack(a, t.h);
    };
    return {
      setTimeout: add("timeout", setTimeout), clearTimeout: remove(clearTimeout),
      setInterval: add("interval", setInterval), clearInterval: remove(clearInterval),
    };
  }

  function makeContext(a) {
    const settings = {
      load: async () => store.getSettings(a.id),
      save: async (values) => { const doc = store.getSettings(a.id); store.putSettings(a.id, { version: doc.version, values }); },
    };
    const listen = (event, fn) => {
      if (event !== "input") throw new Error(`listen: unknown event '${event}'`);
      if (a.listener) throw new Error("listen: already listening for input");
      a.listener = fn;
      return () => { if (a.listener === fn) { a.listener = null; checkExit(a); } };
    };
    return vm.createContext({
      console: a.console, fetch: makeFetch(a), ...makeTimers(a), localStorage: makeStorage(a.id), listen, Settings: settings,
      URL, URLSearchParams, Request, Response, Headers, TextEncoder, TextDecoder,
      AbortController, AbortSignal, DOMException, FormData, Blob, queueMicrotask,
    });
  }

  async function loadModules(a, dir) {
    const cache = new Map();
    const load = (file) => {
      if (!file.startsWith(dir + path.sep)) throw new Error(`import outside the app: ${file}`);
      if (!cache.has(file)) cache.set(file, new vm.SourceTextModule(fs.readFileSync(file, "utf8"), { identifier: file, context: a.context }));
      return cache.get(file);
    };
    const main = load(path.join(dir, "scripts", "main.js"));
    await main.link((spec, ref) => {
      if (!spec.startsWith(".") && !spec.startsWith("/")) throw new Error(`import of '${spec}': only the app's own files can be imported`);
      return load(path.resolve(path.dirname(ref.identifier), spec));
    });
    return main;
  }

  async function launch(id) {
    store.requireApp(id);
    if (typeof vm.SourceTextModule !== "function") {
      throw new AppError(503, "Failed to launch the application", undefined, "start the emulator with node --experimental-vm-modules (npm start does)");
    }
    if (app) finish(app, "quit: another app launched");
    const a = { id, handles: new Set(), timers: new Map(), aborts: new Set(), listener: null, alive: true, started: false };
    a.console = makeConsole(a);
    a.context = makeContext(a);
    app = a;
    log(`app ${id} launched`);
    try {
      const main = await loadModules(a, store.appDir(id));
      const done = main.evaluate();
      a.started = true;
      checkExit(a);
      done.catch((err) => { a.console.error(`uncaught: ${err && err.stack || err}`); finish(a, "exited: uncaught error"); });
    } catch (err) {
      finish(a, `failed to start: ${err.message}`);
      throw new AppError(503, "Failed to launch the application", undefined, err.message);
    }
  }

  function quit() {
    if (!app) throw new AppError(409, "Application is not running");
    finish(app, "quit");
  }

  function input(key, action) {
    const a = app;
    if (!a || !a.listener) return false;
    try { a.listener({ key, action }); } catch (err) { a.console.error(`uncaught in input handler: ${err && err.stack || err}`); }
    return true;
  }

  return { launch, quit, input, running: () => (app ? app.id : null), stopIfRunning: (id) => { if (app && app.id === id) finish(app, "quit: uninstalled"); } };
}

module.exports = { createAppRunner };
