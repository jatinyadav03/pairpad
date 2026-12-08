export { Doc, MAX_CLIENT, MAX_CLOCK } from "./doc.ts";
export type { Change, DeleteOp, Id, InsertOp, Op, RelPos } from "./doc.ts";
export { validateOps, assertOps, DEFAULT_LIMITS } from "./validate.ts";
export type { Limits } from "./validate.ts";
export { diffLines } from "./diff.ts";
export type { TextEdit } from "./diff.ts";
