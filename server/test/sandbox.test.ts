import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DockerRunner } from "../src/sandbox.ts";

// Runs real hostile programs in real containers. Skipped without Docker.
const docker = await DockerRunner.available();
const runner = new DockerRunner({ timeoutMs: 2000, memoryMb: 64 });
const leftovers = () =>
  execFileSync("docker", ["ps", "-aq", "--filter", "label=pairpad-run=1"]).toString().trim();

describe.skipIf(!docker)("Docker sandbox", { timeout: 30_000 }, () => {
  it("runs JavaScript and TypeScript", async () => {
    const js = await runner.run("javascript", 'console.log("hi", 6 * 7); console.error("warn")');
    expect(js).toMatchObject({ status: "ok", exitCode: 0, stdout: "hi 42\n", stderr: "warn\n" });
    const ts = await runner.run("typescript", "const n: number = 2 ** 10;\nconsole.log(`n=${n}`);");
    expect(ts).toMatchObject({ status: "ok", stdout: "n=1024\n" });
    const err = await runner.run("javascript", "throw new Error('boom')");
    expect(err.status).toBe("error");
    expect(err.stderr).toContain("boom");
  });

  it("kills infinite loops at the time limit and leaves no container behind", async () => {
    const r = await runner.run("javascript", "while (true) {}");
    expect(r.status).toBe("timeout");
    expect(r.durationMs).toBeLessThan(8000);
    await new Promise((res) => setTimeout(res, 500));
    expect(leftovers()).toBe("");
  });

  it("has no network", async () => {
    const r = await runner.run(
      "javascript",
      `fetch("http://1.1.1.1").then(() => console.log("REACHED"), (e) => console.log("blocked", e.cause?.code ?? e.message))`,
    );
    expect(r.stdout).not.toContain("REACHED");
    expect(r.stdout).toContain("blocked");
  });

  it("caps memory", async () => {
    const r = await runner.run("javascript", "const a = []; while (true) a.push(new Array(1e6).fill(1));");
    expect(r.status).toBe("error");
    expect(r.stdout).toBe("");
  });

  it("caps processes (fork bomb)", async () => {
    const r = await runner.run(
      "javascript",
      `const { spawn } = require("child_process");
       let ok = 0, failed = 0;
       for (let i = 0; i < 200; i++) {
         try { const p = spawn("sleep", ["5"]); p.on("error", () => failed++); ok++; } catch { failed++; }
       }
       setTimeout(() => { console.log("failed>0", failed > 0); process.exit(0); }, 500);`,
    );
    expect(r.stdout).toContain("failed>0 true");
  });

  it("is read-only outside /tmp and not root", async () => {
    const r = await runner.run(
      "javascript",
      `const fs = require("fs");
       try { fs.writeFileSync("/etc/evil", "x"); console.log("WROTE /etc"); } catch (e) { console.log("etc:", e.code); }
       fs.writeFileSync("/tmp/ok", "x"); console.log("tmp ok");
       console.log("uid", process.getuid());`,
    );
    expect(r.stdout).toContain("etc: EROFS");
    expect(r.stdout).toContain("tmp ok");
    expect(r.stdout).toContain("uid 65534");
  });

  it("truncates output floods and stops the program", async () => {
    const r = await runner.run("javascript", 'while (true) process.stdout.write("x".repeat(1000))');
    expect(r.truncated).toBe(true);
    expect(r.stdout.length).toBe(64 << 10);
    expect(r.durationMs).toBeLessThan(8000);
  });

  it("queues runs beyond the concurrency limit", async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => runner.run("javascript", `console.log(${i})`)),
    );
    expect(results.map((r) => r.stdout.trim())).toEqual(["0", "1", "2", "3", "4"]);
  });

  it.skipIf(!execFileSync("docker", ["images", "-q", "python:3.13-alpine"]).toString().trim())(
    "runs Python with the same restrictions",
    async () => {
      const r = await runner.run(
        "python",
        `import os, socket
print(sum(i * i for i in range(10)))
print("uid", os.getuid())
try:
    open("/etc/evil", "w")
    print("WROTE /etc")
except OSError as e:
    print("etc:", e.errno)
open("/tmp/ok", "w").write("x")
print("tmp ok")
try:
    socket.create_connection(("1.1.1.1", 80), timeout=2)
    print("REACHED")
except OSError:
    print("network blocked")`,
      );
      expect(r.status).toBe("ok");
      expect(r.stdout).toBe("285\nuid 65534\netc: 30\ntmp ok\nnetwork blocked\n"); // errno 30 = EROFS
      const loop = await runner.run("python", "while True: pass");
      expect(loop.status).toBe("timeout");
      const err = await runner.run("python", "raise ValueError('boom')");
      expect(err.status).toBe("error");
      expect(err.stderr).toContain("ValueError: boom");
    },
  );

  it("reports a missing runner image instead of downloading it", async () => {
    const r = await new DockerRunner().run("python", "print(1)");
    const hasPython = execFileSync("docker", ["images", "-q", "python:3.13-alpine"]).toString().trim() !== "";
    if (hasPython) expect(r.status).toBe("ok");
    else expect(r).toMatchObject({ status: "unavailable" });
  });
});
