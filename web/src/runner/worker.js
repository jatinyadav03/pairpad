// Runs one program and reports what it printed. This file is loaded as text and started as a
// Web Worker inside a sandboxed, opaque-origin iframe (see sandbox.ts), so the code it runs has
// no access to the page, the DOM, the user's cookies or the app's API.
//
// Messages out: {type:"loading"} {type:"started"} {type:"out", stream, text} {type:"done", exitCode}
// "started" is sent once the language is ready, so the caller's time limit covers only the
// program, not a one-time download of Python.

/* global importScripts, loadPyodide */
const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/";

const send = (m) => postMessage(m);
const out = (stream, text) => send({ type: "out", stream, text });

self.onmessage = (e) => {
  const { language, code } = e.data;
  (language === "python" ? runPython(code) : runJs(code)).catch((err) => {
    out("stderr", String(err && err.message ? err.message : err) + "\n");
    send({ type: "done", exitCode: 1 });
  });
};

// ------------------------------------------------------------------ JavaScript

// Like Node, the program is finished once its top level has run and no timers are left.
// An uncaught error (sync, in a timer, or an unhandled rejection) ends it with exit code 1.
async function runJs(code) {
  const timers = new Set();
  let topLevelDone = false;
  let ended = false;
  const end = (exitCode) => {
    if (ended) return;
    ended = true;
    send({ type: "done", exitCode });
  };
  const maybeEnd = () => topLevelDone && timers.size === 0 && end(0);
  const uncaught = (err) => {
    out("stderr", describeError(err));
    end(1);
  };

  const { setTimeout: st, clearTimeout: ct, setInterval: si, clearInterval: ci } = self;
  self.setTimeout = (fn, ms, ...args) => {
    const id = st(() => {
      timers.delete(id);
      try {
        if (typeof fn === "function") fn(...args);
      } catch (err) {
        return uncaught(err);
      }
      maybeEnd();
    }, ms);
    timers.add(id);
    return id;
  };
  self.setInterval = (fn, ms, ...args) => {
    const id = si(() => {
      try {
        fn(...args);
      } catch (err) {
        uncaught(err);
      }
    }, ms);
    timers.add(id);
    return id;
  };
  self.clearTimeout = (id) => {
    if (timers.delete(id)) ct(id);
    queueMicrotask(maybeEnd);
  };
  self.clearInterval = (id) => {
    if (timers.delete(id)) ci(id);
    queueMicrotask(maybeEnd);
  };
  self.addEventListener("unhandledrejection", (e) => {
    e.preventDefault();
    uncaught(e.reason);
  });

  const print = (stream) => (...args) => out(stream, args.map((a) => (typeof a === "string" ? a : inspect(a))).join(" ") + "\n");
  for (const m of ["log", "info", "debug", "table", "dir"]) console[m] = print("stdout");
  for (const m of ["error", "warn", "trace"]) console[m] = print("stderr");

  send({ type: "started" });
  const AsyncFunction = (async () => {}).constructor;
  let program;
  try {
    program = new AsyncFunction(code);
  } catch (err) {
    return uncaught(err); // syntax error
  }
  try {
    await program();
  } catch (err) {
    return uncaught(err);
  }
  topLevelDone = true;
  maybeEnd();
}

// `new AsyncFunction(code)` wraps the code in two header lines.
const HEADER_LINES = 2;

function describeError(err) {
  if (!(err instanceof Error)) return `Uncaught ${inspect(err)}\n`;
  const m = /<anonymous>:(\d+):(\d+)/.exec(err.stack || "");
  const where = m ? ` (line ${Number(m[1]) - HEADER_LINES})` : "";
  return `Uncaught ${err.name}: ${err.message}${where}\n`;
}

/** A small version of Node's util.inspect, so console.log output looks familiar. */
function inspect(v, depth = 0, seen = new Set()) {
  if (v === null) return "null";
  switch (typeof v) {
    case "undefined": return "undefined";
    case "string": return depth === 0 ? v : `'${v.replace(/'/g, "\\'")}'`;
    case "number": case "boolean": return String(v);
    case "bigint": return `${v}n`;
    case "symbol": return v.toString();
    case "function": return `[Function: ${v.name || "(anonymous)"}]`;
  }
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  if (v instanceof Date) return v.toISOString();
  if (v instanceof RegExp) return String(v);
  if (seen.has(v)) return "[Circular]";
  if (depth > 2) return Array.isArray(v) ? "[Array]" : "[Object]";
  seen.add(v);
  try {
    const inner = (x) => inspect(x, depth + 1, seen);
    if (Array.isArray(v)) return v.length ? `[ ${v.map(inner).join(", ")} ]` : "[]";
    if (v instanceof Map) return `Map(${v.size}) { ${[...v].map(([k, x]) => `${inner(k)} => ${inner(x)}`).join(", ")} }`;
    if (v instanceof Set) return `Set(${v.size}) { ${[...v].map(inner).join(", ")} }`;
    const keys = Object.keys(v);
    const name = v.constructor && v.constructor !== Object ? `${v.constructor.name} ` : "";
    if (!keys.length) return `${name}{}`;
    const key = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : `'${k}'`);
    return `${name}{ ${keys.map((k) => `${key(k)}: ${inner(v[k])}`).join(", ")} }`;
  } finally {
    seen.delete(v);
  }
}

// ---------------------------------------------------------------------- Python

let pyodide = null;

async function runPython(code) {
  if (!pyodide) {
    send({ type: "loading" });
    importScripts(PYODIDE + "pyodide.js");
    pyodide = await loadPyodide({ indexURL: PYODIDE });
    const writer = (stream) => {
      const decoder = new TextDecoder();
      return { write: (bytes) => (out(stream, decoder.decode(bytes, { stream: true })), bytes.length) };
    };
    pyodide.setStdout(writer("stdout"));
    pyodide.setStderr(writer("stderr"));
    pyodide.setStdin({ stdin: () => null }); // no input, like the server sandbox: input() raises EOFError
  }
  send({ type: "started" });
  const globals = pyodide.globals.get("dict")(); // every run starts with a clean namespace
  globals.set("__name__", "__main__");
  try {
    await pyodide.runPythonAsync(code, { globals, filename: "main.py" });
    flushPython();
    send({ type: "done", exitCode: 0 });
  } catch (err) {
    flushPython();
    out("stderr", cleanTraceback(String(err.message || err)));
    send({ type: "done", exitCode: 1 });
  } finally {
    globals.destroy();
  }
}

function flushPython() {
  try {
    pyodide.runPython("import sys\nsys.stdout.flush()\nsys.stderr.flush()");
  } catch {
    /* nothing to flush */
  }
}

/** Drop Pyodide's own frames so the traceback shows only the user's code. */
function cleanTraceback(tb) {
  const lines = tb.split("\n");
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^ {2}File "\/lib\//.test(lines[i])) {
      while (i + 1 < lines.length && /^ {4}/.test(lines[i + 1])) i++; // its source line and carets
      continue;
    }
    kept.push(lines[i]);
  }
  return kept.join("\n").replace(/\n*$/, "\n");
}
