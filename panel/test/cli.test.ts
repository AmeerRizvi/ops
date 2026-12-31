import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { challengeFor } from "../src/device-store";
import { setup } from "./helpers";

let t: Awaited<ReturnType<typeof setup>>;
let cookie = "", server: ReturnType<typeof Bun.serve>;
const dir = mkdtempSync(join(tmpdir(), "ops-cli-"));
const tokenFile = join(dir, "token");
const verifier = "v".repeat(43), state = "s".repeat(43);
const BASE = "http://localhost:8080";

const cli = (args: string[], stdin = "") => {
  const p = Bun.spawn(["bun", join(import.meta.dir, "../../scripts/ops.ts"), ...args], {
    env: { ...process.env, OPS_URL: `http://127.0.0.1:${server.port}`, OPS_TOKEN_FILE: tokenFile },
    stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe",
  });
  return p;
};
const run = async (args: string[], stdin = "") => {
  const p = cli(args, stdin);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
};
const approve = (fields: Record<string, string>) =>
  t.app.request(`${BASE}/devices/connect`, {
    method: "POST", redirect: "manual", body: new URLSearchParams(fields),
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
  });
const token = async (port: string) => {
  const url = new URL((await approve({ name: "x", challenge: challengeFor(verifier), state, ...(port ? { port } : {}) })).headers.get("location")!);
  const r = await t.app.request(`${BASE}/api/v1/devices/token`, { method: "POST", body: JSON.stringify({ code: url.searchParams.get("code"), verifier }) });
  return ((await r.json()) as any).token as string;
};
const api = async (method: string, path: string, auth: string, body?: unknown) => {
  const r = await t.app.request(`${BASE}/api/v1${path}`, { method, headers: { authorization: `Bearer ${auth}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, text: await r.text() };
};

beforeAll(async () => {
  t = await setup();
  cookie = ((await t.app.request(`${BASE}/auth/dev`)).headers.get("set-cookie") ?? "").split(";")[0]!;
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: t.app.fetch });
  const app = await t.store.createApp("shop-api", "acme/shop", "ameer");
  await t.store.upsertEnv(app, "prod", ["repo:acme/shop:environment:production"], "ameer");
  await t.store.upsertEnv(app, "deploy", ["repo:acme/shop:environment:production"], "ameer");
});
afterAll(async () => { server.stop(true); rmSync(dir, { recursive: true }); await t.teardown(); });

test("sign in once, then set, list and delete variables without ever printing a value", async () => {
  expect((await run(["apps"])).err).toContain("ops login");
  const p = cli(["login"]);
  const reader = p.stdout.getReader();
  let shown = "";
  while (!shown.includes("port=")) shown += new TextDecoder().decode((await reader.read()).value);
  const q = Object.fromEntries(new URL(shown.match(/http\S+/)![0]).searchParams);
  const back = new URL((await approve(q)).headers.get("location")!);
  expect(back.origin).toBe(`http://127.0.0.1:${q.port}`);
  expect((await fetch(`${back.origin}/?code=x&state=wrong`)).status).toBe(404);
  expect((await fetch(back)).status).toBe(200);
  expect(await p.exited).toBe(0);
  expect(statSync(tokenFile).mode & 0o777).toBe(0o600);

  expect((await run(["apps"])).out).toContain("shop-api");
  const set = await run(["set", "shop-api", "--raw"], '# note\nDATABASE_URL=postgres://u:p#1$x@h/db?a=b\nMAIL_FROM=Shop <a@b.test>\n');
  expect(set.code).toBe(0);
  expect(set.out).toContain("DATABASE_URL\tv1");
  expect(set.out + set.err).not.toContain("postgres://");
  const app = (await t.store.getApp("shop-api"))!;
  expect(await t.store.readEnv(app, "prod", "test", "secret.reveal")).toEqual({ DATABASE_URL: "postgres://u:p#1$x@h/db?a=b", MAIL_FROM: "Shop <a@b.test>" });
  expect((await run(["unset", "shop-api", "MAIL_FROM"])).out).not.toContain("MAIL_FROM");
  expect((await run(["env", "shop-api"])).out).toContain("DATABASE_URL");
  const bad = await run(["set", "shop-api", "--raw"], "hunter2");
  expect(bad.code).toBe(1);
  expect(bad.err).not.toContain("hunter2");
  expect((await run(["set", "shop-api", "--env", "deploy"], "PROFILE=x")).err).toContain("in the panel");
  expect((await run(["set", "nope"], "A=1")).code).toBe(1);
});

test("the command can't reach servers, the Mac app can't write variables, and values never come back", async () => {
  const command = await token("50000"), mac = await token("");
  for (const path of ["/servers", "/servers/00000000-0000-0000-0000-000000000000/connect"]) {
    expect((await api(path.endsWith("connect") ? "POST" : "GET", path, command)).status).toBe(403);
  }
  expect((await api("PUT", "/apps/shop-api/envs/prod", mac, { values: { A: "1" } })).status).toBe(403);
  expect((await api("GET", "/servers", mac)).status).toBe(200);
  const put = await api("PUT", "/apps/shop-api/envs/prod", command, { values: { SECRET: "do-not-return" } });
  expect(put.status).toBe(200);
  expect(put.text + (await api("GET", "/apps/shop-api/envs/prod", command)).text).not.toContain("do-not-return");
  expect((await api("PUT", "/apps/shop-api/envs/prod", command, { values: { A: 1 } })).status).toBe(400);
});

test("only a port on this Mac is accepted as the way back", async () => {
  for (const port of ["80", "99999", "50000@evil.test", "evil.test"]) {
    expect((await approve({ name: "x", challenge: challengeFor(verifier), state, port })).status).toBe(400);
  }
});
