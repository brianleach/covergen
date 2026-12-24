/**
 * A small notes app behind a cookie login wall, for the explore demo. No
 * dependencies, invented data, loopback only. The session is one synthetic
 * cookie value, so a storage state that carries it is all a crawl needs. The
 * server does not know `/activity`: only the Account menu's script opens it.
 * `/reminders` has two tabs that leave the address alone; the second one's
 * button is built when the tab is clicked.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const SESSION_COOKIE = "notes_session";
export const SESSION_VALUE = "demo-session-not-a-secret";

interface Note {
  id: number;
  title: string;
  body: string;
  archived: boolean;
}

const esc = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** The control whose script also reports the click, with a POST and a beacon. */
export type Writer = "Account" | "Activity";

/**
 * The Account menu, built when its button is clicked, and the activity page its
 * one item opens. Built then rather than hidden in the page, since the HTML
 * parser lists hidden items and would add a target to every page.
 */
const REPORT = `fetch("/seen", { method: "POST", body: "{}" }).catch(() => {}); navigator.sendBeacon("/seen", "seen");`;
const accountScript = (writer: Writer | undefined): string => `
  const account = document.querySelector("header button");
  const activity = () => {
    history.pushState({}, "", "/activity?range=week");
    ${writer === "Activity" ? REPORT : ""}
    document.title = "Activity";
    document.querySelector("[role=menu]").remove();
    document.querySelector("main").innerHTML = '<h1>Activity</h1><button type="button" aria-pressed="false">Edits only</button>' +
      '<ul><li data-kind="edit">Edited Groceries</li><li data-kind="view">Opened Reading list</li></ul>';
    const filter = document.querySelector("main button");
    filter.addEventListener("click", () => {
      const on = filter.getAttribute("aria-pressed") !== "true";
      filter.setAttribute("aria-pressed", String(on));
      document.querySelector("[data-kind=view]").hidden = on;
    });
  };
  account.addEventListener("click", () => {
    ${writer === "Account" ? REPORT : ""}
    if (document.querySelector("[role=menu]")) return;
    account.insertAdjacentHTML("afterend", '<div role="menu"><button type="button" role="menuitem">Activity</button></div>');
    document.querySelector("[role=menuitem]").addEventListener("click", activity);
  });
`;

const REMINDERS = `<h1>Reminders</h1><div role="tablist" aria-label="Reminders"><button type="button" role="tab" aria-selected="true">Upcoming</button>
<button type="button" role="tab" aria-selected="false">History</button></div><section><p>Water the plants</p><a href="/">Home</a></section>
<script>
  const [upcoming, past] = document.querySelectorAll("[role=tab]");
  const panel = document.querySelector("section");
  const first = panel.innerHTML;
  const show = (tab, html) => {
    for (const t of [upcoming, past]) t.setAttribute("aria-selected", String(t === tab));
    panel.innerHTML = html;
  };
  upcoming.addEventListener("click", () => show(upcoming, first));
  past.addEventListener("click", () => {
    show(past, '<p>Call the plumber <time hidden>on 3 March</time></p><button type="button">Show dates</button>');
    panel.querySelector("button").addEventListener("click", () => { panel.querySelector("time").hidden = false; });
  });
</script>`;

function render(title: string, body: string, account: boolean, writer?: Writer): string {
  const header = account ? `<header><button type="button" aria-haspopup="menu">Account</button></header>` : "";
  const script = account ? `<script>${accountScript(writer)}</script>` : "";
  return `<!doctype html><html><head><title>${esc(title)}</title></head><body>${header}<main>${body}</main>${script}</body></html>`;
}

async function form(req: IncomingMessage): Promise<URLSearchParams> {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  return new URLSearchParams(raw);
}

