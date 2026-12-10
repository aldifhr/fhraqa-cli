import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Hono } from "hono";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { FhraqaError, toErrorMessage } from "../utils/errors.js";
import { newId, nowIso } from "../utils/id.js";
import {
  browserActionSchema,
  decodeMessage,
  HTTP_ROUTES,
  serverMessage,
  sessionRoleSchema,
  type ServerMessage,
} from "./protocol.js";
import type { SessionBridge, SessionEvent, SessionEventType } from "./types.js";

export interface SessionServerOptions {
  bridge: SessionBridge;
  port: number;
  host?: string;
  onLog?: (message: string) => void;
}

export interface SessionServer {
  url: string;
  port: number;
  stop(): Promise<void>;
  bridge: SessionBridge;
}

interface ClientState {
  socket: WebSocket;
  sessionId?: string;
  unsubscribe?: () => void;
}

function errorBody(code: string, message: string): { error: { code: string; message: string } } {
  return { error: { code, message } };
}

function syntheticEvent(
  sessionId: string,
  type: SessionEventType,
  actor: string,
  payload: unknown,
): SessionEvent {
  return {
    id: newId("event"),
    sessionId,
    type,
    timestamp: nowIso(),
    actor,
    payload,
  };
}

async function readBody(request: Request): Promise<unknown> {
  try {
    const text = await request.text();
    return text ? JSON.parse(text) : {};
  } catch {
    throw new FhraqaError("Invalid JSON body", { code: "INVALID_JSON" });
  }
}

const createBodySchema = z.object({
  url: z.string().optional(),
  actor: z.string().min(1).default("cli"),
  role: sessionRoleSchema.default("cli"),
  headless: z.boolean().optional(),
});

const actionBodySchema = z.object({
  actor: z.string().min(1).default("cli"),
  action: browserActionSchema,
  requestId: z.string().optional(),
});

const actorBodySchema = z.object({
  actor: z.string().min(1).default("browser-ui"),
});

