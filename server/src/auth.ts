import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { jwtVerify, SignJWT } from "jose";
import { colorFor, type UserInfo } from "@pairpad/protocol";
import type { Config } from "./config.ts";
import type { Pool } from "./db.ts";

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
// N=2^14, r=8: ~16 MB and ~50 ms per hash. Slow on purpose: makes offline
// guessing of a leaked hash expensive.
const SCRYPT = { N: 1 << 14, r: 8, p: 1, maxmem: 64 << 20 };

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(pw, salt, 32, SCRYPT);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const actual = await scryptAsync(pw, Buffer.from(salt, "base64"), expected.length, SCRYPT);
  return timingSafeEqual(actual, expected); // constant time: no timing leak
}

export const COOKIE = "pp_session";
const SESSION_DAYS = 7;

export async function issueSession(cfg: Config, user: { id: number; username: string }): Promise<string> {
  return new SignJWT({ name: user.username })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(user.id))
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DAYS}d`)
    .sign(cfg.jwtSecret);
}

export async function readSession(cfg: Config, token: string | undefined): Promise<UserInfo | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, cfg.jwtSecret, { algorithms: ["HS256"] });
    const id = Number(payload.sub);
    if (!Number.isSafeInteger(id) || typeof payload.name !== "string") return null;
    return { id, name: payload.name, color: colorFor(id) };
  } catch {
    return null;
  }
}

/**
 * Signature proving a WebSocket connection was given `clientId` for this
 * document and user, so a reconnecting tab can keep its CRDT client id (and
 * resend unacknowledged edits) without being able to claim someone else's.
 */
export function clientSig(cfg: Config, docId: string, userId: number, clientId: number): string {
  return createHmac("sha256", cfg.jwtSecret).update(`${docId}:${userId}:${clientId}`).digest("base64url");
}

export function checkClientSig(cfg: Config, docId: string, userId: number, clientId: number, sig: string): boolean {
  const want = Buffer.from(clientSig(cfg, docId, userId, clientId));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

declare module "fastify" {
  interface FastifyRequest {
    user: UserInfo | null;
  }
}

/** Rejects the request with 401 unless it carries a valid session. */
export async function requireUser(req: FastifyRequest, reply: FastifyReply) {
  if (!req.user) return reply.code(401).send({ error: "not logged in" });
}

const USERNAME = /^[a-z0-9_]{3,32}$/;

export function authRoutes(app: FastifyInstance, cfg: Config, db: Pool) {
  const setCookie = (reply: FastifyReply, token: string) =>
    reply.setCookie(COOKIE, token, {
      path: "/",
      httpOnly: true, // not readable by page scripts, so XSS can't steal it
      sameSite: "lax", // not sent on cross-site POSTs: CSRF protection
      secure: cfg.secureCookies,
      maxAge: SESSION_DAYS * 86400,
    });

  const credentials = {
    body: {
      type: "object",
      required: ["username", "password"],
      additionalProperties: false,
      properties: {
        username: { type: "string", minLength: 3, maxLength: 32 },
        password: { type: "string", minLength: 8, maxLength: 128 },
      },
    },
  };
  // Brute-force protection: few attempts per IP per minute.
  const limited = { config: { rateLimit: { max: cfg.authRateLimit, timeWindow: "1 minute" } } };

  app.post<{ Body: { username: string; password: string } }>(
    "/api/auth/register",
    { schema: credentials, ...limited },
    async (req, reply) => {
      const username = req.body.username.toLowerCase();
      if (!USERNAME.test(username)) return reply.code(400).send({ error: "username: 3-32 of a-z, 0-9, _" });
      const hash = await hashPassword(req.body.password);
      const res = await db.query(
        "INSERT INTO users (username, password_hash) VALUES ($1, $2) ON CONFLICT (username) DO NOTHING RETURNING id",
        [username, hash],
      );
      if (res.rowCount === 0) return reply.code(409).send({ error: "username taken" });
      const id = Number(res.rows[0].id);
      setCookie(reply, await issueSession(cfg, { id, username }));
      return reply.code(201).send({ id, name: username, color: colorFor(id) });
    },
  );

  app.post<{ Body: { username: string; password: string } }>(
    "/api/auth/login",
    { schema: credentials, ...limited },
    async (req, reply) => {
      const username = req.body.username.toLowerCase();
      const res = await db.query("SELECT id, password_hash FROM users WHERE username = $1", [username]);
      const row = res.rows[0];
      // Hash even when the user doesn't exist, so response time doesn't
      // reveal which usernames are registered.
      const ok = await verifyPassword(req.body.password, row?.password_hash ?? DUMMY_HASH);
      if (!row || !ok) return reply.code(401).send({ error: "wrong username or password" });
      const id = Number(row.id);
      setCookie(reply, await issueSession(cfg, { id, username }));
      return { id, name: username, color: colorFor(id) };
    },
  );

  app.post("/api/auth/logout", async (_req, reply) => {
    reply.clearCookie(COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/auth/me", { preHandler: requireUser }, async (req) => req.user);
}

const DUMMY_HASH = "scrypt$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