export async function startApp(opts: { writer?: Writer } = {}): Promise<{ url: string; writes: string[]; close: () => Promise<void> }> {
  /** Every request that was not a GET or a HEAD, method and path. */
  const writes: string[] = [];
  const page = (title: string, body: string, account = true): string => render(title, body, account, opts.writer);
  const notes: Note[] = [
    { id: 1, title: "Groceries", body: "Milk, bread, apples.", archived: false },
    { id: 2, title: "Reading list", body: "Two novels and a field guide.", archived: false },
    { id: 3, title: "Old ideas", body: "A garden shed with a green roof.", archived: true },
  ];
  const profile = { name: "Sam Example" };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (req.method !== "GET" && req.method !== "HEAD") writes.push(`${req.method} ${path}`);
    const send = (status: number, html: string, type = "text/html"): void => {
      res.writeHead(status, { "content-type": `${type}; charset=utf-8` });
      res.end(html);
    };
    const redirect = (to: string, cookie?: string): void => {
      res.writeHead(303, { location: to, ...(cookie ? { "set-cookie": cookie } : {}) });
      res.end();
    };

    if (path === "/sitemap.xml") {
      const locs = ["/", "/notes", "/archive", "/reminders"].map((p) => `<url><loc>http://${req.headers.host}${p}</loc></url>`);
      return send(200, `<?xml version="1.0"?><urlset>${locs.join("")}</urlset>`, "application/xml");
    }
    if (path === "/login") {
      if (req.method === "POST") return redirect("/", `${SESSION_COOKIE}=${SESSION_VALUE}; Path=/; HttpOnly; SameSite=Lax`);
      return send(200, page("Log in", `<h1>Log in</h1><form method="post" action="/login"><button>Log in</button></form>`, false));
    }
    if (!(req.headers.cookie ?? "").split(/;\s*/).includes(`${SESSION_COOKIE}=${SESSION_VALUE}`)) return redirect("/login");
    if (path === "/logout") return redirect("/login", `${SESSION_COOKIE}=; Path=/; Max-Age=0`);

    if (path === "/") {
      const nav = `<nav><a href="/notes">Notes</a> <a href="/notes/new">New note</a> <a href="/settings">Settings</a> <a href="/logout">Log out</a></nav>`;
      return send(200, page("Home", `<h1>Home</h1>${nav}`));
    }
    if (path === "/notes" && req.method === "POST") {
      const data = await form(req);
      notes.push({ id: notes.length + 1, title: data.get("title") || "Untitled", body: data.get("body") ?? "", archived: false });
      return redirect("/notes");
    }
    if (path === "/notes") {
      const items = notes.filter((n) => !n.archived).map((n) => `<li><a href="/notes/${n.id}">${esc(n.title)}</a></li>`);
      return send(200, page("Notes", `<h1>Notes</h1><ul>${items.join("")}</ul><a href="/">Home</a>`));
    }
    if (path === "/notes/new") {
      const fields = `<label for="title">Title</label><input id="title" name="title"><span id="body-label">Body</span><textarea name="body" aria-labelledby="body-label"></textarea>`;
      return send(200, page("New note", `<h1>New note</h1><form method="post" action="/notes">${fields}<button>Create note</button></form><a href="/">Home</a>`));
    }
    const match = path.match(/^\/notes\/(\d+)(\/delete)?$/);
    const note = match ? notes.find((n) => n.id === Number(match[1])) : undefined;
    if (match && note && match[2] && req.method === "POST") {
      notes.splice(notes.indexOf(note), 1);
      return redirect("/notes");
    }
    if (match && note && !match[2]) {
      const del = `<form method="post" action="/notes/${note.id}/delete"><button>Delete note</button></form>`;
      return send(200, page(note.title, `<h1>${esc(note.title)}</h1><p>${esc(note.body)}</p>${del}<a href="/notes">All notes</a>`));
    }
    if (path === "/archive") {
      const items = notes.filter((n) => n.archived).map((n) => `<li><a href="/notes/${n.id}">${esc(n.title)}</a></li>`);
      return send(200, page("Archive", `<h1>Archive</h1><ul>${items.join("")}</ul>`));
    }
    if (path === "/reminders") return send(200, page("Reminders", REMINDERS));
    if (path === "/settings") {
      return send(200, page("Settings", `<h1>Settings</h1><a href="/settings/profile">Profile</a> <a href="/">Home</a>`));
    }
    if (path === "/settings/profile" && req.method === "POST") {
      profile.name = (await form(req)).get("name") || profile.name;
      return redirect("/settings/profile?saved=1");
    }
    if (path === "/settings/profile") {
      const saved = url.searchParams.has("saved") ? `<p role="status">Profile saved</p>` : "";
      const fields = `<label for="name">Display name</label><input id="name" name="name" value="${esc(profile.name)}"><span id="email-label">Email</span><input type="email" name="email" aria-labelledby="email-label">`;
      return send(200, page("Profile", `<h1>Profile</h1>${saved}<form method="post">${fields}<button>Save profile</button></form>`));
    }
    send(404, page("Not found", "<h1>Not found</h1>"));
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    writes,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
