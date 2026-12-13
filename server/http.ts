// Between Node's http (Vite's dev server, Vercel's Node launcher) and the Request and Response everything here speaks.
// As in LibraryTrackerV1's src/http/web.ts.
import type { IncomingMessage, ServerResponse } from "node:http";

const MAX_BODY = 16 * 1024;

/** The address the visitor used: from APP_ORIGIN when it is set, otherwise from the headers the host sets. */
function publicUrl(req: IncomingMessage, appOrigin: string | undefined): URL {
  if (appOrigin) return new URL(req.url ?? "/", appOrigin);
  const first = (value: string | string[] | undefined) => String(value ?? "").split(",")[0].trim();
  const host = first(req.headers["x-forwarded-host"]) || first(req.headers.host) || "localhost";
  return new URL(req.url ?? "/", `${first(req.headers["x-forwarded-proto"]) || "http"}://${host}`);
}

export async function toRequest(req: IncomingMessage, appOrigin: string | undefined): Promise<Request> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) for (const v of [value ?? []].flat()) headers.append(name, v);
  const method = req.method ?? "GET";
  if (method === "GET" || method === "HEAD") return new Request(publicUrl(req, appOrigin), { method, headers });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("The request is too large.");
    chunks.push(chunk as Buffer);
  }
  return new Request(publicUrl(req, appOrigin), { method, headers, body: new Uint8Array(Buffer.concat(chunks)) });
}

export async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") res.setHeader(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) res.setHeader("set-cookie", cookies);
  if (!response.headers.has("cache-control")) res.setHeader("cache-control", "no-store");
  res.statusCode = response.status;
  res.end(Buffer.from(await response.arrayBuffer()));
}
