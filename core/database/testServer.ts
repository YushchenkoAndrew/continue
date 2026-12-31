/** A PostgreSQL of its own for tests, in a temporary folder, gone afterwards. Never one that is there. */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

const bin = (() => {
  const dirs = [
    process.env.PG_BIN ?? "",
    ...(process.env.PATH ?? "").split(path.delimiter),
    ...(fs.existsSync("/usr/lib/postgresql")
      ? fs
          .readdirSync("/usr/lib/postgresql")
          .map((v) => `/usr/lib/postgresql/${v}/bin`)
      : []),
  ];
  return dirs.find((d) => d && fs.existsSync(path.join(d, "initdb")));
})();

export const hasPostgres = !!bin;

export interface TestServer {
  port: number;
  password: string;
  stop(): void;
  restart(): void;
  /** Another database of the same server. */
  create(database: string): void;
}

export async function startPostgres(): Promise<TestServer> {
  // it refuses to run as root
  const asOther =
    process.getuid?.() === 0
      ? {
          uid: Number(execFileSync("id", ["-u", "postgres"]).toString()),
          gid: Number(execFileSync("id", ["-g", "postgres"]).toString()),
        }
      : {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-test-"));
  if ("uid" in asOther) fs.chownSync(dir, asOther.uid!, asOther.gid!);
  const password = `test-${Math.random().toString(36).slice(2)}`;
  const run = (name: string, ...args: string[]) =>
    execFileSync(path.join(bin!, name), args, {
      ...asOther,
      cwd: dir,
      stdio: "ignore",
    });
  const pw = path.join(dir, "pw");
  fs.writeFileSync(pw, password, { mode: 0o644 });
  const data = path.join(dir, "data");
  run(
    "initdb",
    "-D",
    data,
    "-U",
    "owner",
    "--pwfile",
    pw,
    "-A",
    "scram-sha-256",
    "--no-sync",
    "-E",
    "UTF8",
    "--locale",
    "C",
  );
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
  const start = () =>
    run(
      "pg_ctl",
      "-D",
      data,
      "-w",
      "-l",
      path.join(dir, "log"),
      "-o",
      `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${dir} -c fsync=off`,
      "start",
    );
  const stop = () => run("pg_ctl", "-D", data, "-m", "immediate", "-w", "stop");
  start();
  return {
    port,
    password,
    create: (database) =>
      void execFileSync(
        path.join(bin!, "createdb"),
        ["-h", "127.0.0.1", "-p", String(port), "-U", "owner", database],
        { env: { ...process.env, PGPASSWORD: password }, stdio: "ignore" },
      ),
    restart: () => {
      stop();
      start();
    },
    stop: () => {
      stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
