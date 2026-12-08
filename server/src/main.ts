import { LocalBus, LocalHub, RedisBus, type Bus } from "./bus.ts";
import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createPool, migrate } from "./db.ts";
import { DockerRunner } from "./sandbox.ts";
import { disabledRunner } from "./runner.ts";

const cfg = loadConfig();
const db = createPool(cfg.databaseUrl);
const applied = await migrate(db);

let bus: Bus;
let redis: RedisBus | null = null;
if (cfg.redisUrl) bus = redis = new RedisBus(cfg.redisUrl, cfg.instanceId);
else bus = new LocalBus(new LocalHub(), cfg.instanceId);

const runner = cfg.runner === "docker" && (await DockerRunner.available()) ? new DockerRunner() : disabledRunner;
const { app } = await buildApp({ cfg, db, bus, runner });
if (applied.length) app.log.info({ applied }, "migrations applied");
app.log.info({ instance: cfg.instanceId, redis: !!redis, runner: runner === disabledRunner ? "off" : "docker" }, "starting");

await app.listen({ port: cfg.port, host: cfg.host });

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    if (stopping) process.exit(1);
    stopping = true;
    app.log.info("shutting down");
    await app.close(); // closes sockets (clients reconnect elsewhere) and compacts open documents
    await bus.close();
    await db.end();
    process.exit(0);
  });
}
