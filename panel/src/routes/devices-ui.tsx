/** @jsxImportSource hono/jsx */
import { Hono } from "hono";
import { requireUser, type Env } from "../auth";
import type { Config } from "../config";
import { IDLE_DAYS, type DeviceStore } from "../device-store";
import { Card, DownloadMacButton, Empty, Layout, PageHead, when } from "./layout";

/** The Mac app's own URL scheme. Sign-in codes go only there, or to the command line on this same Mac. */
export const APP_SCHEME = "ops";
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const connectParams = (get: (k: string) => unknown) => {
  const name = String(get("name") ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 80) || "Mac";
  const challenge = String(get("challenge") ?? ""), state = String(get("state") ?? "");
  // The command line listens on this Mac for its code. Only the port is taken, never an address.
  const port = String(get("port") ?? "");
  if (port && !(/^[0-9]{4,5}$/.test(port) && +port >= 1024 && +port <= 65535)) return null;
  return TOKEN_RE.test(challenge) && TOKEN_RE.test(state) ? { name, challenge, state, port } : null;
};

export function devicesUi(cfg: Config, devices: DeviceStore) {
  const r = new Hono<Env>();
  r.use("/devices", requireUser(cfg));
  r.use("/devices/*", requireUser(cfg));

  r.get("/devices/connect", (c) => {
    const p = connectParams((k) => c.req.query(k));
    if (!p) return c.text("This sign-in link is incomplete. Start again from the Mac app.", 400);
    return c.html(
      <Layout title="Connect Mac" user={c.get("user")} nav="devices">
        <PageHead title={p.port ? "Connect the ops command?" : "Connect this Mac?"} sub={p.port ? "Only approve this if you, or an agent working for you, just ran “ops login” on this Mac." : "Only approve this if you just clicked Sign in inside the Mac app."} />
        <form method="post" action="/devices/connect">
          <input type="hidden" name="name" value={p.name} />
          <input type="hidden" name="challenge" value={p.challenge} />
          <input type="hidden" name="state" value={p.state} />
          {p.port && <input type="hidden" name="port" value={p.port} />}
          <Card title={p.name} sub={`Signs in as ${c.get("user")}`} foot={<><a class="btn" href="/">Cancel</a><button class="primary">Connect</button></>}>
            <p>{p.port
              ? "It will be able to add, replace and delete app variables, and see their names. It can't read values, change who can read them, or reach your servers."
              : "It will be able to view and edit your servers, and use their saved admin logins."}</p>
          </Card>
        </form>
      </Layout>,
    );
  });

  r.post("/devices/connect", async (c) => {
    const f = await c.req.parseBody();
    const p = connectParams((k) => f[k]);
    if (!p) return c.text("This sign-in link is incomplete. Start again from the Mac app.", 400);
    const code = await devices.createCode(c.get("user"), p.name, p.challenge, p.port ? "cli" : "mac");
    return c.redirect(`${p.port ? `http://127.0.0.1:${p.port}/` : `${APP_SCHEME}://connected`}?code=${code}&state=${p.state}`);
  });

  r.get("/devices", async (c) => {
    const list = await devices.list(c.get("user"));
    return c.html(
      <Layout title="Macs" user={c.get("user")} nav="devices">
        <PageHead title="Macs" sub={`Macs signed in to Ops. One unused for ${IDLE_DAYS} days has to sign in again.`}><DownloadMacButton /></PageHead>
        <Card flush>
          {list.length === 0 ? <Empty title="No Macs connected">Open the Mac app and choose Sign in.</Empty> : (
            <div class="table-scroll"><table>
              <thead><tr><th>Name</th><th>Connected</th><th>Last used</th><th></th></tr></thead>
              <tbody>
                {list.map((d) => (
                  <tr>
                    <td><b>{d.name}</b>{d.scope === "cli" && <span class="muted"> · ops command</span>}</td><td class="nowrap">{when(d.createdAt)}</td><td class="nowrap">{when(d.lastUsedAt)}</td>
                    <td class="right"><form class="inline" method="post" action={`/devices/${d.id}/revoke`}><button class="sm">Disconnect</button></form></td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
        </Card>
      </Layout>,
    );
  });

  r.post("/devices/:id{[0-9a-f-]{36}}/revoke", async (c) => {
    await devices.revoke(c.req.param("id"), c.get("user"));
    return c.redirect("/devices");
  });

  return r;
}
