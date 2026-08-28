import "./lib/error-capture";
// Ensure Durable Object class is included in the bundle
import Room from "./durable/room";
// Export the Room class so Wrangler can register the Durable Object binding
export { Room } from "./durable/room";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

type CloudflareRequest = Request & {
  runtime?: { cloudflare?: { env?: unknown; context?: unknown } };
};

type DurableObjectNamespaceLike = {
  idFromName: (name: string) => { toString: () => string };
  get: (id: { toString: () => string }) => {
    fetch: (request: Request, env?: unknown, ctx?: unknown) => Promise<Response> | Response;
  };
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      const url = new URL(request.url);
      // Route websocket upgrades for multiplayer to the Durable Object named by path: /ws/:room
      if (url.pathname.startsWith("/ws/")) {
        const parts = url.pathname.split("/").filter(Boolean);
        const room = (parts[1] || "").toUpperCase();
        console.log(`[server] Incoming WS upgrade for room=${room} url=${request.url}`);
        try {
          const runtimeEnv = (request as CloudflareRequest).runtime?.cloudflare?.env;
          const bindings = (env ?? runtimeEnv) as
            { ROOMS?: DurableObjectNamespaceLike } | undefined;
          const rooms = bindings?.ROOMS;
          if (!rooms) {
            console.error("ROOMS bindings missing in env");
            return new Response("ROOMS bindings missing", { status: 500 });
          }
          const id = rooms.idFromName(room);
          console.log(`[server] forwarding WS to DO id=${id.toString()}`);
          const stub = rooms.get(id);
          return await stub.fetch(request, env, ctx);
        } catch (e) {
          console.error("WS route error", e);
          return new Response("failed to forward websocket", { status: 500 });
        }
      }

      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      return await normalizeCatastrophicSsrResponse(response);
    } catch (error) {
      console.error(error);
      return new Response(renderErrorPage(), {
        status: 500,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
  },
};
