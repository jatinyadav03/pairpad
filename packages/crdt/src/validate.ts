import { MAX_CLIENT, MAX_CLOCK, type Op } from "./doc.ts";

// Ops arrive from the network, so the server checks them before they can
// touch a document. A malformed op that was integrated and stored would
// break every replica that later loads the document.

const isInt = (x: unknown, max: number): x is number =>
  typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= max;

const isId = (x: unknown): x is [number, number] =>
  Array.isArray(x) && x.length === 2 && isInt(x[0], MAX_CLIENT) && isInt(x[1], MAX_CLOCK);

export interface Limits {
  maxOps: number;
  maxInsertLength: number;
  maxDeleteRanges: number;
}

export const DEFAULT_LIMITS: Limits = { maxOps: 500, maxInsertLength: 100_000, maxDeleteRanges: 10_000 };

/**
 * Returns an error message, or null if `ops` is a well-formed list of ops.
 * If `client` is given, every insert must be authored by that client (a
 * connection may only create characters with its own client id).
 */
export function validateOps(ops: unknown, client?: number, limits: Limits = DEFAULT_LIMITS): string | null {
  if (!Array.isArray(ops)) return "ops must be an array";
  if (ops.length > limits.maxOps) return `too many ops (max ${limits.maxOps})`;
  for (const op of ops as unknown[]) {
    if (typeof op !== "object" || op === null) return "op must be an object";
    const o = op as Record<string, unknown>;
    if (o.t === "i") {
      if (!isId(o.id)) return "insert: bad id";
      if (o.o !== null && !isId(o.o)) return "insert: bad origin";
      if (typeof o.s !== "string" || o.s.length === 0) return "insert: empty text";
      if (o.s.length > limits.maxInsertLength) return "insert: text too long";
      const [c, clock] = o.id;
      if (clock + o.s.length - 1 > MAX_CLOCK) return "insert: clock overflow";
      if (client !== undefined && c !== client) return "insert: id belongs to another client";
      // The Lamport rule the algorithm relies on: an insert's clock is
      // larger than its origin's (the author had seen the origin).
      if (o.o !== null && (o.o as number[])[1]! >= clock) return "insert: clock must exceed origin clock";
    } else if (o.t === "d") {
      if (!Array.isArray(o.r) || o.r.length === 0) return "delete: no ranges";
      if (o.r.length > limits.maxDeleteRanges) return "delete: too many ranges";
      for (const r of o.r as unknown[]) {
        if (!Array.isArray(r) || r.length !== 3) return "delete: bad range";
        if (!isInt(r[0], MAX_CLIENT) || !isInt(r[1], MAX_CLOCK) || !isInt(r[2], limits.maxInsertLength) || r[2] === 0)
          return "delete: bad range";
        if (r[1] + r[2] - 1 > MAX_CLOCK) return "delete: clock overflow";
      }
    } else return "unknown op type";
  }
  return null;
}

// Narrow the type after validation.
export function assertOps(ops: unknown, client?: number): Op[] {
  const err = validateOps(ops, client);
  if (err) throw new Error(err);
  return ops as Op[];
}
