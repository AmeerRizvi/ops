#!/usr/bin/env bun
// Writes app variables into Ops from the command line, so nobody has to paste them into the panel.
// It never prints a value, and its sign-in can't read one back.
//
//   ops login                              approve this Mac once, in the browser
//   ops apps                               list the apps
//   ops env <app> [--env prod]             list variable names
//   ops set <app> [--env prod] < app.env   add or replace every KEY=value line on standard input
//   ops unset <app> <KEY> [--env prod]     delete one
//   ops logout
//
// ops set reads .env syntax. Add --raw when every value is meant literally, as in a server's app.env.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { parseDotenv } from "../panel/src/envfile";

const base = (process.env.OPS_URL ?? "https://ops.joyboy.work").replace(/\/$/, "");
const tokenFile = process.env.OPS_TOKEN_FILE ?? join(homedir(), ".config/ops/token");

class Stop extends Error {}

async function call(method: string, path: string, body?: unknown, signedIn = true): Promise<any> {
  const token = signedIn && existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : "";
  if (signedIn && !token) throw new Stop("Not signed in. Run: ops login");
  const res = await fetch(`${base}/api/v1${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  const data = (await res.json().catch(() => null)) as any;
  if (!res.ok) throw new Stop(res.status === 401 ? "Signed out. Run: ops login" : (data?.error ?? `Ops answered ${res.status}`));
  return data;
}

async function login() {
  const random = () => randomBytes(32).toString("base64url");
  const verifier = random(), state = random();
  let received!: (code: string) => void;
  const code = new Promise<string>((resolve) => (received = resolve));
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const q = new URL(req.url).searchParams;
      if (q.get("state") !== state || !q.get("code")) return new Response("Not found", { status: 404 });
      received(q.get("code")!);
      return new Response("Connected. You can close this tab.");
    },
  });
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const name = `${hostname().replace(/\.local$/, "")} terminal`;
  console.log(`Approve in the browser:\n${base}/devices/connect?${new URLSearchParams({ name, challenge, state, port: String(server.port) })}`);
  const timer = setTimeout(() => { console.error("Nobody approved it within 5 minutes."); process.exit(1); }, 300_000);
  const { token, login } = await call("POST", "/devices/token", { code: await code, verifier }, false);
  clearTimeout(timer);
  await server.stop();
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  console.log(`Signed in as ${login}.`);
}

function rawEnv(text: string) {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    // The line itself is never shown: it may hold a secret.
    if (at < 1) throw new Stop("Every line must be KEY=value.");
    out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

const { values: opt, positionals: [command, app = "", key = ""] } = parseArgs({
  allowPositionals: true, options: { env: { type: "string", default: "prod" }, raw: { type: "boolean", default: false } },
});
const path = `/apps/${encodeURIComponent(app)}/envs/${encodeURIComponent(opt.env!)}`;
const show = (r: any) => {
  for (const v of r.variables) console.log(`${v.key}\tv${v.version}\t${v.updatedAt}`);
};

try {
  if (command === "login") await login();
  else if (command === "logout") { await call("DELETE", "/me"); rmSync(tokenFile); console.log("Signed out."); }
  else if (command === "apps") for (const a of (await call("GET", "/apps")).apps) console.log(`${a.name}\t${a.kind}\t${a.server ?? "-"}\t${a.repo}`);
  else if (command === "env" && app) show(await call("GET", path));
  else if (command === "set" && app) {
    if (process.stdin.isTTY) throw new Stop("Give the values on standard input, for example: ops set my-app < app.env");
    const text = await Bun.stdin.text();
    show(await call("PUT", path, { values: opt.raw ? rawEnv(text) : parseDotenv(text) }));
  } else if (command === "unset" && app && key) show(await call("DELETE", `${path}/${encodeURIComponent(key)}`));
  else throw new Stop("Usage: ops login | logout | apps | env <app> | set <app> < file | unset <app> <KEY>   [--env prod] [--raw]");
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
