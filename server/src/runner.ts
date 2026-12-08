import type { RunResult } from "@pairpad/protocol";

export type RunOutcome = Omit<RunResult, "runId" | "by">;

export interface Runner {
  run(language: string, code: string): Promise<RunOutcome>;
}

/** Used when sandboxing is unavailable (e.g. a free host without Docker). */
export const disabledRunner: Runner = {
  async run(language) {
    return {
      language, status: "unavailable", exitCode: null, stdout: "",
      stderr: "Code execution is disabled on this server.", durationMs: 0, truncated: false,
    };
  },
};