const WORKSPACE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>fhraqa · session workspace</title>
<style>
:root{color-scheme:dark;--bg:#0d1117;--panel:#161b22;--line:#30363d;--text:#e6edf3;--muted:#8b949e;--accent:#58a6ff;--good:#3fb950;--bad:#f85149}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
header{padding:14px 20px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:12px}header b{color:var(--accent);font-size:16px}
#conn{color:var(--muted);font-size:12px;margin-left:auto}main{display:grid;grid-template-columns:320px 1fr;gap:14px;padding:16px;max-width:1500px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:14px;min-width:0}.panel h2{margin:0 0 10px;font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.row{display:flex;gap:8px;margin-bottom:8px;flex-wrap:wrap}input,select,button{font:inherit;background:#0d1117;color:var(--text);border:1px solid var(--line);border-radius:6px;padding:7px 9px}
input,select{min-width:0;flex:1}button{cursor:pointer;background:#21262d;border-color:var(--line)}button:hover{border-color:var(--accent);color:var(--accent)}
button.primary{background:var(--accent);color:#0d1117;border-color:var(--accent);font-weight:bold}button.danger:hover{border-color:var(--bad);color:var(--bad)}
pre{white-space:pre-wrap;word-break:break-word;margin:0;max-height:340px;overflow:auto;color:var(--muted);font-size:12px}
#sessions{display:flex;flex-direction:column;gap:6px}.session{display:flex;align-items:center;gap:8px;border:1px solid var(--line);border-radius:6px;padding:8px;cursor:pointer}
.session.active{border-color:var(--good)}.session.paused{border-color:#d29922}.session small{color:var(--muted);display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
label{display:block;color:var(--muted);font-size:11px;margin:6px 0 3px}@media(max-width:900px){main{grid-template-columns:1fr}}
</style>
</head>
<body>
<header><b>fhraqa</b><span>session workspace</span><span id="conn">connecting…</span></header>
<main>
<div>
  <div class="panel"><h2>Actor</h2><input id="actor" value="browser-ui"></div>
  <div class="panel"><h2>New session</h2>
    <label for="new-url">URL</label><input id="new-url" placeholder="http://localhost:3000">
    <div class="row"><button class="primary" id="create">Create</button><button id="refresh">Refresh</button></div>
  </div>
  <div class="panel"><h2>Sessions</h2><div id="sessions"></div></div>
  <div class="panel"><h2>Controls</h2>
    <div id="current">No session selected</div>
    <div class="row"><button id="takeover">Take over</button><button id="pause">Pause</button><button id="resume">Resume</button><button class="danger" id="close">Close</button></div>
  </div>
  <div class="panel"><h2>Action</h2>
    <label for="kind">Kind</label><select id="kind"><option>navigate</option><option>click</option><option>fill</option></select>
    <label for="target">Target (selector or URL)</label><input id="target" placeholder="#login or https://…">
    <label for="value">Value</label><input id="value" placeholder="optional">
    <div class="row"><button class="primary" id="act">Run action</button><button id="snap">Snapshot</button></div>
  </div>
</div>
<div>
  <div class="panel"><h2>Live events</h2><pre id="events"></pre></div>
  <div class="panel"><h2>Text snapshot</h2><pre id="snapshot">No snapshot yet</pre></div>
</div>
</main>
<script>
(function(){
  var current = null;
  var ws = null;
  var eventsEl = document.getElementById("events");
  var snapshotEl = document.getElementById("snapshot");
  var sessionsEl = document.getElementById("sessions");
  var connEl = document.getElementById("conn");
  function actor(){return document.getElementById("actor").value || "browser-ui";}
  function now(){return new Date().toLocaleTimeString();}
  function log(line){eventsEl.textContent = "[" + now() + "] " + line + "\n" + eventsEl.textContent;}
  function showSnapshot(s){if(!s){return;} var text = s.accessibilityTree || (s.title + " — " + s.url) || JSON.stringify(s); snapshotEl.textContent = text.slice(0,20000);}
  function connect(){
    var proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(proto + "//" + location.host + "/ws");
    ws.onopen = function(){connEl.textContent = "connected"; if(current){request("subscribe");}};
    ws.onclose = function(){connEl.textContent = "disconnected"; setTimeout(connect, 1500);};
    ws.onerror = function(){connEl.textContent = "socket error";};
    ws.onmessage = function(e){
      var m; try{m = JSON.parse(e.data);}catch(err){return;}
      if(m.type === "event"){
        var p = m.payload; var summary = p && typeof p === "object" ? (p.error || p.success !== undefined ? JSON.stringify(p).slice(0,240) : p.id || "") : String(p || "");
        log(m.event.type + " " + m.event.actor + (summary ? " " + summary : ""));
        if(m.event.type === "snapshot" || m.event.type === "created"){showSnapshot(m.event.payload && m.event.payload.accessibilityTree ? m.event.payload : null);}
      }else if(m.type === "action-result"){
        log("action " + (m.result.success ? "ok" : "failed") + " " + m.result.action + (m.result.error ? " " + m.result.error : ""));
        if(m.snapshot){showSnapshot(m.snapshot);}
      }else if(m.type === "snapshot"){showSnapshot(m.snapshot);}
      else if(m.type === "error"){log("ERROR " + m.message);}
      else if(m.type === "ready"){renderList(m.sessions || []);}
    };
  }
  function request(type, extra){
    if(!ws || ws.readyState !== 1){log("socket not ready");return;}
    var msg = {type:type, requestId:newId()};
    if(current){msg.sessionId = current;}
    if(extra){Object.keys(extra).forEach(function(k){msg[k]=extra[k];});}
    ws.send(JSON.stringify(msg));
  }
  function newId(){return "req_" + Date.now().toString(36) + Math.random().toString(36).slice(2,7);}
  function select(id){current = id; var el = document.getElementById("current"); el.textContent = id; request("subscribe"); renderSelection();}
  function renderSelection(){Array.prototype.forEach.call(sessionsEl.children,function(node){node.className = "session" + (node.getAttribute("data-id")===current ? " active" : "");});}
  function renderList(list){
    sessionsEl.innerHTML = "";
    list.forEach(function(s){
      var div = document.createElement("div"); div.className = "session " + s.status; div.setAttribute("data-id", s.id);
      var main = document.createElement("div"); main.textContent = s.id;
      var sub = document.createElement("small"); sub.textContent = s.status + " · " + s.url + " · " + s.actions + " actions";
      div.appendChild(main); div.appendChild(sub);
      div.onclick = function(){select(s.id);};
      sessionsEl.appendChild(div);
    });
    renderSelection();
  }
  function refresh(){fetch("/api/sessions").then(function(r){return r.json();}).then(renderList).catch(function(e){log("refresh failed " + e);});}
  document.getElementById("refresh").onclick = refresh;
  document.getElementById("create").onclick = function(){
    var url = document.getElementById("new-url").value;
    fetch("/api/sessions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({url:url,actor:actor(),role:"browser-ui"})})
      .then(function(r){return r.json();})
      .then(function(d){if(d.error){log("create failed " + d.error.message);return;} select(d.id); refresh();})
      .catch(function(e){log("create failed " + e);});
  };
  document.getElementById("takeover").onclick = function(){request("take-over",{actor:actor()});};
  document.getElementById("pause").onclick = function(){request("pause");};
  document.getElementById("resume").onclick = function(){request("resume");};
  document.getElementById("close").onclick = function(){request("close");};
  document.getElementById("act").onclick = function(){
    var kind = document.getElementById("kind").value;
    var target = document.getElementById("target").value;
    var value = document.getElementById("value").value;
    var action = {name:kind};
    if(kind === "navigate"){action.value = target || value;}
    else{if(target){action.target=target;} if(value){action.value=value;}}
    request("action",{actor:actor(),action:action});
  };
  document.getElementById("snap").onclick = function(){request("snapshot");};
  refresh(); connect();
})();
</script>
</body>
</html>`;

/**
 * Start the shared HTTP + WebSocket runtime. The HTTP API mirrors the typed
 * protocol; the websocket adds live streaming and manual control.
 */
export async function startSessionServer(options: SessionServerOptions): Promise<SessionServer> {
  const { bridge, port, host = "127.0.0.1", onLog } = options;
  const log = (message: string): void => {
    try {
      onLog?.(`[fhraqa] ${message}`);
    } catch {
      // Logging must never break a request.
    }
  };

  const app = new Hono();

  app.get("/", (c) => c.html(WORKSPACE_HTML));

  app.get(HTTP_ROUTES.health.path, async (c) => {
    try {
      const sessions = await bridge.list();
      return c.json({ ok: true, sessions: sessions.length });
    } catch (error) {
      log(`GET /api/health failed: ${toErrorMessage(error)}`);
      return c.json(errorBody("INTERNAL_ERROR", toErrorMessage(error)), 500);
    }
  });

  app.get(HTTP_ROUTES.listSessions.path, async (c) => {
    try {
      return c.json(await bridge.list());
    } catch (error) {
      log(`GET /api/sessions failed: ${toErrorMessage(error)}`);
      return c.json(errorBody("INTERNAL_ERROR", toErrorMessage(error)), 500);
    }
  });

  app.post(HTTP_ROUTES.createSession.path, async (c) => {
    try {
      const parsed = createBodySchema.safeParse(await readBody(c.req.raw));
      if (!parsed.success) {
        return c.json(errorBody("INVALID_REQUEST", parsed.error.message), 400);
      }
      const descriptor = await bridge.create({
        url: parsed.data.url,
        actor: parsed.data.actor,
        role: parsed.data.role,
        headless: parsed.data.headless,
      });
      return c.json(descriptor, 201);
    } catch (error) {
      log(`POST /api/sessions failed: ${toErrorMessage(error)}`);
      const code = error instanceof FhraqaError ? error.code : "INTERNAL_ERROR";
      return c.json(errorBody(code, toErrorMessage(error)), 500);
    }
  });

  app.get(HTTP_ROUTES.getSession.path, async (c) => {
    try {
      const descriptor = await bridge.get(c.req.param("id"));
      if (!descriptor) return c.json(errorBody("NOT_FOUND", "Session not found"), 404);
      return c.json(descriptor);
    } catch (error) {
      log(`GET session failed: ${toErrorMessage(error)}`);
      return c.json(errorBody("INTERNAL_ERROR", toErrorMessage(error)), 500);
    }
  });

  app.get(HTTP_ROUTES.sessionEvents.path, async (c) => {
    try {
      const id = c.req.param("id");
      if (!(await bridge.get(id))) {
        return c.json(errorBody("NOT_FOUND", "Session not found"), 404);
      }
      return c.json(bridge.events(id, c.req.query("since")));
    } catch (error) {
      log(`GET events failed: ${toErrorMessage(error)}`);
      return c.json(errorBody("INTERNAL_ERROR", toErrorMessage(error)), 500);
    }
  });

  app.post(HTTP_ROUTES.sessionAction.path, async (c) => {
    try {
      const id = c.req.param("id");
      const parsed = actionBodySchema.safeParse(await readBody(c.req.raw));
      if (!parsed.success) {
        return c.json(errorBody("INVALID_REQUEST", parsed.error.message), 400);
      }
      const response = await bridge.execute({
        sessionId: id,
        actor: parsed.data.actor,
        action: parsed.data.action,
        requestId: parsed.data.requestId ?? newId("req"),
      });
      return c.json(response, response.result.success ? 200 : 400);
    } catch (error) {
      log(`POST action failed: ${toErrorMessage(error)}`);
      return c.json(errorBody("INTERNAL_ERROR", toErrorMessage(error)), 500);
    }
  });

  app.post(HTTP_ROUTES.takeover.path, async (c) => {
    try {
      const id = c.req.param("id");
      const parsed = actorBodySchema.safeParse(await readBody(c.req.raw));
      if (!parsed.success) {
        return c.json(errorBody("INVALID_REQUEST", parsed.error.message), 400);
      }
      const ok = await bridge.takeOver(id, parsed.data.actor);
      if (!ok) return c.json(errorBody("CONFLICT", "Could not take over the session"), 409);
      return c.json(await bridge.get(id));
    } catch (error) {
      log(`POST takeover failed: ${toErrorMessage(error)}`);
      return c.json(errorBody("INTERNAL_ERROR", toErrorMessage(error)), 500);
    }
  });

  app.post(HTTP_ROUTES.pause.path, async (c) => {
    try {
      const id = c.req.param("id");
      await bridge.pause(id);
      return c.json(await bridge.get(id));
    } catch (error) {
      log(`POST pause failed: ${toErrorMessage(error)}`);
      return c.json(errorBody("INTERNAL_ERROR", toErrorMessage(error)), 500);
    }
  });

  app.post(HTTP_ROUTES.resume.path, async (c) => {
    try {
      const id = c.req.param("id");
      await bridge.resume(id);
      return c.json(await bridge.get(id));
    } catch (error) {
      log(`POST resume failed: ${toErrorMessage(error)}`);
      return c.json(errorBody("INTERNAL_ERROR", toErrorMessage(error)), 500);
    }
  });

  app.delete(HTTP_ROUTES.closeSession.path, async (c) => {
    try {
      const id = c.req.param("id");
      await bridge.close(id);
      return c.json({ ok: true, id });
    } catch (error) {
      log(`DELETE session failed: ${toErrorMessage(error)}`);
      return c.json(errorBody("INTERNAL_ERROR", toErrorMessage(error)), 500);
    }
  });

  const server = createServer((req, res) => {
    void handleHttp(req, res).catch((error: unknown) => {
      log(`HTTP ${req.method ?? "?"} ${req.url ?? "/"}: ${toErrorMessage(error)}`);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify(errorBody("INTERNAL_ERROR", toErrorMessage(error))));
      } else {
        res.end();
      }
    });
  });

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
      else if (Array.isArray(value)) headers.set(key, value.join(", "));
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks);
    const request = new Request(`http://${host}:${port}${req.url ?? "/"}`, {
      method,
      headers,
      body: body ? new Uint8Array(body) : undefined,
    });
    const response = await app.fetch(request);
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });
    res.writeHead(response.status, responseHeaders);
    res.end(Buffer.from(await response.arrayBuffer()));
  }

  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<ClientState>();

  const send = (client: ClientState, message: ServerMessage): void => {
    if (client.socket.readyState !== WebSocket.OPEN) return;
    try {
      client.socket.send(serverMessage(message));
    } catch (error) {
      log(`WS send failed: ${toErrorMessage(error)}`);
    }
  };

  const ack = (
    client: ClientState,
    id: string,
    type: SessionEventType,
    actor: string,
    payload: unknown,
  ): void => {
    send(client, { type: "event", event: syntheticEvent(id, type, actor, payload) });
  };

  const subscribe = (client: ClientState, id: string, replay: boolean): void => {
    client.unsubscribe?.();
    client.sessionId = id;
    client.unsubscribe = bridge.subscribe(id, (event) => send(client, { type: "event", event }));
    if (replay) {
      for (const event of bridge.events(id)) send(client, { type: "event", event });
    }
  };

  function registerClient(socket: WebSocket, sessionId?: string): void {
    const client: ClientState = { socket };
    clients.add(client);
    socket.on("close", () => {
      client.unsubscribe?.();
      clients.delete(client);
    });
    socket.on("error", (error) => {
      log(`WS error: ${toErrorMessage(error)}`);
      client.unsubscribe?.();
      clients.delete(client);
    });
    socket.on("message", (data) => {
      void dispatch(client, data.toString()).catch((error: unknown) => {
        log(`WS message failed: ${toErrorMessage(error)}`);
        send(client, { type: "error", message: toErrorMessage(error) });
      });
    });

    if (sessionId) subscribe(client, sessionId, true);
    void bridge
      .list()
      .then((sessions) => {
        send(client, {
          type: "ready",
          sessionId,
          sessions,
          events: sessionId ? bridge.events(sessionId) : undefined,
        });
      })
      .catch((error: unknown) => {
        log(`WS ready failed: ${toErrorMessage(error)}`);
      });
  }

  async function dispatch(client: ClientState, raw: string): Promise<void> {
    const message = decodeMessage(raw);
    if (!message) {
      send(client, { type: "error", message: "Invalid or unknown protocol message" });
      return;
    }
    const requestId = message.requestId;
    try {
      switch (message.type) {
        case "create-session": {
          const descriptor = await bridge.create({
            url: message.url,
            actor: message.actor,
            role: message.role ?? "browser-ui",
            headless: message.headless,
          });
          subscribe(client, descriptor.id, true);
          ack(client, descriptor.id, "created", message.actor, descriptor);
          break;
        }
        case "list-sessions":
          send(client, { type: "ready", sessions: await bridge.list() });
          break;
        case "get-session": {
          const descriptor = await bridge.get(message.sessionId);
          if (!descriptor) {
            send(client, { type: "error", requestId, sessionId: message.sessionId, message: "Session not found" });
          } else {
            send(client, { type: "ready", requestId, sessionId: descriptor.id, sessions: [descriptor] });
          }
          break;
        }
        case "take-over": {
          const ok = await bridge.takeOver(message.sessionId, message.actor);
          if (!ok) {
            send(client, { type: "error", requestId, sessionId: message.sessionId, message: "Could not take over the session" });
          } else {
            ack(client, message.sessionId, "takeover", message.actor, { owner: message.actor });
          }
          break;
        }
        case "acquire-lock":
        case "release-lock": {
          const ok =
            message.type === "acquire-lock"
              ? await bridge.acquireLock(message.sessionId, message.actor)
              : await bridge.releaseLock(message.sessionId, message.actor);
          if (!ok) {
            send(client, { type: "error", requestId, sessionId: message.sessionId, message: "Lock conflict" });
          } else {
            ack(client, message.sessionId, "state", message.actor, {
              locked: message.type === "acquire-lock",
              owner: message.actor,
            });
          }
          break;
        }
        case "action": {
          const response = await bridge.execute({
            sessionId: message.sessionId,
            actor: message.actor,
            action: message.action,
            requestId: message.requestId,
          });
          send(client, {
            type: "action-result",
            requestId: message.requestId,
            result: response.result,
            snapshot: response.snapshot,
            session: response.session,
          });
          break;
        }
        case "snapshot": {
          const snapshot = await bridge.snapshot(message.sessionId);
          send(client, { type: "snapshot", requestId, sessionId: message.sessionId, snapshot });
          break;
        }
        case "pause":
        case "resume": {
          if (message.type === "pause") await bridge.pause(message.sessionId);
          else await bridge.resume(message.sessionId);
          ack(client, message.sessionId, message.type, "browser-ui", {
            status: message.type === "pause" ? "paused" : "active",
          });
          break;
        }
        case "close": {
          await bridge.close(message.sessionId);
          ack(client, message.sessionId, "closed", "browser-ui", { id: message.sessionId });
          if (client.unsubscribe) {
            client.unsubscribe();
            client.unsubscribe = undefined;
          }
          break;
        }
        case "subscribe": {
          if (message.sessionId) {
            subscribe(client, message.sessionId, true);
            send(client, {
              type: "ready",
              requestId,
              sessionId: message.sessionId,
              sessions: await bridge.list(),
              events: bridge.events(message.sessionId),
            });
          } else {
            send(client, { type: "ready", requestId, sessions: await bridge.list() });
          }
          break;
        }
      }
    } catch (error) {
      log(`WS dispatch ${message.type} failed: ${toErrorMessage(error)}`);
      send(client, {
        type: "error",
        requestId,
        sessionId: "sessionId" in message ? message.sessionId : undefined,
        message: toErrorMessage(error),
      });
    }
  }

  server.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? host}`);
    } catch {
      socket.destroy();
      return;
    }
    const pathname = url.pathname;
    if (pathname !== "/ws" && !pathname.startsWith("/ws/sessions/")) {
      socket.destroy();
      return;
    }
    let sessionId = url.searchParams.get("sessionId") ?? undefined;
    if (!sessionId && pathname.startsWith("/ws/sessions/")) {
      try {
        sessionId = decodeURIComponent(pathname.slice("/ws/sessions/".length));
      } catch {
        sessionId = undefined;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => registerClient(ws, sessionId ?? undefined));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off("listening", onListening);
      if (error.code === "EADDRINUSE") {
        reject(
          new FhraqaError(
            `Port ${port} is already in use.`,
            { hint: "Choose another port with --port or stop the process using it." },
          ),
        );
      } else {
        reject(error);
      }
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  server.on("error", (error) => log(`Server error: ${toErrorMessage(error)}`));
  log(`Session server listening on http://${host}:${port}`);

  let stopped = false;
  return {
    url: `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${port}`,
    port,
    bridge,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      for (const client of clients) {
        client.unsubscribe?.();
        try {
          client.socket.close(1001, "server shutting down");
        } catch {
          // Already closing; nothing else to do.
        }
      }
      clients.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      log("Session server stopped");
    },
  };
}
