// Runs code in the browser, for servers that can't run Docker (e.g. a free host).
//
// The code runs in a Web Worker inside an <iframe sandbox="allow-scripts">. Each layer closes
// one avenue of abuse, since the code may have been written by someone else in the document:
//
//   sandbox without allow-same-origin   opaque origin: no cookies, no localStorage, no access to
//                                       this page or its DOM, and requests to the app's API carry
//                                       no session
//   CSP connect-src                     the only reachable host is the CDN that serves Python
//   no allow-top-navigation / popups    can't redirect the page or open windows
//   Web Worker                          an infinite loop blocks the worker, not the page
//   time limit                          the whole iframe is removed, which kills the worker
//   output limit                        same, once the program prints more than 64 KB
//
// JavaScript gets a fresh worker per run. Python keeps its worker between runs, because loading
// Pyodide (Python compiled to WebAssembly) takes a few seconds; the time limit starts once it
// has loaded, and every run gets a clean set of globals.
import workerSource from "./worker.js?raw";

export interface LocalRun {
  status: "ok" | "error" | "timeout";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
}

export const LIMITS = { timeoutMs: 5_000, loadTimeoutMs: 60_000, maxOutput: 64 << 10 };

const CDN = "https://cdn.jsdelivr.net";
const CSP = [
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: ${CDN}`,
  "worker-src blob:",
  `connect-src ${CDN}`,
].join("; ");

// Runs inside the iframe: relays messages between this page and the worker. Python's worker
// is kept for the next run; any other worker is thrown away when its program ends.
const FRAME_SCRIPT = `
const source = ${JSON.stringify(workerSource)};
const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
let python = null;
addEventListener("message", (e) => {
  if (e.source !== parent) return;
  const isPython = e.data.language === "python";
  const w = isPython ? (python ??= new Worker(url)) : new Worker(url);
  w.onmessage = (m) => {
    parent.postMessage(m.data, "*");
    if (m.data.type === "done" && !isPython) w.terminate();
  };
  w.onerror = (err) => {
    err.preventDefault();
    parent.postMessage({ type: "out", stream: "stderr", text: (err.message || "worker error") + "\\n" }, "*");
    parent.postMessage({ type: "done", exitCode: 1 }, "*");
  };
  w.postMessage(e.data);
});
parent.postMessage({ type: "frame-ready" }, "*");
`;

const SRCDOC = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${CSP}"><script>${FRAME_SCRIPT.replace(/<\//g, "<\\/")}</script>`;

type FromFrame =
  | { type: "frame-ready" | "loading" | "started" }
  | { type: "out"; stream: "stdout" | "stderr"; text: string }
  | { type: "done"; exitCode: number };

let frame: HTMLIFrameElement | null = null;
let frameReady: Promise<void> | null = null;

function getFrame(): Promise<HTMLIFrameElement> {
  if (!frame) {
    const f = document.createElement("iframe");
    f.sandbox.add("allow-scripts");
    f.style.display = "none";
    f.title = "code sandbox";
    frameReady = new Promise((resolve) => {
      const onMsg = (e: MessageEvent) => {
        if (e.source === f.contentWindow && e.data?.type === "frame-ready") {
          removeEventListener("message", onMsg);
          resolve();
        }
      };
      addEventListener("message", onMsg);
    });
    f.srcdoc = SRCDOC;
    document.body.append(f);
    frame = f;
  }
  const f = frame;
  return frameReady!.then(() => f);
}

/** Removes the sandbox (killing whatever runs in it). The next run builds a new one. */
function destroyFrame() {
  frame?.remove();
  frame = null;
  frameReady = null;
}

async function stripTypes(code: string): Promise<string> {
  const { transform } = await import("sucrase");
  return transform(code, { transforms: ["typescript"], disableESTransforms: true }).code;
}

/**
 * Runs `code` and resolves with what it printed. `onLoading` fires if the language has to be
 * downloaded first (Python, on the first run in this tab).
 */
export async function runInBrowser(language: string, code: string, onLoading?: () => void): Promise<LocalRun> {
  if (language === "typescript") {
    try {
      code = await stripTypes(code);
    } catch (e) {
      return { status: "error", exitCode: 1, stdout: "", stderr: `SyntaxError: ${(e as Error).message}\n`, durationMs: 0, truncated: false };
    }
  }
  const f = await getFrame();
  return new Promise<LocalRun>((resolve) => {
    let stdout = "";
    let stderr = "";
    let size = 0;
    let started = 0;
    let timer = setTimeout(() => stop("error", "[stopped: Python took too long to load]"), LIMITS.loadTimeoutMs);

    const finish = (status: LocalRun["status"], exitCode: number | null, truncated = false) => {
      clearTimeout(timer);
      removeEventListener("message", onMsg);
      resolve({ status, exitCode, stdout, stderr, durationMs: started ? Math.round(performance.now() - started) : 0, truncated });
    };
    /** Ends a run that is still going: kills the sandbox and says why. */
    const stop = (status: LocalRun["status"], note: string, truncated = false) => {
      destroyFrame();
      stderr += (stderr && !stderr.endsWith("\n") ? "\n" : "") + note + "\n";
      finish(status, null, truncated);
    };

    const onMsg = (e: MessageEvent<FromFrame>) => {
      if (e.source !== f.contentWindow) return;
      const m = e.data;
      if (m.type === "loading") onLoading?.();
      else if (m.type === "started") {
        started = performance.now();
        clearTimeout(timer);
        timer = setTimeout(
          () => stop("timeout", `[stopped: exceeded ${LIMITS.timeoutMs / 1000}s time limit]`),
          LIMITS.timeoutMs,
        );
      } else if (m.type === "out") {
        const room = LIMITS.maxOutput - size;
        const text = m.text.slice(0, Math.max(0, room));
        size += m.text.length;
        if (m.stream === "stdout") stdout += text;
        else stderr += text;
        if (size > LIMITS.maxOutput) {
          stop("error", `[output truncated at ${LIMITS.maxOutput >> 10} KB; program stopped]`, true);
        }
      } else if (m.type === "done") {
        finish(m.exitCode === 0 ? "ok" : "error", m.exitCode);
      }
    };
    addEventListener("message", onMsg);
    f.contentWindow!.postMessage({ language, code }, "*");
  });
}
