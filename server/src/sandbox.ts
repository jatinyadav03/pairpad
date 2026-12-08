import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import type { RunOutcome, Runner } from "./runner.ts";

const exec = promisify(execFile);

// Runs untrusted code in a throwaway Docker container.
//
// The threat: anyone with a document link can run arbitrary code on our
// server. Each limit below closes one avenue of abuse:
//
//   --network none              no internet: can't attack other hosts, mine to a pool, exfiltrate
//   --read-only + tmpfs /tmp    can't modify the image; scratch space is RAM, 16 MB, gone afterwards
//   --memory/--memory-swap      memory bomb gets OOM-killed instead of taking the host down
//   --cpus                      an infinite loop gets half a core, not the machine
//   --pids-limit                fork bomb hits a wall at 64 processes
//   --user 65534 (nobody)       not root inside the container
//   --cap-drop ALL, no-new-privileges   no kernel capabilities, setuid binaries don't escalate
//   wall-clock timeout          `docker kill` after N seconds (killing the docker CLI alone would
//                               leave the container running)
//   output cap                  `while(1) print("x")` can't fill server memory
//   concurrency limit + queue   a burst of runs can't start 1,000 containers
//
// Containers share the host kernel, so this is not as strong as a VM
// (gVisor/Firecracker would be the next step; see README).

interface Lang {
  image: string;
  file: string;
  cmd: string;
}

export const LANGS: Record<string, Lang> = {
  javascript: { image: "node:22-bookworm-slim", file: "main.js", cmd: "node /tmp/main.js" },
  // Node 22 runs TypeScript by stripping the types: no compiler needed in the image.
  typescript: {
    image: "node:22-bookworm-slim",
    file: "main.ts",
    cmd: "node --experimental-strip-types --no-warnings /tmp/main.ts",
  },
  python: { image: "python:3.13-alpine", file: "main.py", cmd: "python3 -u /tmp/main.py" },
};

export interface SandboxOptions {
  timeoutMs: number;
  memoryMb: number;
  cpus: number;
  maxOutput: number;
  concurrency: number;
  maxQueue: number;
}

const DEFAULTS: SandboxOptions = {
  timeoutMs: 5_000,
  memoryMb: 128,
  cpus: 0.5,
  maxOutput: 64 << 10,
  concurrency: 2,
  maxQueue: 20,
};

export class DockerRunner implements Runner {
  readonly kind = "docker" as const;
  private opts: SandboxOptions;
  private running = 0;
  private queue: (() => void)[] = [];
  private images = new Map<string, boolean>();

  constructor(opts: Partial<SandboxOptions> = {}) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  static async available(): Promise<boolean> {
    try {
      await exec("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  async run(language: string, code: string): Promise<RunOutcome> {
    const lang = LANGS[language];
    const base = { language, exitCode: null, stdout: "", durationMs: 0, truncated: false };
    if (!lang) return { ...base, status: "unavailable", stderr: `No runner for ${language}.` };
    if (!(await this.hasImage(lang.image))) {
      return { ...base, status: "unavailable", stderr: `Runner image ${lang.image} is not installed on the server.` };
    }
    if (this.running >= this.opts.concurrency && this.queue.length >= this.opts.maxQueue) {
      return { ...base, status: "unavailable", stderr: "The server is busy running other code. Try again shortly." };
    }
    await this.acquire();
    try {
      return await this.exec(lang, language, code);
    } finally {
      this.release();
    }
  }

  private async hasImage(image: string): Promise<boolean> {
    if (this.images.get(image)) return true;
    try {
      await exec("docker", ["image", "inspect", "--format", "{{.Id}}", image], { timeout: 5000 });
      this.images.set(image, true);
      return true;
    } catch {
      return false; // not cached: re-checked next time, in case someone pulls it
    }
  }

  private acquire(): Promise<void> {
    if (this.running < this.opts.concurrency) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(() => resolve()));
  }

  private release() {
    const next = this.queue.shift();
    if (next) next(); // hand the slot straight to the next waiter
    else this.running--;
  }

  private exec(lang: Lang, language: string, code: string): Promise<RunOutcome> {
    const o = this.opts;
    const name = `pairpad-run-${randomBytes(6).toString("hex")}`;
    const args = [
      "run", "--rm", "-i", "--name", name, "--label", "pairpad-run=1",
      "--network", "none",
      "--read-only", "--tmpfs", "/tmp:rw,size=16m,nosuid,nodev",
      "--memory", `${o.memoryMb}m`, "--memory-swap", `${o.memoryMb}m`,
      "--cpus", String(o.cpus),
      "--pids-limit", "64",
      "--ulimit", "nofile=256:256",
      "--user", "65534:65534",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--env", "HOME=/tmp",
      lang.image,
      // The code arrives on stdin, so nothing is mounted from the host.
      "sh", "-c", `cat > /tmp/${lang.file} && exec ${lang.cmd} < /dev/null`,
    ];
    return new Promise((resolve) => {
      const started = Date.now();
      const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "", stderr = "", truncated = false, timedOut = false, done = false;
      const kill = () => execFile("docker", ["kill", name], () => {});
      const collect = (which: "out" | "err") => (chunk: Buffer) => {
        const cur = which === "out" ? stdout : stderr;
        const room = o.maxOutput - cur.length;
        if (room <= 0) return;
        let s = chunk.toString("utf8");
        if (s.length > room) {
          s = s.slice(0, room);
          if (!truncated) {
            truncated = true;
            kill(); // it's flooding output: stop it
          }
        }
        if (which === "out") stdout += s;
        else stderr += s;
      };
      child.stdout.on("data", collect("out"));
      child.stderr.on("data", collect("err"));
      // Container start-up (~0.3-1 s) is not counted against the program.
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, o.timeoutMs + 2_000);
      const finish = (exitCode: number | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const durationMs = Date.now() - started;
        let status: RunOutcome["status"] = exitCode === 0 ? "ok" : "error";
        if (timedOut) {
          status = "timeout";
          stderr += `\n[stopped: exceeded ${o.timeoutMs / 1000}s time limit]`;
        } else if (exitCode === 137 && !truncated) {
          stderr += `\n[killed: probably exceeded the ${o.memoryMb} MB memory limit]`;
        }
        if (truncated) stderr += `\n[output truncated at ${o.maxOutput >> 10} KB; program stopped]`;
        resolve({ language, status, exitCode, stdout, stderr: stderr.trimStart(), durationMs, truncated });
      };
      child.on("close", (c) => finish(c));
      child.on("error", (e) => {
        stderr += String(e);
        finish(null);
      });
      child.stdin.on("error", () => {}); // container died before reading all input
      child.stdin.end(code);
    });
  }
}
