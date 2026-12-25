import { once } from "node:events";
import { createServer } from "node:http";
import { sendFetchResponse, toFetchRequest } from "@foxworth/boundary/http/node";
import { onTestFinished } from "vitest";

export async function loopback(handler: (request: Request) => Promise<Response>) {
  const server = createServer(async (request, response) => {
    try {
      const result = await handler(toFetchRequest(request));
      await sendFetchResponse(response, result, request.method);
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing TCP address");
  return `http://127.0.0.1:${address.port}`;
}
