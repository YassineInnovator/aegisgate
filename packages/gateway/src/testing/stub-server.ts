// A stub HTTP server on 127.0.0.1 for tests that run an adapter with its REAL SDK client:
// it records every request, so a test can prove the SDK made exactly one attempt (C4).
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface StubRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface Stub {
  baseURL: string;
  requests: StubRequest[];
  close(): Promise<void>;
}

/** Starts a stub server; `handler` answers each request (or never does, to test timeouts). */
export async function startStub(handler: (req: StubRequest, res: ServerResponse) => void): Promise<Stub> {
  const requests: StubRequest[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const recorded = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(recorded);
      handler(recorded, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Writes a JSON answer. */
export function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

/** A base URL where nothing listens: a port that was just freed. */
export async function deadBaseURL(): Promise<string> {
  const stub = await startStub(() => {});
  await stub.close();
  return stub.baseURL;
}
