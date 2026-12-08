import type { RunResult } from "@pairpad/protocol";

export type RunOutcome = Omit<RunResult, "runId" | "by">;

export interface Runner {
  /**
   * Where code runs. "docker": on this server, in a throwaway container. "browser": in the
   * browser of the person who pressed Run (see web/src/runner), and the server only relays
   * the output to everyone else in the document.
   */
  readonly kind: "docker" | "browser";
  run(language: string, code: string): Promise<RunOutcome>;
}

/** Used when Docker is unavailable (e.g. a free host): browsers run the code themselves. */
export const disabledRunner: Runner = {
  kind: "browser",
  async run(language) {
    return {
      language, status: "unavailable", exitCode: null, stdout: "",
      stderr: "Code execution is disabled on this server.", durationMs: 0, truncated: false,
    };
  },
};
