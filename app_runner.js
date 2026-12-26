"use strict";
/*
 * Runs one installed JavaScript app at a time, as the firmware does. The app's
 * scripts load as ES modules (vm.SourceTextModule, which needs
 * `node --experimental-vm-modules`) in a vm context whose globals are what the
 * bar's runtime gives an app: console, fetch with Request/Response/Headers/URL,
 * timers, localStorage, listen(), AbortController, DOMException and FormData.
 * Where the bar differs from Node, the context follows the bar (see
 * matchBarRuntime): a probe app run on both found each difference listed there.
 * A vm context is not a security boundary, which is why the server listens on
 * loopback by default.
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

// The bar's AbortController is a stub: its objects have no signal and no abort().
class BarAbortController {}

// The bar's URL objects have no searchParams.
class BarURL extends URL {
  get searchParams() { return undefined; }
}

// What a probe app found missing or different on the bar (api_semver 29.1.0).
const BAR_MISSING_GLOBALS = [
  "Reflect", "Intl", "WebAssembly", "FinalizationRegistry", "Iterator", "escape", "unescape",
  "DisposableStack", "AsyncDisposableStack", "SuppressedError", "Float16Array",
];
function matchBarRuntime(context) {
  vm.runInContext(`(() => {
    for (const name of ${JSON.stringify(BAR_MISSING_GLOBALS)}) delete globalThis[name];
    delete Array.prototype.findLast;
    delete Array.prototype.toSorted;
    delete Promise.withResolvers;
    delete Object.groupBy;
    Number.prototype.toLocaleString = Number.prototype.toString;
    // The bar gives the UTC date, in the form of toDateString.
    Date.prototype.toLocaleDateString = function () {
      const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      return days[this.getUTCDay()] + " " + months[this.getUTCMonth()] + " " + String(this.getUTCDate()).padStart(2, "0") + " " + this.getUTCFullYear();
    };
  })()`, context);
}

function createAppRunner({ store, dataDir, deviceBase, log, onExit }) {
  const storageDir = path.join(dataDir, "app-storage");
  let app = null;   // { id, handles: Set, listener, alive, aborts: Set, timers: Map }

  function finish(a, reason) {
    if (!a.alive) return;
    a.alive = false;
    for (const t of a.timers.values()) (t.kind === "interval" ? clearInterval : clearTimeout)(t.node);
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
    return { log: out("log"), info: out("log"), warn: out("warn"), error: out("error") };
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
      // The bar's fetch ignores a signal.
      const { signal: _ignored, ...rest } = init || {};
      const req = new Request(input instanceof Request ? input.clone() : input, rest);
      const url = new URL(req.url);
      const device = url.hostname === "localhost" && (url.port === "" || url.port === "80");
      const target = device ? deviceBase() + url.pathname + url.search : url.href;
      const ctl = new AbortController();
      const headers = new Headers(req.headers);
      headers.set("x-busybar-fetch", "js");
      const h = track(a, "fetch");
      a.aborts.add(ctl);
      try {
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
        return await fetch(target, { method: req.method, headers, body: body && body.byteLength ? body : undefined, signal: ctl.signal });
      } finally {
        a.aborts.delete(ctl);
        untrack(a, h);
      }
    };
  }

  // On the bar a timer takes exactly (callback, delay) and its id is a number.
  function makeTimers(a) {
    let nextId = 1;
    const add = (kind) => function (fn, ms) {
      if (arguments.length !== 2) throw new Error("Wrong argument count");
      if (!a.alive) return 0;
      const id = nextId++;
      const h = track(a, kind);
      const run = () => {
        if (!a.alive) return;
        if (kind === "timeout") { a.timers.delete(id); untrack(a, h); }
        try { if (typeof fn === "function") fn(); } catch (err) { a.console.error(`uncaught: ${err && err.stack || err}`); }
      };
      a.timers.set(id, { kind, h, node: kind === "interval" ? setInterval(run, ms) : setTimeout(run, ms) });
      return id;
    };
    const remove = (id) => {
      const t = a.timers.get(id); if (!t) return;
      (t.kind === "interval" ? clearInterval : clearTimeout)(t.node); a.timers.delete(id); untrack(a, t.h);
    };
    return {
      setTimeout: add("timeout"), clearTimeout: remove,
      setInterval: add("interval"), clearInterval: remove,
    };
  }

  function makeContext(a) {
    const listen = (event, fn) => {
      if (event !== "input") throw new TypeError("Unknown event type");
      if (a.listener) throw new TypeError("Handler override is forbidden");
      a.listener = fn;
      return () => { if (a.listener === fn) { a.listener = null; checkExit(a); } };
    };
    const context = vm.createContext({
      console: a.console, fetch: makeFetch(a), ...makeTimers(a), localStorage: makeStorage(a.id), listen,
      URL: BarURL, Request, Response, Headers, AbortController: BarAbortController, DOMException, FormData,
    });
    matchBarRuntime(context);
    return context;
  }

  async function loadModules(a, dir) {
    const cache = new Map();
    const load = (file) => {
      if (!file.startsWith(dir + path.sep)) throw new Error(`import outside the app: ${file}`);
      if (!cache.has(file)) {
        cache.set(file, new vm.SourceTextModule(fs.readFileSync(file, "utf8"), {
          identifier: file, context: a.context,
          importModuleDynamically: () => { throw new RangeError("Module cannot be instantiated"); },
        }));
      }
      return cache.get(file);
    };
    const main = load(path.join(dir, "scripts", "main.js"));
    await main.link((spec, ref) => {
      if (!spec.startsWith(".") && !spec.startsWith("/")) throw new Error(`import of '${spec}': only the app's own files can be imported`);
      return load(path.resolve(path.dirname(ref.identifier), spec));
    });
    // The bar parses an app as a script: top-level await is a syntax error there.
    for (const m of cache.values()) if (m.hasTopLevelAwait()) throw new SyntaxError(`Await expression is not allowed here [${path.basename(m.identifier)}]`);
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
      // The bar answers OK, logs "Error running JS app" and reports the app as running until it is quit.
      log(`app ${id} failed to start: ${err.message}`, "error");
      process.stderr.write(`[${id}] ${err.message}\n`);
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
