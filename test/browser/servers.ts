import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type Seen = { method: string; url: string; headers: IncomingHttpHeaders };

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Serves the fixture page and its bundle, on an origin of its own. */
export async function startPageServer(bundle: string): Promise<{ origin: string; close: () => void }> {
  const page = readFileSync(new URL("page.html", import.meta.url));
  const server = createServer((request, response) => {
    if (request.url?.startsWith("/app.js")) {
      response.writeHead(200, { "content-type": "text/javascript" }).end(bundle);
    } else response.writeHead(200, { "content-type": "text/html" }).end(page);
  });
  return { origin: await listen(server), close: () => server.close() };
}

/**
 * A flag host on another origin, which answers as the real edge does: CORS for any origin on a GET, an ETag with
 * max-age=0 so the browser revalidates, a 304 for a matching If-None-Match, and a 403 for a CORS preflight.
 */
export async function startFlagServer(): Promise<{
  origin: string;
  seen: Seen[];
  serve: (body: string) => void;
  close: () => void;
}> {
  const seen: Seen[] = [];
  let body = "";
  let served = 0;
  let etag = '"0"';
  const server = createServer((request, response) => {
    seen.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers });
    if (request.method !== "GET") return response.writeHead(403).end();
    const headers = { "access-control-allow-origin": "*", "cache-control": "max-age=0", etag };
    if (request.headers["if-none-match"] === etag) return response.writeHead(304, headers).end();
    response.writeHead(200, { ...headers, "content-type": "application/json" }).end(body);
  });
  return {
    origin: await listen(server),
    seen,
    serve: (next) => {
      body = next;
      etag = `"${++served}"`;
    },
    close: () => server.close(),
  };
}
