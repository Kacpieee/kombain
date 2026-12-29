import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

const SCRIPT_PATH = path.resolve(__dirname, "configure-directus-fields.sh");
const MOCK_ADMIN_EMAIL = "admin@kombain.test";
const MOCK_ADMIN_PASSWORD = "local-mock-fields-admin-pass-123456";
const MOCK_ACCESS_TOKEN = "local-mock-fields-bearer-token-abcdef123456";

interface RecordedRequest {
  method: string;
  pathname: string;
  fullPath: string;
  body: unknown;
}

interface MockField {
  collection: string;
  field: string;
  type: string;
  schema: Record<string, unknown> | null;
  meta: Record<string, unknown> | null;
}

interface MockServer {
  url: string;
  requests: RecordedRequest[];
  fields: Map<string, MockField>;
  close: () => Promise<void>;
}

function defaultManagedFields(statusSchema: Record<string, unknown> | null = { name: "status" }): MockField[] {
  const entries: Array<[string, string, string, Record<string, unknown> | null]> = [
    ["articles", "status", "string", statusSchema],
    ["sources", "type", "string", { name: "type" }],
    ["sources", "language", "string", { name: "language" }],
    ["sources", "fetch_interval_minutes", "integer", { name: "fetch_interval_minutes" }],
    ["sources", "priority", "integer", { name: "priority" }],
    ["articles", "needs_human_check", "boolean", { name: "needs_human_check" }],
    ["sources", "is_active", "boolean", { name: "is_active" }],
  ];
  return entries.map(([collection, field, type, schema]) => ({
    collection,
    field,
    type,
    schema,
    meta: { interface: "input" },
  }));
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) return null;
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.trim() ? JSON.parse(raw) : null;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function startMockDirectus(initialFields = defaultManagedFields()): Promise<MockServer> {
  const fields = new Map(initialFields.map((f) => [`${f.collection}.${f.field}`, structuredClone(f)]));
  const requests: RecordedRequest[] = [];

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    const body = await readJsonBody(req);

    requests.push({ method, pathname, fullPath: `${pathname}${parsedUrl.search}`, body });

    if (method === "POST" && pathname === "/auth/login") {
      const creds = (body ?? {}) as Record<string, unknown>;
      if (creds.email !== MOCK_ADMIN_EMAIL || creds.password !== MOCK_ADMIN_PASSWORD) {
        sendJson(res, 401, { errors: [{ message: "Invalid credentials" }] });
        return;
      }
      sendJson(res, 200, { data: { access_token: MOCK_ACCESS_TOKEN } });
      return;
    }

    if (req.headers.authorization !== `Bearer ${MOCK_ACCESS_TOKEN}`) {
      sendJson(res, 401, { errors: [{ message: "Unauthorized" }] });
      return;
    }

    if (method === "POST" && pathname === "/utils/cache/clear") {
      res.writeHead(204);
      res.end();
      return;
    }

    const match = pathname.match(/^\/fields\/([^/]+)\/([^/]+)$/);
    if (match) {
      const key = `${decodeURIComponent(match[1])}.${decodeURIComponent(match[2])}`;
      const existing = fields.get(key);
      if (!existing) {
        sendJson(res, 404, { errors: [{ message: "Not found" }] });
        return;
      }
      if (method === "GET") {
        sendJson(res, 200, { data: existing });
        return;
      }
      if (method === "PATCH") {
        const patch = (body ?? {}) as Record<string, unknown>;
        const patchMeta = (patch.meta ?? {}) as Record<string, unknown>;
        const updated: MockField = { ...existing, meta: { ...(existing.meta ?? {}), ...patchMeta } };
        fields.set(key, updated);
        sendJson(res, 200, { data: updated });
        return;
      }
    }

    sendJson(res, 404, { errors: [{ message: `Unhandled ${method} ${pathname}` }] });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    fields,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function runScript(args: string[], url: string) {
  try {
    const { stdout, stderr } = await execFileAsync("bash", [SCRIPT_PATH, ...args], {
      env: {
        ...process.env,
        DIRECTUS_URL: url,
        DIRECTUS_ADMIN_EMAIL: MOCK_ADMIN_EMAIL,
        DIRECTUS_ADMIN_PASSWORD: MOCK_ADMIN_PASSWORD,
      },
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

let activeServer: MockServer | null = null;

afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
});

describe("configure-directus-fields.sh — składnia i SCHED-3", () => {
  it("ma bit wykonywalności, przechodzi bash -n i obsługuje --help", async () => {
    expect(() => accessSync(SCRIPT_PATH, fsConstants.X_OK)).not.toThrow();
    const syntax = await execFileAsync("bash", ["-n", SCRIPT_PATH]);
    expect(syntax.stderr).toBe("");

    const help = await runScript(["--help"], "http://127.0.0.1:1");
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("--dry-run");
  });

  it("--dry-run wykonuje wyłącznie login + GET bez PATCH i cache/clear", async () => {
    activeServer = await startMockDirectus();
    const res = await runScript(["--dry-run"], activeServer.url);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("OK (dry-run)");
    expect(res.stdout).not.toContain(MOCK_ADMIN_PASSWORD);
    expect(res.stdout).not.toContain(MOCK_ACCESS_TOKEN);

    const nonGet = activeServer.requests.filter((r) => r.method !== "GET");
    expect(nonGet).toHaveLength(1);
    expect(nonGet[0].pathname).toBe("/auth/login");
  });

  it("dodaje status scheduled (Zaplanowany) z kolorem badge'a i jest idempotentny", async () => {
    activeServer = await startMockDirectus();

    const first = await runScript([], activeServer.url);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("OK: skonfigurowano 7 pól Directusa");

    const statusMeta = activeServer.fields.get("articles.status")?.meta as {
      options: { choices: Array<{ text: string; value: string }> };
      display_options: {
        showAsDot: boolean;
        choices: Array<{ text: string; value: string; foreground: string; background: string }>;
      };
    };

    expect(statusMeta.options.choices).toEqual([
      { text: "Opublikowany", value: "published" },
      { text: "Zaplanowany", value: "scheduled" },
      { text: "Szkic", value: "draft" },
      { text: "Odrzucony", value: "rejected" },
    ]);
    expect(statusMeta.display_options.showAsDot).toBe(true);
    expect(statusMeta.display_options.choices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: "Zaplanowany",
          value: "scheduled",
          foreground: "#1e40af",
          background: "#dbeafe",
        }),
      ])
    );

    const afterFirst = structuredClone(activeServer.fields.get("articles.status"));

    const second = await runScript([], activeServer.url);
    expect(second.code).toBe(0);
    expect(activeServer.fields.get("articles.status")).toEqual(afterFirst);
    expect(
      activeServer.requests.some(
        (r) => r.method === "POST" && r.fullPath === "/utils/cache/clear?system=true"
      )
    ).toBe(true);
  });

  it("fail-closed: blokuje PATCH gdy articles.status ma schema=null", async () => {
    activeServer = await startMockDirectus(defaultManagedFields(null));
    const res = await runScript([], activeServer.url);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("schema");
    expect(activeServer.requests.some((r) => r.method === "PATCH")).toBe(false);
  });
});
