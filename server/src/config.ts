import { randomBytes } from "node:crypto";

export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
  /** Empty = single instance, in-process pub/sub. */
  redisUrl: string;
  jwtSecret: Uint8Array;
  /** Origins allowed to open WebSockets and call the API with cookies. */
  allowedOrigins: string[];
  secureCookies: boolean;
  instanceId: string;
  /** Fold the update log into a snapshot after this many updates. */
  compactEvery: number;
  runner: "docker" | "off";
  webDist: string | null;
  /** Login/register attempts per IP per minute. */
  authRateLimit: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const secret = env.JWT_SECRET ?? "";
  const prod = env.NODE_ENV === "production";
  if (prod && secret.length < 32) throw new Error("JWT_SECRET must be at least 32 characters in production");
  const origin = env.PUBLIC_ORIGIN ?? "http://localhost:5173";
  return {
    port: Number(env.PORT ?? 3001),
    host: env.HOST ?? "0.0.0.0",
    databaseUrl: env.DATABASE_URL ?? "postgres://pairpad:pairpad@127.0.0.1:55432/pairpad",
    redisUrl: env.REDIS_URL ?? "",
    jwtSecret: new TextEncoder().encode(secret || "dev-only-secret-do-not-use-in-production"),
    allowedOrigins: origin.split(",").map((s) => s.trim()).filter(Boolean),
    secureCookies: origin.startsWith("https://"),
    instanceId: env.INSTANCE_ID ?? randomBytes(4).toString("hex"),
    compactEvery: Number(env.COMPACT_EVERY ?? 500),
    runner: env.RUNNER === "off" ? "off" : "docker",
    webDist: env.WEB_DIST ?? null,
    authRateLimit: Number(env.AUTH_RATE_LIMIT ?? 10),
  };
}
