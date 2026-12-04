// 테스트 공통: 가짜 엔진(실제 HTTP 서버)과 테스트 앱
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { buildApp } from "../src/app.ts";
import { UserDirectory } from "../src/auth/users.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Database } from "../src/db.ts";
import { EngineClient } from "../src/engine/client.ts";

export interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

export type EngineHandler = (req: RecordedRequest, res: ServerResponse) => void | Promise<void>;

export interface FakeEngine {
  url: string;
  requests: RecordedRequest[];
  handle(handler: EngineHandler): void;
  close(): Promise<void>;
}

export function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

export const MODULES = [
  { key: "router", name: "Semantic Router", org: "다이퀘스트", mode: "mock", configured: false },
  { key: "judge", name: "KoEVD 판정기", org: "KETI", mode: "mock", configured: false },
];

export async function startFakeEngine(handler?: EngineHandler): Promise<FakeEngine> {
  const requests: RecordedRequest[] = [];
  let current: EngineHandler = handler ?? ((req, res) => {
    if (req.url.startsWith("/ethics/modules")) return json(res, 200, MODULES);
    json(res, 404, { detail: "Not Found" });
  });
  const server = createServer(async (incoming, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const req = {
      method: incoming.method ?? "",
      url: incoming.url ?? "",
      headers: incoming.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    };
    requests.push(req);
    await current(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    handle(next) {
      current = next;
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

export const TEST_SECRET = "test-session-secret-0123456789abcdef";

export function testConfig(env: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({ SESSION_SECRET: TEST_SECRET, ENGINE_URL: "http://127.0.0.1:9", ...env });
}

export const TEST_USERS = new UserDirectory([
  { id: "dev-viewer", name: "열람자", roles: ["viewer"] },
  { id: "dev-requester", name: "요청자", roles: ["viewer", "requester"] },
  { id: "dev-approver", name: "승인자", roles: ["viewer", "approver"] },
  { id: "dev-admin", name: "관리자", roles: ["admin"] },
]);

export function engineClient(url: string, overrides: Partial<ConstructorParameters<typeof EngineClient>[0]> = {}): EngineClient {
  return new EngineClient({ baseUrl: url, serviceToken: "svc-token", timeoutMs: 2_000, getRetries: 2, retryDelayMs: 1, ...overrides });
}

export function testApp(options: { engine: EngineClient; db?: Database | null; env?: NodeJS.ProcessEnv; users?: UserDirectory }) {
  return buildApp({
    config: testConfig(options.env),
    users: options.users ?? TEST_USERS,
    engine: options.engine,
    db: options.db ?? null,
    logger: false,
  });
}
