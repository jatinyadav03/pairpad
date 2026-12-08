// The WebSocket protocol between browser and server. JSON messages, one per
// frame, discriminated by `t`.
import type { Op, RelPos } from "@pairpad/crdt";

export interface UserInfo {
  id: number;
  name: string;
  color: string;
}

export interface Cursor {
  anchor: RelPos;
  head: RelPos;
}

/** Another person in the document. `conn` identifies one browser tab. */
export interface Peer {
  conn: string;
  user: UserInfo;
  cursor: Cursor | null;
}

export type LinkAccess = "edit" | "view";

export interface DocMeta {
  id: string;
  title: string;
  language: string;
  /** What people other than the owner may do. */
  linkAccess: LinkAccess;
}

/** The one authorization rule, shared by server and client. */
export const canEdit = (meta: DocMeta, isOwner: boolean) => isOwner || meta.linkAccess === "edit";

export interface RunResult {
  runId: string;
  by: string;
  language: string;
  status: "ok" | "error" | "timeout" | "unavailable";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
}

// ---------------------------------------------------------------- client -> server

export type ClientMessage =
  /** First message on every connection. Reconnects present their old id to keep it. */
  | { t: "hello"; clientId?: number; sig?: string }
  /** Local edits. The server replies `ack` with the same ref once they are durable. */
  | { t: "update"; ref: number; ops: Op[] }
  | { t: "presence"; cursor: Cursor | null };

// ---------------------------------------------------------------- server -> client

export type ServerMessage =
  | {
      t: "init";
      clientId: number;
      /** HMAC proving this connection owns clientId; sent back on reconnect. */
      sig: string;
      conn: string;
      state: Op[];
      peers: Peer[];
      meta: DocMeta;
      isOwner: boolean;
    }
  | { t: "ack"; ref: number }
  | { t: "update"; ops: Op[] }
  | { t: "presence"; peer: Peer }
  | { t: "leave"; conn: string }
  | { t: "meta"; meta: DocMeta }
  | { t: "run-start"; runId: string; by: string }
  | { t: "run-result"; result: RunResult }
  | { t: "error"; message: string };

/** Close codes (4000-4999 are free for applications). */
export const Close = {
  BadMessage: 4400,
  Unauthorized: 4401,
  NotFound: 4404,
  RateLimited: 4429,
  /** Edit sent without edit permission (e.g. the owner just made the link view-only). */
  Forbidden: 4403,
  SlowConsumer: 4408,
  ServerShutdown: 4503,
} as const;

/** Fatal close codes: reconnecting would fail the same way. */
export const FATAL_CLOSE_CODES: readonly number[] = [Close.Unauthorized, Close.NotFound];

const PALETTE = ["#e5484d", "#f76b15", "#ffc53d", "#46a758", "#12a594", "#0090ff", "#6e56cf", "#d6409f"];
export const colorFor = (userId: number) => PALETTE[Math.abs(userId) % PALETTE.length]!;

export const LANGUAGES = ["javascript", "typescript", "python"] as const;
export type Language = (typeof LANGUAGES)[number];
