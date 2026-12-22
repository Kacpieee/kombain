import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

const SCRIPT_PATH = path.resolve(__dirname, "configure-directus-mail.sh");

const MOCK_ADMIN_EMAIL = "admin@kombain.test";
const MOCK_ADMIN_PASSWORD = "local-mock-admin-pass-987654";
const MOCK_ACCESS_TOKEN = "local-mock-bearer-token-abcdef123456";

interface RecordedRequest {
  method: string;
  pathname: string;
  search: string;
  fullPath: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

interface MockFlow {
  id: string;
  name: string;
  status: string;
  icon?: string | null;
  accountability: string | null;
  trigger: string;
  options: Record<string, unknown>;
  operation: string | null;
}

interface MockOperation {
  id: string;
  flow: string;
  name: string;
  key: string;
  type: string;
  position_x: number;
  position_y: number;
  options: Record<string, unknown>;
  resolve: string | null;
  reject: string | null;
}

interface MockDirectusOptions {
  pingStatus?: number;
  pingBody?: string;
  loginStatus?: number;
  hasContactCollection?: boolean;
  triggerStatus?: number;
  triggerBody?: unknown;
  failDeleteFlow?: boolean;
  initialFlows?: MockFlow[];
  initialOperations?: MockOperation[];
}

interface MockDirectusServer {
  url: string;
  requests: RecordedRequest[];
  flows: Map<string, MockFlow>;
  operations: Map<string, MockOperation>;
  triggers: Array<{ flowId: string; payload: unknown; flowSnapshot: MockFlow; opSnapshot: MockOperation | null }>;
  close: () => Promise<void>;
}

function defaultPreexistingFlows(): { flows: MockFlow[]; operations: MockOperation[] } {
  const publishFlow: MockFlow = {
    id: "flow-pre-publish",
    name: "Opublikuj zaznaczone",
    status: "active",
    icon: "publish",
    accountability: "all",
    trigger: "manual",
    options: { collections: ["articles"], location: "both" },
    operation: "op-pre-publish",
  };
  const publishOp: MockOperation = {
    id: "op-pre-publish",
    flow: "flow-pre-publish",
    name: "Wygeneruj znacznik czasu",
    key: "build_now",
    type: "exec",
    position_x: 19,
    position_y: 1,
    options: { code: "module.exports = async () => ({});" },
    resolve: null,
    reject: null,
  };
  const autoDateFlow: MockFlow = {
    id: "flow-pre-auto-date",
    name: "Kombain: auto published_at",
    status: "active",
    icon: "event_available",
    accountability: "all",
    trigger: "event",
    options: { type: "filter", scope: ["items.update"], collections: ["articles"] },
    operation: "op-pre-auto-date",
  };
  const autoDateOp: MockOperation = {
    id: "op-pre-auto-date",
    flow: "flow-pre-auto-date",
    name: "Odczytaj istniejący artykuł",
    key: "existing_article",
    type: "item-read",
    position_x: 19,
    position_y: 1,
    options: { collection: "articles" },
    resolve: null,
    reject: null,
  };
  return {
    flows: [publishFlow, autoDateFlow],
    operations: [publishOp, autoDateOp],
  };
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) return null;
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function startMockDirectus(opts: MockDirectusOptions = {}): Promise<MockDirectusServer> {
  const pre = defaultPreexistingFlows();
  const flows = new Map<string, MockFlow>(
    (opts.initialFlows ?? pre.flows).map((f) => [f.id, structuredClone(f)])
  );
  const operations = new Map<string, MockOperation>(
    (opts.initialOperations ?? pre.operations).map((op) => [op.id, structuredClone(op)])
  );
  const requests: RecordedRequest[] = [];
  const triggers: MockDirectusServer["triggers"] = [];
  let seq = 1;

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    const search = parsedUrl.search;
    const body = await readJsonBody(req);

    requests.push({
      method,
      pathname,
      search,
      fullPath: `${pathname}${search}`,
      headers: req.headers,
      body,
    });

    if (method === "GET" && pathname === "/server/ping") {
      res.writeHead(opts.pingStatus ?? 200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(opts.pingBody ?? "pong");
      return;
    }

    if (method === "POST" && pathname === "/auth/login") {
      const loginStatus = opts.loginStatus ?? 200;
      const creds = (body ?? {}) as Record<string, unknown>;
      if (
        loginStatus !== 200 ||
        creds.email !== MOCK_ADMIN_EMAIL ||
        creds.password !== MOCK_ADMIN_PASSWORD
      ) {
        sendJson(res, loginStatus === 200 ? 401 : loginStatus, {
          errors: [{ message: "Invalid user credentials." }],
        });
        return;
      }
      sendJson(res, 200, { data: { access_token: MOCK_ACCESS_TOKEN } });
      return;
    }

    if (req.headers.authorization !== `Bearer ${MOCK_ACCESS_TOKEN}`) {
      sendJson(res, 401, { errors: [{ message: "Unauthorized" }] });
      return;
    }

    if (method === "GET" && pathname === "/collections/contact_messages") {
      if (opts.hasContactCollection === false) {
        sendJson(res, 403, { errors: [{ message: "Forbidden" }] });
        return;
      }
      sendJson(res, 200, { data: { collection: "contact_messages" } });
      return;
    }

    if (method === "POST" && pathname === "/utils/cache/clear") {
      res.writeHead(204);
      res.end();
      return;
    }

    // /flows collection
    if (pathname === "/flows") {
      if (method === "GET") {
        let rows = [...flows.values()];
        const fName = parsedUrl.searchParams.get("filter[name][_eq]");
        const fTrigger = parsedUrl.searchParams.get("filter[trigger][_eq]");
        const fId = parsedUrl.searchParams.get("filter[id][_eq]");
        if (fName !== null) rows = rows.filter((f) => f.name === fName);
        if (fTrigger !== null) rows = rows.filter((f) => f.trigger === fTrigger);
        if (fId !== null) rows = rows.filter((f) => f.id === fId);
        sendJson(res, 200, { data: rows });
        return;
      }
      if (method === "POST") {
        const input = (body ?? {}) as Record<string, unknown>;
        const id = `flow-${seq++}`;
        const created: MockFlow = {
          id,
          name: String(input.name ?? ""),
          status: String(input.status ?? "active"),
          icon: (input.icon as string | null | undefined) ?? null,
          accountability:
            "accountability" in input ? (input.accountability as string | null) : "all",
          trigger: String(input.trigger ?? ""),
          options: (input.options as Record<string, unknown>) ?? {},
          operation: (input.operation as string | null | undefined) ?? null,
        };
        flows.set(id, created);
        sendJson(res, 200, { data: created });
        return;
      }
    }

    // /flows/trigger/:id
    const triggerMatch = pathname.match(/^\/flows\/trigger\/([^/]+)$/);
    if (triggerMatch && method === "POST") {
      const flowId = decodeURIComponent(triggerMatch[1]);
      const flow = flows.get(flowId);
      if (!flow) {
        sendJson(res, 404, { errors: [{ message: "Flow not found" }] });
        return;
      }
      const linkedOp = flow.operation ? operations.get(flow.operation) ?? null : null;
      triggers.push({
        flowId,
        payload: body,
        flowSnapshot: structuredClone(flow),
        opSnapshot: linkedOp ? structuredClone(linkedOp) : null,
      });
      const status = opts.triggerStatus ?? 200;
      if (status >= 200 && status < 300) {
        sendJson(res, status, opts.triggerBody ?? { ok: true });
      } else {
        sendJson(
          res,
          status,
          opts.triggerBody ?? { errors: [{ message: "SMTP connection refused" }] }
        );
      }
      return;
    }

    // /flows/:id
    const flowItemMatch = pathname.match(/^\/flows\/([^/]+)$/);
    if (flowItemMatch) {
      const flowId = decodeURIComponent(flowItemMatch[1]);
      const existing = flows.get(flowId);
      if (!existing) {
        sendJson(res, 403, { errors: [{ message: "Forbidden" }] });
        return;
      }
      if (method === "GET") {
        sendJson(res, 200, { data: existing });
        return;
      }
      if (method === "PATCH") {
        const patch = (body ?? {}) as Record<string, unknown>;
        const updated: MockFlow = { ...existing, ...patch } as MockFlow;
        flows.set(flowId, updated);
        sendJson(res, 200, { data: updated });
        return;
      }
      if (method === "DELETE") {
        if (opts.failDeleteFlow) {
          sendJson(res, 500, { errors: [{ message: "Simulated delete failure" }] });
          return;
        }
        flows.delete(flowId);
        res.writeHead(204);
        res.end();
        return;
      }
    }

    // /operations collection
    if (pathname === "/operations") {
      if (method === "GET") {
        let rows = [...operations.values()];
        const fFlow = parsedUrl.searchParams.get("filter[flow][_eq]");
        const fId = parsedUrl.searchParams.get("filter[id][_eq]");
        if (fFlow !== null) rows = rows.filter((op) => op.flow === fFlow);
        if (fId !== null) rows = rows.filter((op) => op.id === fId);
        sendJson(res, 200, { data: rows });
        return;
      }
      if (method === "POST") {
        const input = (body ?? {}) as Record<string, unknown>;
        const id = `op-${seq++}`;
        const created: MockOperation = {
          id,
          flow: String(input.flow ?? ""),
          name: String(input.name ?? ""),
          key: String(input.key ?? ""),
          type: String(input.type ?? ""),
          position_x: Number(input.position_x ?? 19),
          position_y: Number(input.position_y ?? 1),
          options: (input.options as Record<string, unknown>) ?? {},
          resolve: (input.resolve as string | null | undefined) ?? null,
          reject: (input.reject as string | null | undefined) ?? null,
        };
        operations.set(id, created);
        sendJson(res, 200, { data: created });
        return;
      }
    }

    // /operations/:id
    const opItemMatch = pathname.match(/^\/operations\/([^/]+)$/);
    if (opItemMatch) {
      const opId = decodeURIComponent(opItemMatch[1]);
      const existing = operations.get(opId);
      if (!existing) {
        sendJson(res, 403, { errors: [{ message: "Forbidden" }] });
        return;
      }
      if (method === "GET") {
        sendJson(res, 200, { data: existing });
        return;
      }
      if (method === "PATCH") {
        const patch = (body ?? {}) as Record<string, unknown>;
        const updated: MockOperation = { ...existing, ...patch } as MockOperation;
        operations.set(opId, updated);
        sendJson(res, 200, { data: updated });
        return;
      }
      if (method === "DELETE") {
        // Wymuś ograniczenie FK: nie można usunąć operacji podpiętej jako flow.operation
        for (const f of flows.values()) {
          if (f.operation === opId) {
            sendJson(res, 409, {
              errors: [{ message: "Operation still referenced by flow.operation" }],
            });
            return;
          }
        }
        operations.delete(opId);
        res.writeHead(204);
        res.end();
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
    flows,
    operations,
    triggers,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

interface ScriptResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runScript(
  args: string[],
  envOverrides: Record<string, string | undefined> = {}
): Promise<ScriptResult> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DIRECTUS_ADMIN_EMAIL: MOCK_ADMIN_EMAIL,
    DIRECTUS_ADMIN_PASSWORD: MOCK_ADMIN_PASSWORD,
  };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  try {
    const { stdout, stderr } = await execFileAsync("bash", [SCRIPT_PATH, ...args], {
      env,
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

function assertNoSecretLeak(result: ScriptResult): void {
  const combined = `${result.stdout}\n${result.stderr}`;
  expect(combined).not.toContain(MOCK_ADMIN_PASSWORD);
  expect(combined).not.toContain(MOCK_ACCESS_TOKEN);
}

let activeServer: MockDirectusServer | null = null;

afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
});

describe("configure-directus-mail.sh — składnia i walidacja CLI", () => {
  it("ma bit wykonywalności i przechodzi bash -n", async () => {
    expect(() => accessSync(SCRIPT_PATH, fsConstants.X_OK)).not.toThrow();
    const { stdout, stderr } = await execFileAsync("bash", ["-n", SCRIPT_PATH]);
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });

  it("--help i -h wyświetlają pomoc i kończą z kodem 0", async () => {
    for (const flag of ["--help", "-h"]) {
      const res = await runScript([flag], { DIRECTUS_URL: "http://127.0.0.1:1" });
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("--test-smtp");
      expect(res.stdout).toContain("--dry-run");
      expect(res.stdout).toContain("--apply");
      assertNoSecretLeak(res);
    }
  });

  it("brak flagi, nieznana flaga lub konflikt flag zwracają exit != 0", async () => {
    const cases: string[][] = [
      [],
      ["--unknown"],
      ["--test-smtp", "--dry-run"],
      ["--dry-run", "--apply"],
      ["--test-smtp", "--apply"],
      ["--apply", "--apply"],
      ["--apply", "--help"],
    ];
    for (const args of cases) {
      const res = await runScript(args, { DIRECTUS_URL: "http://127.0.0.1:1" });
      expect(res.code).not.toBe(0);
      expect(res.stderr).toContain("FAIL:");
      assertNoSecretLeak(res);
    }
  });
});

describe("configure-directus-mail.sh — --dry-run (MAIL-1B, read-only)", () => {
  it("wykonuje wyłącznie POST /auth/login i GET (zero mutacji, zero cache/clear, zero triggerów)", async () => {
    activeServer = await startMockDirectus();
    const res = await runScript(["--dry-run"], { DIRECTUS_URL: activeServer.url });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("GET /server/ping -> pong");
    expect(res.stdout).toContain("dry-run create flow");
    expect(res.stdout).toContain("OK (dry-run)");
    assertNoSecretLeak(res);

    const nonGet = activeServer.requests.filter((r) => r.method !== "GET");
    expect(nonGet).toHaveLength(1);
    expect(nonGet[0].method).toBe("POST");
    expect(nonGet[0].pathname).toBe("/auth/login");

    expect(activeServer.requests.some((r) => r.pathname === "/utils/cache/clear")).toBe(false);
    expect(activeServer.triggers).toHaveLength(0);
    expect(activeServer.flows.size).toBe(2);
    expect(activeServer.operations.size).toBe(2);
  });
});

describe("configure-directus-mail.sh — --test-smtp (MAIL-1A)", () => {
  it("sukces: tworzy manual Flow + mail op (bez replyTo), triggeruje, sprząta i nie rusza innych Flows", async () => {
    activeServer = await startMockDirectus();
    const preFlowsSnapshot = structuredClone([...activeServer.flows.values()]);
    const preOpsSnapshot = structuredClone([...activeServer.operations.values()]);

    const res = await runScript(["--test-smtp"], { DIRECTUS_URL: activeServer.url });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("GET /server/ping -> pong");
    expect(res.stdout).toContain("kontakt@kombain.pl");
    expect(res.stdout).toContain("usunięty (OK)");
    assertNoSecretLeak(res);

    // Wysłano dokładnie 1 trigger z właściwym payloadem i strukturą Flow/operacji
    expect(activeServer.triggers).toHaveLength(1);
    const trig = activeServer.triggers[0];
    expect(trig.payload).toEqual({ collection: "contact_messages", keys: [] });

    expect(trig.flowSnapshot.name).toMatch(/^MAIL-1A SMTP test \d{8}-\d{6}$/);
    expect(trig.flowSnapshot.status).toBe("active");
    expect(trig.flowSnapshot.accountability).toBeNull();
    expect(trig.flowSnapshot.trigger).toBe("manual");
    expect(trig.flowSnapshot.options).toEqual({
      collections: ["contact_messages"],
      location: "collection",
      requireSelection: false,
      async: false,
    });
    expect(trig.opSnapshot).not.toBeNull();
    expect(trig.opSnapshot?.type).toBe("mail");
    expect(trig.opSnapshot?.options.to).toEqual(["kontakt@kombain.pl"]);
    expect(trig.opSnapshot?.options.type).toBe("markdown");
    expect(Object.keys(trig.opSnapshot?.options ?? {}).map((k) => k.toLowerCase())).not.toContain(
      "replyto"
    );

    // Tymczasowy Flow i operacja zostały zdezaktywowane, odpięte i usunięte
    const deactivatePatch = activeServer.requests.find(
      (r) =>
        r.method === "PATCH" &&
        r.pathname === `/flows/${trig.flowId}` &&
        typeof r.body === "object" &&
        r.body !== null &&
        (r.body as Record<string, unknown>).status === "inactive" &&
        (r.body as Record<string, unknown>).operation === null
    );
    expect(deactivatePatch).toBeDefined();

    // Stan końcowy mocka == dokładnie stan sprzed testu (pre-existing Flows nietknięte)
    expect([...activeServer.flows.values()]).toEqual(preFlowsSnapshot);
    expect([...activeServer.operations.values()]).toEqual(preOpsSnapshot);
  });

  it("błąd triggera HTTP 500: gwarantowany cleanup usuwa tymczasowy Flow i operację, a skrypt zwraca exit != 0", async () => {
    activeServer = await startMockDirectus({ triggerStatus: 500 });
    const preFlowsSnapshot = structuredClone([...activeServer.flows.values()]);
    const preOpsSnapshot = structuredClone([...activeServer.operations.values()]);

    const res = await runScript(["--test-smtp"], { DIRECTUS_URL: activeServer.url });

    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("HTTP 500");
    expect(res.stdout).toContain("usunięty (OK)");
    assertNoSecretLeak(res);

    expect(activeServer.triggers).toHaveLength(1);
    expect([...activeServer.flows.values()]).toEqual(preFlowsSnapshot);
    expect([...activeServer.operations.values()]).toEqual(preOpsSnapshot);
  });

  it("błąd cleanupu: wypisuje ostrzeżenie z nazwą i ID tymczasowego Flow i zwraca exit != 0", async () => {
    activeServer = await startMockDirectus({ failDeleteFlow: true });

    const res = await runScript(["--test-smtp"], { DIRECTUS_URL: activeServer.url });

    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("OSTRZEŻENIE:");
    expect(res.stderr).toContain("MAIL-1A SMTP test ");
    expect(res.stderr).toContain(activeServer.triggers[0].flowId);
    assertNoSecretLeak(res);
  });
});

describe("configure-directus-mail.sh — --apply i idempotencja (MAIL-1B)", () => {
  it("tworzy docelowy Event Hook Action + mail bez replyTo, czyści cache, robi read-back i jest idempotentny przy re-runie", async () => {
    activeServer = await startMockDirectus();

    // 1. uruchomienie: tworzenie
    const first = await runScript(["--apply"], { DIRECTUS_URL: activeServer.url });
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("ok   create flow");
    expect(first.stdout).toContain("ok   create op");
    expect(first.stdout).toContain("cache cleared");
    expect(first.stdout).toContain("ok   verify flow");
    assertNoSecretLeak(first);

    // Weryfikacja utworzonego Flow i operacji
    const targetFlows = [...activeServer.flows.values()].filter(
      (f) => f.name === "Kombain: powiadomienie o nowej wiadomości"
    );
    expect(targetFlows).toHaveLength(1);
    const flow = targetFlows[0];
    expect(flow.status).toBe("active");
    expect(flow.accountability).toBeNull();
    expect(flow.trigger).toBe("event");
    expect(flow.options).toEqual({
      type: "action",
      scope: ["items.create"],
      collections: ["contact_messages"],
    });
    expect(flow.operation).toBeTruthy();

    const targetOps = [...activeServer.operations.values()].filter((o) => o.flow === flow.id);
    expect(targetOps).toHaveLength(1);
    const op = targetOps[0];
    expect(op.id).toBe(flow.operation);
    expect(op.type).toBe("mail");
    expect(op.resolve).toBeNull();
    expect(op.reject).toBeNull();
    expect(op.options.to).toEqual(["kontakt@kombain.pl"]);
    expect(op.options.type).toBe("markdown");
    expect(typeof op.options.subject).toBe("string");
    expect(String(op.options.subject).length).toBeGreaterThan(5);
    expect(Object.keys(op.options).map((k) => k.toLowerCase())).not.toContain("replyto");
    expect(Object.keys(op.options).map((k) => k.toLowerCase())).not.toContain("reply_to");

    const bodyText = String(op.options.body ?? "");
    expect(bodyText).toContain("{{$trigger.payload.name}}");
    expect(bodyText).toContain("{{$trigger.payload.email}}");
    expect(bodyText).toContain("{{$trigger.payload.message}}");

    // Wywołano cache/clear?system=true i read-back GET /flows/:id + GET /operations/:id
    expect(
      activeServer.requests.some(
        (r) => r.method === "POST" && r.fullPath === "/utils/cache/clear?system=true"
      )
    ).toBe(true);
    expect(
      activeServer.requests.some((r) => r.method === "GET" && r.pathname === `/flows/${flow.id}`)
    ).toBe(true);
    expect(
      activeServer.requests.some((r) => r.method === "GET" && r.pathname === `/operations/${op.id}`)
    ).toBe(true);

    // Pre-existing Flows nietknięte
    expect(activeServer.flows.get("flow-pre-publish")?.name).toBe("Opublikuj zaznaczone");
    expect(activeServer.flows.get("flow-pre-auto-date")?.name).toBe("Kombain: auto published_at");

    // 2. uruchomienie: idempotentna aktualizacja bez duplikatów
    const reqCountBeforeSecond = activeServer.requests.length;
    const second = await runScript(["--apply"], { DIRECTUS_URL: activeServer.url });
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("ok   update flow");
    expect(second.stdout).toContain("ok   update op");
    assertNoSecretLeak(second);

    const secondRunReqs = activeServer.requests.slice(reqCountBeforeSecond);
    expect(secondRunReqs.some((r) => r.method === "POST" && r.pathname === "/flows")).toBe(false);
    expect(secondRunReqs.some((r) => r.method === "POST" && r.pathname === "/operations")).toBe(
      false
    );

    // Nadal dokładnie 3 Flows (2 pre-existing + 1 docelowy) i 3 operacje (bez duplikatów)
    expect(activeServer.flows.size).toBe(3);
    expect(activeServer.operations.size).toBe(3);
    expect(activeServer.flows.get(flow.id)?.operation).toBe(op.id);

    // --dry-run po --apply raportuje skip i nadal nie robi żadnych mutacji
    const reqCountBeforeDryRun = activeServer.requests.length;
    const dryAfter = await runScript(["--dry-run"], { DIRECTUS_URL: activeServer.url });
    expect(dryAfter.code).toBe(0);
    expect(dryAfter.stdout).toContain("dry-run skip flow");
    expect(dryAfter.stdout).toContain("dry-run skip op");
    assertNoSecretLeak(dryAfter);
    const dryReqs = activeServer.requests.slice(reqCountBeforeDryRun);
    expect(dryReqs.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.pathname}`)).toEqual(
      ["POST /auth/login"]
    );
  });

  it("błąd logowania 401 kończy z exit != 0 bez wycieku hasła ani tokena", async () => {
    activeServer = await startMockDirectus({ loginStatus: 401 });
    const res = await runScript(["--dry-run"], { DIRECTUS_URL: activeServer.url });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("FAIL:");
    assertNoSecretLeak(res);
  });

  it("czyści istniejący replyTo i usuwa osierocone operacje z docelowego Flow, nie ruszając innych Flows", async () => {
    const pre = defaultPreexistingFlows();
    const existingMailFlow: MockFlow = {
      id: "flow-existing-mail",
      name: "Kombain: powiadomienie o nowej wiadomości",
      status: "inactive",
      icon: "mail",
      accountability: "all",
      trigger: "event",
      options: { type: "filter", scope: ["items.create"], collections: ["contact_messages"] },
      operation: "op-existing-mail",
    };
    const existingMailOp: MockOperation = {
      id: "op-existing-mail",
      flow: "flow-existing-mail",
      name: "Stara operacja",
      key: "send_contact_notification",
      type: "mail",
      position_x: 19,
      position_y: 1,
      options: {
        to: ["kontakt@kombain.pl"],
        replyTo: "{{$trigger.payload.email}}",
        subject: "Stary temat",
        type: "markdown",
        body: "stara treść",
      },
      resolve: "op-orphan-mail",
      reject: null,
    };
    const orphanOp: MockOperation = {
      id: "op-orphan-mail",
      flow: "flow-existing-mail",
      name: "Osierocona operacja",
      key: "legacy_step",
      type: "log",
      position_x: 37,
      position_y: 1,
      options: {},
      resolve: null,
      reject: null,
    };

    activeServer = await startMockDirectus({
      initialFlows: [...pre.flows, existingMailFlow],
      initialOperations: [...pre.operations, existingMailOp, orphanOp],
    });

    const res = await runScript(["--apply"], { DIRECTUS_URL: activeServer.url });
    expect(res.code).toBe(0);
    assertNoSecretLeak(res);

    const updatedFlow = activeServer.flows.get("flow-existing-mail");
    expect(updatedFlow?.status).toBe("active");
    expect(updatedFlow?.accountability).toBeNull();
    expect(updatedFlow?.options).toEqual({
      type: "action",
      scope: ["items.create"],
      collections: ["contact_messages"],
    });

    const updatedOp = activeServer.operations.get("op-existing-mail");
    expect(updatedOp).toBeDefined();
    expect(updatedOp?.resolve).toBeNull();
    expect(Object.keys(updatedOp?.options ?? {}).map((k) => k.toLowerCase())).not.toContain(
      "replyto"
    );
    expect(activeServer.operations.has("op-orphan-mail")).toBe(false);
    expect(activeServer.flows.get("flow-pre-publish")?.name).toBe("Opublikuj zaznaczone");
    expect(activeServer.flows.get("flow-pre-auto-date")?.name).toBe("Kombain: auto published_at");
  });
});
