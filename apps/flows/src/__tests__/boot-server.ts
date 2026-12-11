import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { Client } from "pg";

function testDatabaseUrl(): string {
  const url = process.env["BEACON_TEST_DATABASE_URL"];
  if (!url) {
    throw new Error(
      "BEACON_TEST_DATABASE_URL is not set: this suite boots the server on Postgres (`pnpm test:db`)",
    );
  }
  return url;
}

/**
 * The database `name` on the test Postgres, created on first use. Returns its URL. A suite that boots
 * a server needs one of its own: the server suite truncates the tables of the database it is pointed
 * at, and runs in parallel under turbo.
 */
async function databaseUrl(name: string): Promise<string> {
  const admin = new URL(testDatabaseUrl());
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const exists = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (exists.rowCount === 0) await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
  const url = new URL(admin.toString());
  url.pathname = `/${name}`;
  return url.toString();
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** The built server, resolved through the workspace link (it has no exports map). */
function serverMain(): string {
  const require = createRequire(__filename);
  return join(dirname(require.resolve("@beaconsgg/server-app/package.json")), "dist", "main.js");
}

async function waitForReady(origin: string, output: () => string, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/health/ready`);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the server did not become ready within ${ms} ms (${last})\n${output()}`);
}

/** A server process a suite runs against. */
export interface BootedServer {
  origin: string;
  /** Everything it logged so far. */
  output(): string;
  stop(): Promise<void>;
}

/** Boot the built server on the database `database` and a free port, and wait until it is ready. */
export async function bootServer(
  database: string,
  env: Record<string, string> = {},
): Promise<BootedServer> {
  const url = await databaseUrl(database);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let output = "";
  const child = spawn(process.execPath, [serverMain()], {
    env: {
      ...process.env,
      BEACON_DATABASE_URL: url,
      PORT: String(port),
      BEACON_HOST: `127.0.0.1:${port}`,
      BEACON_PUBLIC_URL: origin,
      BEACON_CORS_ORIGINS: "*",
      // Every call below is one client address; the default write budget is for one player.
      BEACON_WRITE_RATE_LIMIT_MAX: "100000",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.kill("SIGTERM");
    });
  };
  try {
    await waitForReady(origin, () => output, 60_000);
  } catch (err) {
    await stop();
    throw err;
  }
  return { origin, output: () => output, stop };
}
