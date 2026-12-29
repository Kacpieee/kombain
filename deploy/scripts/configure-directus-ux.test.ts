import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

const SCRIPT_PATH = path.resolve(__dirname, "configure-directus-ux.sh");

const MOCK_ADMIN_EMAIL = "admin@kombain.test";
const MOCK_ADMIN_PASSWORD = "local-mock-ux-admin-pass-654321";
const MOCK_ACCESS_TOKEN = "local-mock-ux-bearer-token-fedcba654321";

interface RecordedRequest {
  method: string;
  pathname: string;
  search: string;
  fullPath: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

interface MockField {
  collection: string;
  field: string;
  type: string;
  schema: Record<string, unknown> | null;
  meta: Record<string, unknown> | null;
}

interface MockPreset {
  id: number;
  collection: string;
  user: string | null;
  role: string | null;
  bookmark: string | null;
  layout?: string;
  icon?: string;
  color?: string;
  filter?: Record<string, unknown>;
  layout_query?: Record<string, unknown>;
  layout_options?: Record<string, unknown>;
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
  loginStatus?: number;
  initialFields?: MockField[];
  initialPresets?: MockPreset[];
  initialFlows?: MockFlow[];
  initialOperations?: MockOperation[];
}

interface MockDirectusServer {
  url: string;
  requests: RecordedRequest[];
  fields: Map<string, MockField>;
  presets: Map<number, MockPreset>;
  flows: Map<string, MockFlow>;
  operations: Map<string, MockOperation>;
  close: () => Promise<void>;
}

const FIELDS_SH_BASE_META: Record<string, Record<string, unknown>> = {
  "articles.status": {
    interface: "select-dropdown",
    options: {
      choices: [
        { text: "Opublikowany", value: "published" },
        { text: "Zaplanowany", value: "scheduled" },
        { text: "Szkic", value: "draft" },
        { text: "Odrzucony", value: "rejected" },
      ],
      allowOther: false,
      allowNone: false,
    },
    display: "labels",
    display_options: { showAsDot: true },
  },
  "articles.needs_human_check": {
    interface: "boolean",
    display: "boolean",
  },
  "sources.type": {
    interface: "select-radio",
    options: {
      choices: [
        { text: "RSS", value: "rss" },
        { text: "Scraper HTML", value: "scraper" },
      ],
      allowOther: false,
    },
    display: "labels",
    display_options: { choices: [] },
  },
  "sources.language": {
    interface: "select-dropdown",
    options: { choices: [{ text: "Polski (pl)", value: "pl" }], allowOther: true, allowNone: false },
  },
  "sources.fetch_interval_minutes": {
    interface: "select-dropdown",
    options: { choices: [{ text: "6 godz. (360 min)", value: 360 }], allowOther: true, allowNone: false },
  },
  "sources.priority": {
    interface: "slider",
    options: { minValue: 1, maxValue: 10, stepInterval: 1, alwaysShowValue: true },
  },
  "sources.is_active": {
    interface: "boolean",
    display: "boolean",
  },
};

function makeColumnField(
  collection: string,
  field: string,
  dataType: string,
  meta: Record<string, unknown> | null = {}
): MockField {
  return {
    collection,
    field,
    type: dataType,
    schema: { name: field, table: collection, data_type: dataType },
    meta: meta ? structuredClone(meta) : null,
  };
}

function defaultFields(overrides: Record<string, Record<string, unknown>> = {}): MockField[] {
  const specs: Array<[string, string, string]> = [
    ["articles", "id", "uuid"],
    ["articles", "article_no", "bigInteger"],
    ["articles", "status", "string"],
    ["articles", "needs_human_check", "boolean"],
    ["articles", "category_id", "uuid"],
    ["articles", "published_at", "timestamp"],
    ["articles", "source_id", "uuid"],
    ["articles", "source_url", "text"],
    ["articles", "title", "string"],
    ["articles", "slug", "string"],
    ["articles", "image_url", "text"],
    ["articles", "media_status", "string"],
    ["articles", "image_attribution", "text"],
    ["articles", "image_source_url", "text"],
    ["articles", "inline_media_meta", "json"],
    ["articles", "text_content", "text"],
    ["articles", "tldr", "json"],
    ["articles", "tech_summary", "json"],
    ["articles", "external_refs", "json"],
    ["articles", "rejection_reason", "text"],
    ["articles", "created_at", "timestamp"],
    ["sources", "id", "uuid"],
    ["sources", "name", "string"],
    ["sources", "url", "text"],
    ["sources", "type", "string"],
    ["sources", "language", "string"],
    ["sources", "fetch_interval_minutes", "integer"],
    ["sources", "priority", "integer"],
    ["sources", "is_active", "boolean"],
    ["sources", "link_selector", "string"],
    ["sources", "last_checked_at", "timestamp"],
    ["sources", "last_error", "text"],
    ["sources", "created_at", "timestamp"],
  ];

  return specs.map(([col, fld, type]) => {
    const key = `${col}.${fld}`;
    const baseMeta = FIELDS_SH_BASE_META[key] ? structuredClone(FIELDS_SH_BASE_META[key]) : {};
    const extraMeta = overrides[key] ? structuredClone(overrides[key]) : {};
    return makeColumnField(col, fld, type, { ...baseMeta, ...extraMeta });
  });
}

function defaultExternalMailFlow(): { flow: MockFlow; op: MockOperation } {
  const flow: MockFlow = {
    id: "flow-ext-mail",
    name: "Kombain: powiadomienie o nowej wiadomości",
    status: "active",
    icon: "mail",
    accountability: null,
    trigger: "event",
    options: {
      type: "action",
      scope: ["items.create"],
      collections: ["contact_messages"],
    },
    operation: "op-ext-mail",
  };
  const op: MockOperation = {
    id: "op-ext-mail",
    flow: "flow-ext-mail",
    name: "Wyślij powiadomienie e-mail",
    key: "send_contact_notification",
    type: "mail",
    position_x: 19,
    position_y: 1,
    options: {
      to: ["kontakt@kombain.pl"],
      subject: "Nowa wiadomość",
      type: "markdown",
      body: "{{$trigger.payload.message}}",
    },
    resolve: null,
    reject: null,
  };
  return { flow, op };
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
  const extMail = defaultExternalMailFlow();
  const fields = new Map<string, MockField>(
    (opts.initialFields ?? defaultFields()).map((f) => [`${f.collection}.${f.field}`, structuredClone(f)])
  );
  const presets = new Map<number, MockPreset>(
    (opts.initialPresets ?? []).map((p) => [p.id, structuredClone(p)])
  );
  const flows = new Map<string, MockFlow>(
    (opts.initialFlows ?? [extMail.flow]).map((f) => [f.id, structuredClone(f)])
  );
  const operations = new Map<string, MockOperation>(
    (opts.initialOperations ?? [extMail.op]).map((op) => [op.id, structuredClone(op)])
  );
  const requests: RecordedRequest[] = [];
  let seq = 100;

  function validateOperationPointer(
    selfOpId: string,
    pointerField: "resolve" | "reject",
    targetId: string | null
  ): string | null {
    if (targetId === null) return null;
    if (!operations.has(targetId)) {
      return `FK violation: target operation ${targetId} does not exist`;
    }
    if (targetId === selfOpId) {
      return `Self-loop violation on ${selfOpId}.${pointerField}`;
    }
    for (const other of operations.values()) {
      if (other.id === selfOpId) continue;
      if (other.resolve === targetId || other.reject === targetId) {
        return `UNIQUE/tree violation: ${targetId} already targeted by ${other.id}`;
      }
    }
    for (const flow of flows.values()) {
      if (flow.operation === targetId) {
        return `Tree violation: ${targetId} is currently flow.operation of ${flow.id}`;
      }
    }
    return null;
  }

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

    if (method === "POST" && pathname === "/utils/cache/clear") {
      res.writeHead(204);
      res.end();
      return;
    }

    // /fields/:collection/:field
    const fieldItemMatch = pathname.match(/^\/fields\/([^/]+)\/([^/]+)$/);
    if (fieldItemMatch) {
      const col = decodeURIComponent(fieldItemMatch[1]);
      const fld = decodeURIComponent(fieldItemMatch[2]);
      const key = `${col}.${fld}`;
      const existing = fields.get(key);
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
        const patchMeta = (patch.meta ?? {}) as Record<string, unknown>;
        const updated: MockField = {
          ...existing,
          meta: { ...(existing.meta ?? {}), ...patchMeta },
        };
        fields.set(key, updated);
        sendJson(res, 200, { data: updated });
        return;
      }
    }

    // /fields/:collection
    const fieldColMatch = pathname.match(/^\/fields\/([^/]+)$/);
    if (fieldColMatch) {
      const col = decodeURIComponent(fieldColMatch[1]);
      if (method === "GET") {
        const rows = [...fields.values()].filter((f) => f.collection === col);
        sendJson(res, 200, { data: rows });
        return;
      }
      if (method === "POST") {
        const input = (body ?? {}) as Record<string, unknown>;
        const fld = String(input.field ?? "");
        const key = `${col}.${fld}`;
        if (fields.has(key)) {
          sendJson(res, 400, { errors: [{ message: "Field already exists" }] });
          return;
        }
        const created: MockField = {
          collection: col,
          field: fld,
          type: String(input.type ?? "alias"),
          schema: null,
          meta: (input.meta as Record<string, unknown> | null) ?? null,
        };
        fields.set(key, created);
        sendJson(res, 200, { data: created });
        return;
      }
    }

    // /presets
    if (pathname === "/presets") {
      if (method === "GET") {
        let rows = [...presets.values()];
        const fCol = parsedUrl.searchParams.get("filter[collection][_eq]");
        const fBm = parsedUrl.searchParams.get("filter[bookmark][_eq]");
        const fUserNull = parsedUrl.searchParams.get("filter[user][_null]");
        const fRoleNull = parsedUrl.searchParams.get("filter[role][_null]");
        if (fCol !== null) rows = rows.filter((p) => p.collection === fCol);
        if (fBm !== null) rows = rows.filter((p) => p.bookmark === fBm);
        if (fUserNull === "true") rows = rows.filter((p) => p.user === null);
        if (fRoleNull === "true") rows = rows.filter((p) => p.role === null);
        sendJson(res, 200, { data: rows });
        return;
      }
      if (method === "POST") {
        const input = (body ?? {}) as Record<string, unknown>;
        const id = seq++;
        const created = { id, ...input } as MockPreset;
        presets.set(id, created);
        sendJson(res, 200, { data: created });
        return;
      }
    }

    const presetItemMatch = pathname.match(/^\/presets\/(\d+)$/);
    if (presetItemMatch && method === "PATCH") {
      const pid = Number(presetItemMatch[1]);
      const existing = presets.get(pid);
      if (!existing) {
        sendJson(res, 403, { errors: [{ message: "Forbidden" }] });
        return;
      }
      const updated = { ...existing, ...((body ?? {}) as Record<string, unknown>) } as MockPreset;
      presets.set(pid, updated);
      sendJson(res, 200, { data: updated });
      return;
    }

    // /flows
    if (pathname === "/flows") {
      if (method === "GET") {
        let rows = [...flows.values()];
        const fName = parsedUrl.searchParams.get("filter[name][_eq]");
        const fTrigger = parsedUrl.searchParams.get("filter[trigger][_eq]");
        if (fName !== null) rows = rows.filter((f) => f.name === fName);
        if (fTrigger !== null) rows = rows.filter((f) => f.trigger === fTrigger);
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
        if ("operation" in patch && patch.operation !== null) {
          const targetOpId = String(patch.operation);
          if (!operations.has(targetOpId)) {
            sendJson(res, 409, { errors: [{ message: `FK violation: op ${targetOpId} missing` }] });
            return;
          }
          for (const otherFlow of flows.values()) {
            if (otherFlow.id !== flowId && otherFlow.operation === targetOpId) {
              sendJson(res, 409, { errors: [{ message: `UNIQUE violation on flow.operation` }] });
              return;
            }
          }
        }
        const updated: MockFlow = { ...existing, ...patch } as MockFlow;
        flows.set(flowId, updated);
        sendJson(res, 200, { data: updated });
        return;
      }
    }

    // /operations
    if (pathname === "/operations") {
      if (method === "GET") {
        let rows = [...operations.values()];
        const fFlow = parsedUrl.searchParams.get("filter[flow][_eq]");
        if (fFlow !== null) rows = rows.filter((op) => op.flow === fFlow);
        sendJson(res, 200, { data: rows });
        return;
      }
      if (method === "POST") {
        const input = (body ?? {}) as Record<string, unknown>;
        const id = `op-${seq++}`;
        const resolve = (input.resolve as string | null | undefined) ?? null;
        const reject = (input.reject as string | null | undefined) ?? null;
        const errResolve = validateOperationPointer(id, "resolve", resolve);
        const errReject = validateOperationPointer(id, "reject", reject);
        if (errResolve || errReject) {
          sendJson(res, 409, { errors: [{ message: errResolve ?? errReject }] });
          return;
        }
        const created: MockOperation = {
          id,
          flow: String(input.flow ?? ""),
          name: String(input.name ?? ""),
          key: String(input.key ?? ""),
          type: String(input.type ?? ""),
          position_x: Number(input.position_x ?? 19),
          position_y: Number(input.position_y ?? 1),
          options: (input.options as Record<string, unknown>) ?? {},
          resolve,
          reject,
        };
        operations.set(id, created);
        sendJson(res, 200, { data: created });
        return;
      }
    }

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
        const nextResolve =
          "resolve" in patch ? ((patch.resolve as string | null) ?? null) : existing.resolve;
        const nextReject =
          "reject" in patch ? ((patch.reject as string | null) ?? null) : existing.reject;
        if (nextResolve !== null && nextResolve === nextReject) {
          sendJson(res, 409, { errors: [{ message: "resolve and reject cannot point to same op" }] });
          return;
        }
        const errResolve = validateOperationPointer(opId, "resolve", nextResolve);
        const errReject = validateOperationPointer(opId, "reject", nextReject);
        if (errResolve || errReject) {
          sendJson(res, 409, { errors: [{ message: errResolve ?? errReject }] });
          return;
        }
        const updated: MockOperation = {
          ...existing,
          ...patch,
          resolve: nextResolve,
          reject: nextReject,
        } as MockOperation;
        operations.set(opId, updated);
        sendJson(res, 200, { data: updated });
        return;
      }
      if (method === "DELETE") {
        for (const f of flows.values()) {
          if (f.operation === opId) {
            sendJson(res, 409, {
              errors: [{ message: `Operation ${opId} still referenced by flow.operation` }],
            });
            return;
          }
        }
        for (const other of operations.values()) {
          if (other.resolve === opId || other.reject === opId) {
            sendJson(res, 409, {
              errors: [{ message: `Operation ${opId} still referenced by ${other.id}` }],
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
    fields,
    presets,
    flows,
    operations,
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

function loadRunScriptFn(code: string): (data: Record<string, unknown>) => Promise<unknown> {
  const moduleObj: { exports: unknown } = { exports: {} };
  const context = vm.createContext({ module: moduleObj, exports: moduleObj.exports, Date, Error, Object, Array });
  vm.runInContext(code, context);
  if (typeof moduleObj.exports !== "function") {
    throw new Error("Extracted Run Script did not export a function");
  }
  return moduleObj.exports as (data: Record<string, unknown>) => Promise<unknown>;
}

function evaluateDirectusFilter(
  filter: Record<string, unknown>,
  row: Record<string, unknown>,
  templateVars: Record<string, unknown> = {}
): boolean {
  if ("_and" in filter) {
    const clauses = filter._and as Array<Record<string, unknown>>;
    return clauses.every((clause) => evaluateDirectusFilter(clause, row, templateVars));
  }
  if ("_or" in filter) {
    const clauses = filter._or as Array<Record<string, unknown>>;
    return clauses.some((clause) => evaluateDirectusFilter(clause, row, templateVars));
  }
  for (const [field, condObj] of Object.entries(filter)) {
    const val = row[field];
    const ops = condObj as Record<string, unknown>;
    for (const [op, rawExpected] of Object.entries(ops)) {
      const expected =
        typeof rawExpected === "string" && rawExpected in templateVars
          ? templateVars[rawExpected]
          : rawExpected;
      switch (op) {
        case "_in":
          if (!Array.isArray(expected) || !expected.includes(val)) return false;
          break;
        case "_eq":
          if (val !== expected) return false;
          break;
        case "_neq":
          if (expected === "") {
            throw new Error("Directus 10 rejects _neq with empty string; use _nempty");
          }
          // Semantyka SQL/Directus: NULL <> 'x' jest falsy (wymaga jawnego _or z _null: true).
          if (val === null || val === undefined || val === expected) return false;
          break;
        case "_null":
          if (expected === true && val !== null && val !== undefined) return false;
          break;
        case "_nnull":
          if (expected === true && (val === null || val === undefined)) return false;
          break;
        case "_nempty":
          if (expected === true && (val === null || val === undefined || val === "")) return false;
          break;
        default:
          throw new Error(`Unsupported operator in test evaluator: ${op}`);
      }
    }
  }
  return true;
}

function assertNoExecAfterConditionReject(server: MockDirectusServer): void {
  const opsById = server.operations;
  for (const flow of server.flows.values()) {
    const flowOps = [...opsById.values()].filter((op) => op.flow === flow.id);
    for (const op of flowOps) {
      if (op.type !== "condition" || !op.reject) continue;
      const stack: string[] = [op.reject];
      const visited = new Set<string>();
      while (stack.length > 0) {
        const curId = stack.pop()!;
        if (visited.has(curId)) continue;
        visited.add(curId);
        const curOp = opsById.get(curId);
        expect(curOp).toBeDefined();
        expect(
          curOp?.type,
          `Flow ${flow.name}: operacja exec ${curOp?.key} osiągalna po reject z condition ${op.key}`
        ).not.toBe("exec");
        if (curOp?.resolve) stack.push(curOp.resolve);
        if (curOp?.reject) stack.push(curOp.reject);
      }
    }
  }
}

function getByDotPath(obj: Record<string, unknown>, dotPath: string): unknown {
  let cur: unknown = obj;
  for (const seg of dotPath.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function containsErrorInstance(val: unknown, seen = new Set<unknown>()): boolean {
  if (val instanceof Error) return true;
  if (val === null || typeof val !== "object") return false;
  if (seen.has(val)) return false;
  seen.add(val);
  if (Array.isArray(val)) return val.some((el) => containsErrorInstance(el, seen));
  return Object.values(val as Record<string, unknown>).some((v) => containsErrorInstance(v, seen));
}

/**
 * Symuluje silnik Directus v10.13.4 (`flows.ts` + `applyOptionsData` + `condition` + `transform` + `exec`).
 * Wymusza znany bug v10.13.4: jeśli `exec` otrzyma w `keyedData` jakikolwiek obiekt `Error`
 * (np. `Joi.ValidationError` wrzucony przez `condition.reject`), rzuca błąd `isolated-vm ExternalCopy`.
 */
async function executeAutoPublishedAtFlow(
  server: MockDirectusServer,
  flowId: string,
  trigger: Record<string, unknown>,
  readArticles: (keys: unknown) => Array<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const flow = server.flows.get(flowId)!;
  const keyedData: Record<string, unknown> = {
    $trigger: trigger,
    $last: trigger,
    $accountability: { admin: true },
    $env: {},
  };

  let nextOpId: string | null = flow.operation;
  let lastStatus: "resolve" | "reject" = "resolve";

  while (nextOpId !== null) {
    const op = server.operations.get(nextOpId)!;
    if (op.type === "exec") {
      if (containsErrorInstance(keyedData)) {
        throw new Error(
          `Directus 10.13.4 isolated-vm ExternalCopy failure: exec ${op.key} received Error in keyedData`
        );
      }
      const fn = loadRunScriptFn(String(op.options.code));
      try {
        const res = await fn(structuredClone(keyedData));
        keyedData[op.key] = res;
        keyedData.$last = res;
        lastStatus = "resolve";
        nextOpId = op.resolve;
      } catch (err) {
        keyedData[op.key] = err;
        keyedData.$last = err;
        lastStatus = "reject";
        nextOpId = op.reject;
      }
      continue;
    }

    if (op.type === "condition") {
      const filter = op.options.filter as Record<string, Record<string, Record<string, unknown>>>;
      let matched = true;
      for (const [scopeKey, fieldRules] of Object.entries(filter)) {
        const scopeVal = keyedData[scopeKey] as Record<string, unknown> | undefined;
        for (const [fieldName, cond] of Object.entries(fieldRules)) {
          const actual = scopeVal?.[fieldName];
          if ("_eq" in cond && actual !== cond._eq) {
            matched = false;
          }
        }
      }
      if (matched) {
        keyedData[op.key] = null;
        keyedData.$last = null;
        lastStatus = "resolve";
        nextOpId = op.resolve;
      } else {
        const validationErrors = [new Error(`Condition ${op.key} failed`)];
        keyedData[op.key] = validationErrors;
        keyedData.$last = validationErrors;
        lastStatus = "reject";
        nextOpId = op.reject;
      }
      continue;
    }

    if (op.type === "item-read") {
      const filter = ((op.options.query as Record<string, unknown>).filter ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
      const rawIn = filter.id?._in;
      const keys =
        typeof rawIn === "string" && rawIn === "{{$trigger.keys}}"
          ? (trigger.keys as unknown)
          : rawIn;
      if (!Array.isArray(keys)) {
        throw new Error("item-read called without valid $trigger.keys array");
      }
      const rows = readArticles(keys);
      keyedData[op.key] = rows;
      keyedData.$last = rows;
      lastStatus = "resolve";
      nextOpId = op.resolve;
      continue;
    }

    if (op.type === "transform") {
      const rawJson = op.options.json;
      let resolved: unknown = rawJson;
      if (typeof rawJson === "string") {
        const m = rawJson.match(/^\{\{\s*([^}\s]+)\s*\}\}$/);
        if (m) {
          const val = getByDotPath(keyedData, m[1]!);
          if (val !== undefined) {
            resolved = val;
          }
        }
      }
      const result = typeof resolved === "string" ? JSON.parse(resolved) : resolved;
      keyedData[op.key] = result;
      keyedData.$last = result;
      lastStatus = "resolve";
      nextOpId = op.resolve;
      continue;
    }

    throw new Error(`Unsupported operation type in test runner: ${op.type}`);
  }

  if (lastStatus === "reject") {
    throw keyedData.$last;
  }

  return keyedData.$last as Record<string, unknown>;
}

function getOpsByKey(server: MockDirectusServer, flowId: string): Map<string, MockOperation> {
  const map = new Map<string, MockOperation>();
  for (const op of server.operations.values()) {
    if (op.flow === flowId) {
      map.set(op.key, op);
    }
  }
  return map;
}

let activeServer: MockDirectusServer | null = null;

afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
});

describe("configure-directus-ux.sh — składnia i walidacja CLI", () => {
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
      expect(res.stdout).toContain("--dry-run");
      assertNoSecretLeak(res);
    }
  });

  it("nieznana flaga lub błąd logowania 401 kończą z exit != 0 bez wycieku sekretów", async () => {
    const badFlag = await runScript(["--unknown"], { DIRECTUS_URL: "http://127.0.0.1:1" });
    expect(badFlag.code).not.toBe(0);
    expect(badFlag.stderr).toContain("FAIL:");
    assertNoSecretLeak(badFlag);

    activeServer = await startMockDirectus({ loginStatus: 401 });
    const badLogin = await runScript(["--dry-run"], { DIRECTUS_URL: activeServer.url });
    expect(badLogin.code).not.toBe(0);
    expect(badLogin.stderr).toContain("FAIL:");
    assertNoSecretLeak(badLogin);
  });
});

describe("configure-directus-ux.sh — --dry-run (ściśle read-only)", () => {
  it("wykonuje wyłącznie POST /auth/login i GET (zero mutacji, zero cache/clear)", async () => {
    activeServer = await startMockDirectus();
    const initialFieldsCount = activeServer.fields.size;
    const initialFlowsCount = activeServer.flows.size;
    const initialOpsCount = activeServer.operations.size;

    const res = await runScript(["--dry-run"], { DIRECTUS_URL: activeServer.url });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("OK (dry-run)");
    expect(res.stdout).toContain("dry-run create flow 'Kombain: auto published_at'");
    expect(res.stdout).toContain("dry-run create flow 'Opublikuj zaznaczone'");
    assertNoSecretLeak(res);

    const nonGet = activeServer.requests.filter((r) => r.method !== "GET");
    expect(nonGet).toHaveLength(1);
    expect(nonGet[0].method).toBe("POST");
    expect(nonGet[0].pathname).toBe("/auth/login");

    expect(activeServer.requests.some((r) => r.pathname === "/utils/cache/clear")).toBe(false);
    expect(activeServer.fields.size).toBe(initialFieldsCount);
    expect(activeServer.presets.size).toBe(0);
    expect(activeServer.flows.size).toBe(initialFlowsCount);
    expect(activeServer.operations.size).toBe(initialOpsCount);
  });
});

describe("configure-directus-ux.sh — apply na czystym mocku, idempotencja i kontrakty", () => {
  it("tworzy aliasy, source_url, presety, oba Flows, czyści cache, nie rusza pól fields.sh ani obcego Flow i jest idempotentny", async () => {
    activeServer = await startMockDirectus();
    const extMailBefore = structuredClone(activeServer.flows.get("flow-ext-mail"));
    const extMailOpBefore = structuredClone(activeServer.operations.get("op-ext-mail"));

    const first = await runScript([], { DIRECTUS_URL: activeServer.url });
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("cache cleared");
    expect(first.stdout).toContain("OK: skonfigurowano UX Directusa");
    assertNoSecretLeak(first);

    // 1. Aliasy group-detail (schema=null)
    for (const alias of ["grp_publication", "grp_content", "grp_ai", "grp_diagnostics"]) {
      const f = activeServer.fields.get(`articles.${alias}`);
      expect(f).toBeDefined();
      expect(f?.schema).toBeNull();
      expect(f?.meta?.interface).toBe("group-detail");
      expect((f?.meta?.options as Record<string, unknown>)?.start).toBe("open");
    }

    // 2. articles.source_url — manual create contract
    const sourceUrlField = activeServer.fields.get("articles.source_url");
    expect(sourceUrlField?.meta?.readonly).toBe(false);
    expect(sourceUrlField?.meta?.required).toBe(true);
    expect(sourceUrlField?.meta?.interface).toBe("input");
    expect(sourceUrlField?.meta?.group).toBe("grp_publication");
    expect(sourceUrlField?.meta?.sort).toBe(6);
    expect(sourceUrlField?.meta?.width).toBe("half");
    expect(String(sourceUrlField?.meta?.note ?? "")).toContain("unikalny");

    // 2a. SCHED-3: podpowiedź pod articles.published_at
    const publishedAtField = activeServer.fields.get("articles.published_at");
    expect(publishedAtField?.meta?.group).toBe("grp_publication");
    expect(publishedAtField?.meta?.sort).toBe(4);
    expect(publishedAtField?.meta?.width).toBe("half");
    const publishedAtNote = String(publishedAtField?.meta?.note ?? "");
    expect(publishedAtNote).toContain("Zaplanowany");
    expect(publishedAtNote).toContain("Opublikowany");
    expect(publishedAtNote).toContain("UTC");

    // 2b. MEDIA-4: articles.article_no (readonly w grp_publication) i articles.inline_media_meta (readonly w grp_diagnostics)
    const articleNoField = activeServer.fields.get("articles.article_no");
    expect(articleNoField?.meta?.group).toBe("grp_publication");
    expect(articleNoField?.meta?.sort).toBe(7);
    expect(articleNoField?.meta?.width).toBe("half");
    expect(articleNoField?.meta?.readonly).toBe(true);
    expect(String(articleNoField?.meta?.note ?? "")).toContain("Stały numer artykułu");
    expect(articleNoField?.meta?.translations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ language: "pl-PL", translation: "Numer artykułu (#)" }),
      ])
    );

    const inlineMediaMetaField = activeServer.fields.get("articles.inline_media_meta");
    expect(inlineMediaMetaField?.meta?.group).toBe("grp_diagnostics");
    expect(inlineMediaMetaField?.meta?.sort).toBe(3);
    expect(inlineMediaMetaField?.meta?.width).toBe("full");
    expect(inlineMediaMetaField?.meta?.readonly).toBe(true);
    expect(String(inlineMediaMetaField?.meta?.note ?? "")).toContain("audit trail");
    expect(String(inlineMediaMetaField?.meta?.note ?? "")).toContain("Public API");

    // 3. Pola mediów (MEDIA-1) w grp_content + brak TinyMCE na articles.text_content
    const mediaStatusField = activeServer.fields.get("articles.media_status");
    expect(mediaStatusField?.meta?.group).toBe("grp_content");
    expect(mediaStatusField?.meta?.sort).toBe(4);
    expect(mediaStatusField?.meta?.width).toBe("half");
    expect(mediaStatusField?.meta?.interface).toBe("select-dropdown");
    expect(mediaStatusField?.meta?.options).toMatchObject({
      allowOther: false,
      allowNone: true,
    });
    const mediaChoices = (
      (mediaStatusField?.meta?.options as Record<string, unknown>)?.choices as Array<{
        value: string;
      }>
    ).map((c) => c.value);
    expect(mediaChoices).toEqual(["pending_media", "ready", "ai", "default"]);

    const imageAttrField = activeServer.fields.get("articles.image_attribution");
    expect(imageAttrField?.meta?.group).toBe("grp_content");
    expect(imageAttrField?.meta?.sort).toBe(5);
    expect(imageAttrField?.meta?.width).toBe("half");
    expect(imageAttrField?.meta?.interface).toBe("input");
    expect(String(imageAttrField?.meta?.note ?? "")).toContain("okładk");

    const imageSourceField = activeServer.fields.get("articles.image_source_url");
    expect(imageSourceField?.meta?.group).toBe("grp_content");
    expect(imageSourceField?.meta?.sort).toBe(6);
    expect(imageSourceField?.meta?.width).toBe("full");
    expect(imageSourceField?.meta?.interface).toBe("input");
    expect(String(imageSourceField?.meta?.note ?? "")).toContain("audyt");

    const textContentField = activeServer.fields.get("articles.text_content");
    expect(textContentField?.meta?.group).toBe("grp_content");
    expect(textContentField?.meta?.sort).toBe(7);
    expect(textContentField?.meta?.width).toBe("full");
    expect(textContentField?.meta?.interface).not.toBe("input-rich-text-html");

    // 3b. 5 globalnych bookmarków (MEDIA-1 + SCHED-3)
    const presetsByBookmark = new Map(
      [...activeServer.presets.values()].map((p) => [p.bookmark, p])
    );
    expect([...presetsByBookmark.keys()].sort()).toEqual([
      "Czekające na zdjęcia",
      "Media gotowe do publikacji",
      "Szkice do sprawdzenia",
      "Tablica (Kanban)",
      "Zaplanowane do publikacji",
    ]);
    const scheduledPreset = presetsByBookmark.get("Zaplanowane do publikacji")!;
    expect(scheduledPreset.user).toBeNull();
    expect(scheduledPreset.role).toBeNull();
    expect(scheduledPreset.filter).toEqual({ status: { _eq: "scheduled" } });
    expect((scheduledPreset.layout_query as { tabular: { sort: string[] } }).tabular.sort).toEqual([
      "published_at",
    ]);
    const pendingPreset = presetsByBookmark.get("Czekające na zdjęcia")!;
    expect(pendingPreset.user).toBeNull();
    expect(pendingPreset.role).toBeNull();
    expect(pendingPreset.filter).toEqual({
      _and: [{ status: { _eq: "draft" } }, { media_status: { _eq: "pending_media" } }],
    });
    const readyPreset = presetsByBookmark.get("Media gotowe do publikacji")!;
    expect(readyPreset.user).toBeNull();
    expect(readyPreset.role).toBeNull();
    expect(readyPreset.filter).toEqual({
      _and: [{ status: { _eq: "draft" } }, { media_status: { _in: ["ready", "ai"] } }],
    });

    // 4. 7 pól zarządzanych przez configure-directus-fields.sh zachowują swoje interface/options/display/display_options
    for (const [key, baseMeta] of Object.entries(FIELDS_SH_BASE_META)) {
      const actualMeta = activeServer.fields.get(key)?.meta ?? {};
      for (const protectedKey of ["interface", "options", "display", "display_options"]) {
        if (protectedKey in baseMeta) {
          expect(actualMeta[protectedKey]).toEqual(baseMeta[protectedKey]);
        }
      }
    }

    // 5. Zewnętrzny Flow mailowy nietknięty
    expect(activeServer.flows.get("flow-ext-mail")).toEqual(extMailBefore);
    expect(activeServer.operations.get("op-ext-mail")).toEqual(extMailOpBefore);

    // 6. Flow: Kombain: auto published_at (items.create + items.update, 5-op drzewo bez exec po condition.reject)
    const autoFlows = [...activeServer.flows.values()].filter(
      (f) => f.name === "Kombain: auto published_at"
    );
    expect(autoFlows).toHaveLength(1);
    const autoFlow = autoFlows[0];
    expect(autoFlow.trigger).toBe("event");
    expect(autoFlow.status).toBe("active");
    expect(autoFlow.options).toEqual({
      type: "filter",
      scope: ["items.create", "items.update"],
      collections: ["articles"],
      return: "$last",
    });

    const autoOps = getOpsByKey(activeServer, autoFlow.id);
    expect([...autoOps.keys()].sort()).toEqual([
      "check_is_update",
      "existing_article",
      "prepare_event",
      "return_create_payload",
      "set_published_at",
    ]);

    const prepareOp = autoOps.get("prepare_event")!;
    const checkOp = autoOps.get("check_is_update")!;
    const existingOp = autoOps.get("existing_article")!;
    const updateOp = autoOps.get("set_published_at")!;
    const returnCreateOp = autoOps.get("return_create_payload")!;

    expect(autoFlow.operation).toBe(prepareOp.id);
    expect(prepareOp.type).toBe("exec");
    expect(prepareOp.resolve).toBe(checkOp.id);
    expect(prepareOp.reject).toBeNull();

    expect(checkOp.type).toBe("condition");
    expect(checkOp.options).toEqual({
      filter: {
        prepare_event: {
          is_update: { _eq: true },
        },
      },
    });
    expect(checkOp.resolve).toBe(existingOp.id);
    expect(checkOp.reject).toBe(returnCreateOp.id);

    expect(existingOp.type).toBe("item-read");
    expect(existingOp.options).toEqual({
      collection: "articles",
      permissions: "$full",
      query: {
        filter: { id: { _in: "{{$trigger.keys}}" } },
        fields: [
          "id",
          "status",
          "published_at",
          "slug",
          "category_id",
          "needs_human_check",
          "media_status",
        ],
      },
    });
    expect(existingOp.resolve).toBe(updateOp.id);
    expect(existingOp.reject).toBeNull();

    expect(updateOp.type).toBe("exec");
    expect(updateOp.resolve).toBeNull();
    expect(updateOp.reject).toBeNull();

    expect(returnCreateOp.type).toBe("transform");
    expect(returnCreateOp.options).toEqual({ json: "{{prepare_event.payload}}" });
    expect(returnCreateOp.resolve).toBeNull();
    expect(returnCreateOp.reject).toBeNull();

    // Twarda asercja Directus 10.13.4: żadna operacja exec nie jest osiągalna po condition.reject
    assertNoExecAfterConditionReject(activeServer);

    // 7. Flow: Opublikuj zaznaczone
    const bulkFlows = [...activeServer.flows.values()].filter(
      (f) => f.name === "Opublikuj zaznaczone"
    );
    expect(bulkFlows).toHaveLength(1);
    const bulkFlow = bulkFlows[0];
    expect(bulkFlow.trigger).toBe("manual");
    expect(bulkFlow.status).toBe("active");
    expect(bulkFlow.options.collections).toEqual(["articles"]);
    expect(bulkFlow.options.location).toBe("collection");
    expect(bulkFlow.options.requireConfirmation).toBe(true);
    expect(String(bulkFlow.options.confirmationDescription ?? "")).toContain("draft");
    expect(String(bulkFlow.options.confirmationDescription ?? "")).toContain("needs_human_check");

    const bulkOps = getOpsByKey(activeServer, bulkFlow.id);
    expect([...bulkOps.keys()].sort()).toEqual([
      "build_now",
      "publish_with_date",
      "publish_without_date",
    ]);
    const buildNowOp = bulkOps.get("build_now")!;
    const pubWithoutDateOp = bulkOps.get("publish_without_date")!;
    const pubWithDateOp = bulkOps.get("publish_with_date")!;

    expect(bulkFlow.operation).toBe(buildNowOp.id);
    expect(buildNowOp.resolve).toBe(pubWithoutDateOp.id);
    expect(pubWithoutDateOp.resolve).toBe(pubWithDateOp.id);
    expect(pubWithDateOp.resolve).toBeNull();

    const expectedCommonAnd = [
      { id: { _in: "{{$trigger.body.keys}}" } },
      { status: { _eq: "draft" } },
      { needs_human_check: { _eq: false } },
      {
        _or: [
          { media_status: { _null: true } },
          { media_status: { _neq: "pending_media" } },
        ],
      },
      { category_id: { _nnull: true } },
      { slug: { _nnull: true } },
      { slug: { _nempty: true } },
    ];
    expect(pubWithoutDateOp.options.query).toEqual({
      filter: { _and: [...expectedCommonAnd, { published_at: { _nnull: true } }] },
    });
    expect(pubWithoutDateOp.options.payload).toEqual({ status: "published" });

    expect(pubWithDateOp.options.query).toEqual({
      filter: { _and: [...expectedCommonAnd, { published_at: { _null: true } }] },
    });
    expect(pubWithDateOp.options.payload).toEqual({
      status: "published",
      published_at: "{{build_now.now}}",
    });

    // 8. Cache clear wywołany
    expect(
      activeServer.requests.some(
        (r) => r.method === "POST" && r.fullPath === "/utils/cache/clear?system=true"
      )
    ).toBe(true);

    // 9. Drugi przebieg — pełna idempotencja (zero nowych POST na flows/operations/presets/fields)
    const reqIdxBeforeSecond = activeServer.requests.length;
    const second = await runScript([], { DIRECTUS_URL: activeServer.url });
    expect(second.code).toBe(0);
    assertNoSecretLeak(second);

    const secondReqs = activeServer.requests.slice(reqIdxBeforeSecond);
    expect(secondReqs.some((r) => r.method === "POST" && r.pathname === "/flows")).toBe(false);
    expect(secondReqs.some((r) => r.method === "POST" && r.pathname === "/operations")).toBe(false);
    expect(secondReqs.some((r) => r.method === "POST" && r.pathname === "/presets")).toBe(false);
    expect(secondReqs.some((r) => r.method === "POST" && r.pathname === "/fields/articles")).toBe(
      false
    );
    expect(activeServer.flows.size).toBe(3); // ext mail + 2 ux flows
    expect(activeServer.operations.size).toBe(9); // 1 ext mail + 5 auto + 3 bulk
    expect(activeServer.presets.size).toBe(5); // 5 globalnych bookmarków bez duplikatów

    // 10. --dry-run po apply raportuje skip i robi wyłącznie login + GET
    const reqIdxBeforeDry = activeServer.requests.length;
    const dryAfter = await runScript(["--dry-run"], { DIRECTUS_URL: activeServer.url });
    expect(dryAfter.code).toBe(0);
    expect(dryAfter.stdout).toContain("dry-run skip flow 'Kombain: auto published_at'");
    expect(dryAfter.stdout).toContain("dry-run skip flow 'Opublikuj zaznaczone'");
    expect(dryAfter.stdout).not.toContain("dry-run create");
    expect(dryAfter.stdout).not.toContain("dry-run update");
    expect(dryAfter.stdout).not.toContain("dry-run delete");
    assertNoSecretLeak(dryAfter);

    const dryReqs = activeServer.requests.slice(reqIdxBeforeDry);
    expect(dryReqs.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.pathname}`)).toEqual(
      ["POST /auth/login"]
    );
  });

  it("fail-closed: brak kolumn mediów w niemigrowanym Directusie przerywa z czytelnym komunikatem o migracji", async () => {
    const unmigratedFields = defaultFields().filter(
      (f) =>
        !(
          f.collection === "articles" &&
          ["media_status", "image_attribution", "image_source_url"].includes(f.field)
        )
    );
    activeServer = await startMockDirectus({ initialFields: unmigratedFields });

    const res = await runScript(["--dry-run"], { DIRECTUS_URL: activeServer.url });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("migrate-media-workflow.sql");
    expect(res.stderr).toContain("articles.media_status");
    assertNoSecretLeak(res);
  });

  it("fail-closed MEDIA-4: brak kolumn z migrate-media-v2.sql lub schema:null przerywa bez PATCH", async () => {
    const withoutV2 = defaultFields().filter(
      (f) => !(f.collection === "articles" && ["article_no", "inline_media_meta"].includes(f.field))
    );
    activeServer = await startMockDirectus({ initialFields: withoutV2 });

    const missingRes = await runScript(["--dry-run"], { DIRECTUS_URL: activeServer.url });
    expect(missingRes.code).not.toBe(0);
    expect(missingRes.stderr).toContain("migrate-media-v2.sql");
    expect(missingRes.stderr).toContain("articles.article_no");
    assertNoSecretLeak(missingRes);

    await activeServer.close();
    activeServer = null;

    // Fantomowe pole (schema: null) na articles.inline_media_meta → twarda blokada przed PATCH
    const phantomFields = defaultFields().map((f) =>
      f.collection === "articles" && f.field === "inline_media_meta" ? { ...f, schema: null } : f
    );
    activeServer = await startMockDirectus({ initialFields: phantomFields });
    const phantomRes = await runScript([], { DIRECTUS_URL: activeServer.url });
    expect(phantomRes.code).not.toBe(0);
    expect(phantomRes.stderr).toContain("articles.inline_media_meta");
    expect(phantomRes.stderr).toContain("schema");
    expect(
      activeServer.requests.some(
        (r) => r.method === "PATCH" && r.pathname === "/fields/articles/inline_media_meta"
      )
    ).toBe(false);
    assertNoSecretLeak(phantomRes);
  });
});

describe("configure-directus-ux.sh — migracja ze starej 2-operacyjnej wersji VPS", () => {
  it("migruje czysto stary stan VPS (2-op auto published_at, stary Opublikuj zaznaczone, readonly source_url, orphan op) bez duplikatów i konfliktów FK/UNIQUE", async () => {
    const extMail = defaultExternalMailFlow();

    // Stan sprzed PUB-1 (dokładnie obecny VPS)
    const oldAutoFlow: MockFlow = {
      id: "flow-vps-auto",
      name: "Kombain: auto published_at",
      status: "active",
      icon: "event_available",
      accountability: "all",
      trigger: "event",
      options: {
        type: "filter",
        scope: ["items.update"],
        collections: ["articles"],
        return: "$last",
      },
      operation: "op-vps-existing",
    };
    const oldExistingOp: MockOperation = {
      id: "op-vps-existing",
      flow: "flow-vps-auto",
      name: "Odczytaj istniejący artykuł",
      key: "existing_article",
      type: "item-read",
      position_x: 19,
      position_y: 1,
      options: {
        collection: "articles",
        permissions: "$full",
        query: { filter: { id: { _in: "{{$trigger.keys}}" } }, fields: ["id", "published_at"] },
      },
      resolve: "op-vps-set",
      reject: "op-vps-orphan",
    };
    const oldSetOp: MockOperation = {
      id: "op-vps-set",
      flow: "flow-vps-auto",
      name: "Ustaw published_at",
      key: "set_published_at",
      type: "exec",
      position_x: 37,
      position_y: 1,
      options: { code: "module.exports = async (d) => d.$trigger.payload;" },
      resolve: null,
      reject: null,
    };
    const oldOrphanOp: MockOperation = {
      id: "op-vps-orphan",
      flow: "flow-vps-auto",
      name: "Stara nieużywana operacja",
      key: "legacy_unused",
      type: "log",
      position_x: 37,
      position_y: 19,
      options: {},
      resolve: null,
      reject: null,
    };

    const oldBulkFlow: MockFlow = {
      id: "flow-vps-bulk",
      name: "Opublikuj zaznaczone",
      status: "active",
      icon: "publish",
      accountability: "all",
      trigger: "manual",
      options: {
        collections: ["articles"],
        location: "both",
        requireConfirmation: true,
        confirmationDescription: "Stary opis",
      },
      operation: "op-vps-now",
    };
    const oldBuildNowOp: MockOperation = {
      id: "op-vps-now",
      flow: "flow-vps-bulk",
      name: "Wygeneruj znacznik czasu",
      key: "build_now",
      type: "exec",
      position_x: 19,
      position_y: 1,
      options: { code: "module.exports = async () => ({ nowIso: new Date().toISOString() });" },
      resolve: "op-vps-pub-with",
      reject: null,
    };
    const oldPubWithOp: MockOperation = {
      id: "op-vps-pub-with",
      flow: "flow-vps-bulk",
      name: "Opublikuj z istniejącą datą",
      key: "publish_with_date",
      type: "item-update",
      position_x: 37,
      position_y: 1,
      options: { collection: "articles", query: {}, payload: { status: "published" } },
      resolve: "op-vps-pub-without",
      reject: null,
    };
    const oldPubWithoutOp: MockOperation = {
      id: "op-vps-pub-without",
      flow: "flow-vps-bulk",
      name: "Opublikuj bez daty publikacji",
      key: "publish_without_date",
      type: "item-update",
      position_x: 55,
      position_y: 1,
      options: { collection: "articles", query: {}, payload: { status: "published" } },
      resolve: null,
      reject: null,
    };

    const initialFields = defaultFields({
      "articles.source_url": {
        group: "grp_publication",
        sort: 6,
        width: "half",
        readonly: true,
        required: false,
        interface: null,
      },
    });

    activeServer = await startMockDirectus({
      initialFields,
      initialFlows: [extMail.flow, oldAutoFlow, oldBulkFlow],
      initialOperations: [
        extMail.op,
        oldExistingOp,
        oldSetOp,
        oldOrphanOp,
        oldBuildNowOp,
        oldPubWithOp,
        oldPubWithoutOp,
      ],
    });

    const extMailBefore = structuredClone(extMail.flow);
    const extMailOpBefore = structuredClone(extMail.op);

    // Dry-run przed migracją pokazuje planowane create/update/delete bez mutacji
    const dryRes = await runScript(["--dry-run"], { DIRECTUS_URL: activeServer.url });
    expect(dryRes.code).toBe(0);
    expect(dryRes.stdout).toContain("dry-run update articles.source_url");
    expect(dryRes.stdout).toContain("dry-run create op 'Kombain: auto published_at'.prepare_event");
    expect(dryRes.stdout).toContain("dry-run create op 'Kombain: auto published_at'.check_is_update");
    expect(dryRes.stdout).toContain(
      "dry-run create op 'Kombain: auto published_at'.return_create_payload"
    );
    expect(dryRes.stdout).toContain(
      "dry-run delete orphan op 'Kombain: auto published_at'.legacy_unused"
    );
    assertNoSecretLeak(dryRes);

    // Właściwa migracja
    const applyRes = await runScript([], { DIRECTUS_URL: activeServer.url });
    expect(applyRes.code).toBe(0);
    expect(applyRes.stdout).toContain(
      "ok   delete orphan op 'Kombain: auto published_at'.legacy_unused"
    );
    assertNoSecretLeak(applyRes);

    // Zachowano te same flow ID i zaktualizowano w miejscu bez duplikatów
    expect(activeServer.flows.size).toBe(3);
    const migratedAuto = activeServer.flows.get("flow-vps-auto")!;
    expect(migratedAuto.options).toEqual({
      type: "filter",
      scope: ["items.create", "items.update"],
      collections: ["articles"],
      return: "$last",
    });

    const autoOps = getOpsByKey(activeServer, "flow-vps-auto");
    expect([...autoOps.keys()].sort()).toEqual([
      "check_is_update",
      "existing_article",
      "prepare_event",
      "return_create_payload",
      "set_published_at",
    ]);
    // Zaktualizowano istniejące ID operacji + usunięto osieroconą
    expect(autoOps.get("existing_article")?.id).toBe("op-vps-existing");
    expect(autoOps.get("set_published_at")?.id).toBe("op-vps-set");
    expect(activeServer.operations.has("op-vps-orphan")).toBe(false);
    // Poprawne linki drzewa
    const prepareOp = autoOps.get("prepare_event")!;
    const checkOp = autoOps.get("check_is_update")!;
    const returnCreateOp = autoOps.get("return_create_payload")!;
    expect(migratedAuto.operation).toBe(prepareOp.id);
    expect(prepareOp.resolve).toBe(checkOp.id);
    expect(prepareOp.reject).toBeNull();
    expect(checkOp.resolve).toBe("op-vps-existing");
    expect(checkOp.reject).toBe(returnCreateOp.id);
    expect(autoOps.get("existing_article")?.resolve).toBe("op-vps-set");
    expect(autoOps.get("existing_article")?.reject).toBeNull();
    expect(returnCreateOp.type).toBe("transform");
    expect(returnCreateOp.resolve).toBeNull();
    expect(returnCreateOp.reject).toBeNull();

    // Twarda asercja Directus 10.13.4: brak exec po condition.reject po migracji
    assertNoExecAfterConditionReject(activeServer);

    // Opublikuj zaznaczone zaktualizowane z odwróconą kolejnością operacji bez kolizji UNIQUE
    const migratedBulk = activeServer.flows.get("flow-vps-bulk")!;
    expect(migratedBulk.options.location).toBe("collection");
    const bulkOps = getOpsByKey(activeServer, "flow-vps-bulk");
    expect(migratedBulk.operation).toBe("op-vps-now");
    expect(bulkOps.get("build_now")?.resolve).toBe("op-vps-pub-without");
    expect(bulkOps.get("publish_without_date")?.resolve).toBe("op-vps-pub-with");
    expect(bulkOps.get("publish_with_date")?.resolve).toBeNull();

    // articles.source_url zaktualizowane z readonly=true na readonly=false, required=true, interface="input"
    const sourceUrl = activeServer.fields.get("articles.source_url")!;
    expect(sourceUrl.meta?.readonly).toBe(false);
    expect(sourceUrl.meta?.required).toBe(true);
    expect(sourceUrl.meta?.interface).toBe("input");

    // Zewnętrzny Flow nietknięty
    expect(activeServer.flows.get("flow-ext-mail")).toEqual(extMailBefore);
    expect(activeServer.operations.get("op-ext-mail")).toEqual(extMailOpBefore);
  });
});

describe("configure-directus-ux.sh — testy jednostkowe kodu Run Script i filtrów Opublikuj zaznaczone", () => {
  let runPrepare: (data: Record<string, unknown>) => Promise<Record<string, unknown>>;
  let runUpdate: (data: Record<string, unknown>) => Promise<Record<string, unknown>>;
  let runBuildNow: (data: Record<string, unknown>) => Promise<Record<string, unknown>>;
  let autoFlowId = "";
  let pubWithoutDateFilter: Record<string, unknown>;
  let pubWithDateFilter: Record<string, unknown>;
  let pubWithoutDatePayload: Record<string, unknown>;
  let pubWithDatePayload: Record<string, unknown>;
  let suiteServer: MockDirectusServer | null = null;

  beforeAll(async () => {
    suiteServer = await startMockDirectus();
    const res = await runScript([], { DIRECTUS_URL: suiteServer.url });
    expect(res.code).toBe(0);

    const autoFlow = [...suiteServer.flows.values()].find(
      (f) => f.name === "Kombain: auto published_at"
    )!;
    autoFlowId = autoFlow.id;
    const bulkFlow = [...suiteServer.flows.values()].find(
      (f) => f.name === "Opublikuj zaznaczone"
    )!;
    const autoOps = getOpsByKey(suiteServer, autoFlow.id);
    const bulkOps = getOpsByKey(suiteServer, bulkFlow.id);

    runPrepare = loadRunScriptFn(
      String(autoOps.get("prepare_event")!.options.code)
    ) as (data: Record<string, unknown>) => Promise<Record<string, unknown>>;
    runUpdate = loadRunScriptFn(String(autoOps.get("set_published_at")!.options.code)) as (
      data: Record<string, unknown>
    ) => Promise<Record<string, unknown>>;
    runBuildNow = loadRunScriptFn(String(bulkOps.get("build_now")!.options.code)) as (
      data: Record<string, unknown>
    ) => Promise<Record<string, unknown>>;

    const pubWithoutDateOp = bulkOps.get("publish_without_date")!;
    const pubWithDateOp = bulkOps.get("publish_with_date")!;

    pubWithoutDateFilter = (pubWithoutDateOp.options.query as Record<string, unknown>)
      .filter as Record<string, unknown>;
    pubWithDateFilter = (pubWithDateOp.options.query as Record<string, unknown>).filter as Record<
      string,
      unknown
    >;
    pubWithoutDatePayload = pubWithoutDateOp.options.payload as Record<string, unknown>;
    pubWithDatePayload = pubWithDateOp.options.payload as Record<string, unknown>;
  });

  afterAll(async () => {
    if (suiteServer) {
      await suiteServer.close();
      suiteServer = null;
    }
  });

  it("build_now zwraca obiekt { now } z poprawnym znacznikiem ISO-8601", async () => {
    const out = await runBuildNow({});
    expect(typeof out.now).toBe("string");
    expect(Number.isNaN(Date.parse(String(out.now)))).toBe(false);
  });

  it("pełna ścieżka items.create (prepare_event -> check_is_update [reject] -> transform return_create_payload): bez isolated-vm po condition.reject i z pełną walidacją", async () => {
    // Bezpośredni test prepare_event dla update: zwraca { is_update: true }
    const prepUpdate = await runPrepare({
      $trigger: { event: "articles.items.update", keys: ["art-1"], payload: { status: "published" } },
    });
    expect(prepUpdate).toEqual({ is_update: true });

    const failIfItemReadCalled = () => {
      throw new Error("existing_article nie może zostać wywołane dla items.create");
    };

    // Sukces E2E: published z slugiem i category_id bez published_at → dostaje ISO published_at przez transform
    const createdPub = await executeAutoPublishedAtFlow(
      suiteServer!,
      autoFlowId,
      {
        event: "articles.items.create",
        collection: "articles",
        payload: {
          status: "published",
          title: "Nowy artykuł",
          slug: "nowy-artykul",
          category_id: "cat-uuid-1",
          source_url: "manual://nowy-artykul",
        },
      },
      failIfItemReadCalled
    );
    expect(createdPub.slug).toBe("nowy-artykul");
    expect(createdPub.source_url).toBe("manual://nowy-artykul");
    expect(typeof createdPub.published_at).toBe("string");
    expect(Number.isNaN(Date.parse(String(createdPub.published_at)))).toBe(false);

    // Sukces E2E: published z podaną ręcznie datą → zachowuje ją
    const explicitDate = "2026-10-10T08:00:00.000Z";
    const createdExplicit = await executeAutoPublishedAtFlow(
      suiteServer!,
      autoFlowId,
      {
        event: "articles.items.create",
        collection: "articles",
        payload: {
          status: "published",
          slug: "nowy-artykul-2",
          category_id: { id: "cat-uuid-1" },
          published_at: explicitDate,
        },
      },
      failIfItemReadCalled
    );
    expect(createdExplicit.published_at).toBe(explicitDate);

    // Blokada E2E: brak lub pusty slug przy published
    for (const badSlug of [undefined, null, "", "   "]) {
      await expect(
        executeAutoPublishedAtFlow(
          suiteServer!,
          autoFlowId,
          {
            event: "articles.items.create",
            collection: "articles",
            payload: {
              status: "published",
              slug: badSlug,
              category_id: "cat-uuid-1",
            },
          },
          failIfItemReadCalled
        )
      ).rejects.toThrow(/slug/i);
    }

    // Blokada E2E: brak lub puste category_id przy published
    for (const badCat of [undefined, null, "", "   ", { id: "" }]) {
      await expect(
        executeAutoPublishedAtFlow(
          suiteServer!,
          autoFlowId,
          {
            event: "articles.items.create",
            collection: "articles",
            payload: {
              status: "published",
              slug: "poprawny-slug",
              category_id: badCat,
            },
          },
          failIfItemReadCalled
        )
      ).rejects.toThrow(/category_id/i);
    }

    // Przepuszczenie E2E: draft i rejected (nawet bez sluga/kategorii i z przyszłą datą) zwracają nietknięty payload bez błędu isolated-vm
    const futureIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const pastIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    for (const status of ["draft", "rejected"]) {
      const payload = {
        status,
        title: "Roboczy",
        source_url: `manual://${status}`,
        published_at: futureIso,
      };
      const out = await executeAutoPublishedAtFlow(
        suiteServer!,
        autoFlowId,
        { event: "articles.items.create", collection: "articles", payload },
        failIfItemReadCalled
      );
      expect(out).toEqual(payload);
    }

    // SCHED-3: published z przyszłą datą → blokada
    await expect(
      executeAutoPublishedAtFlow(
        suiteServer!,
        autoFlowId,
        {
          event: "articles.items.create",
          collection: "articles",
          payload: {
            status: "published",
            slug: "przyszly-pub",
            category_id: "cat-uuid-1",
            published_at: futureIso,
          },
        },
        failIfItemReadCalled
      )
    ).rejects.toThrow(/Zaplanowany/);

    // SCHED-3: published z przeszłą datą → przechodzi i nie nadpisuje daty
    const createdPastPub = await executeAutoPublishedAtFlow(
      suiteServer!,
      autoFlowId,
      {
        event: "articles.items.create",
        collection: "articles",
        payload: {
          status: "published",
          slug: "przeszly-pub",
          category_id: "cat-uuid-1",
          published_at: pastIso,
        },
      },
      failIfItemReadCalled
    );
    expect(createdPastPub.published_at).toBe(pastIso);

    // SCHED-3: scheduled bez daty, z przeszłą lub nieprawidłową datą → blokada
    for (const badDate of [undefined, null, "", "   ", pastIso, "nie-data"]) {
      await expect(
        executeAutoPublishedAtFlow(
          suiteServer!,
          autoFlowId,
          {
            event: "articles.items.create",
            collection: "articles",
            payload: {
              status: "scheduled",
              slug: "zaplanowany",
              category_id: "cat-uuid-1",
              needs_human_check: false,
              media_status: "ready",
              published_at: badDate,
            },
          },
          failIfItemReadCalled
        )
      ).rejects.toThrow(/published_at/i);
    }

    // SCHED-3: scheduled z przyszłą datą, ale niekompletny → blokada
    for (const badPatch of [
      { slug: "" },
      { category_id: null },
      { needs_human_check: true },
      { media_status: "pending_media" },
    ]) {
      await expect(
        executeAutoPublishedAtFlow(
          suiteServer!,
          autoFlowId,
          {
            event: "articles.items.create",
            collection: "articles",
            payload: {
              status: "scheduled",
              slug: "zaplanowany-ok",
              category_id: "cat-uuid-1",
              needs_human_check: false,
              media_status: "ready",
              published_at: futureIso,
              ...badPatch,
            },
          },
          failIfItemReadCalled
        )
      ).rejects.toThrow();
    }

    // SCHED-3: scheduled z przyszłą datą i kompletem → przechodzi bez nadpisywania daty
    const createdScheduled = await executeAutoPublishedAtFlow(
      suiteServer!,
      autoFlowId,
      {
        event: "articles.items.create",
        collection: "articles",
        payload: {
          status: "scheduled",
          slug: "zaplanowany-ok",
          category_id: "cat-uuid-1",
          needs_human_check: false,
          media_status: "ai",
          published_at: futureIso,
        },
      },
      failIfItemReadCalled
    );
    expect(createdScheduled.published_at).toBe(futureIso);
    expect(createdScheduled.status).toBe("scheduled");
  });

  it("pełna ścieżka items.update (prepare_event -> check_is_update [resolve] -> existing_article -> set_published_at) oraz pełna macierz scenariuszy update", async () => {
    // 0. Pełny przebieg E2E przez wszystkie 4 węzły gałęzi update (czyste keyedData bez obiektów Error)
    const e2eUpdated = await executeAutoPublishedAtFlow(
      suiteServer!,
      autoFlowId,
      {
        event: "articles.items.update",
        collection: "articles",
        keys: ["art-e2e"],
        payload: { status: "published" },
      },
      (keys) => {
        expect(keys).toEqual(["art-e2e"]);
        return [
          {
            id: "art-e2e",
            status: "draft",
            published_at: null,
            slug: "e2e-slug",
            category_id: "cat-1",
          },
        ];
      }
    );
    expect(e2eUpdated.status).toBe("published");
    expect(typeof e2eUpdated.published_at).toBe("string");

    // 1. Draft → Published (1 rekord, ma slug i category_id w DB, brak published_at) → ustawia published_at
    const pubFromDraft = await runUpdate({
      $trigger: { event: "articles.items.update", keys: ["art-1"], payload: { status: "published" } },
      existing_article: [
        {
          id: "art-1",
          status: "draft",
          published_at: null,
          slug: "istniejacy-slug",
          category_id: "cat-1",
        },
      ],
    });
    expect(typeof pubFromDraft.published_at).toBe("string");
    expect(Number.isNaN(Date.parse(String(pubFromDraft.published_at)))).toBe(false);

    // 2. Draft → Published z brakującym slugiem w DB, ale podanym w payloadzie → sukces
    const pubWithPayloadSlug = await runUpdate({
      $trigger: {
        event: "articles.items.update",
        keys: ["art-2"],
        payload: { status: "published", slug: "uzupelniony-slug", category_id: "cat-2" },
      },
      existing_article: [
        { id: "art-2", status: "draft", published_at: null, slug: null, category_id: null },
      ],
    });
    expect(pubWithPayloadSlug.slug).toBe("uzupelniony-slug");
    expect(typeof pubWithPayloadSlug.published_at).toBe("string");

    // 3. Draft → Published bez sluga w DB i payloadzie → blokada
    await expect(
      runUpdate({
        $trigger: { event: "articles.items.update", keys: ["art-3"], payload: { status: "published" } },
        existing_article: [
          { id: "art-3", status: "draft", published_at: null, slug: "  ", category_id: "cat-1" },
        ],
      })
    ).rejects.toThrow(/slug/i);

    // 4. Draft → Published bez category_id w DB i payloadzie → blokada
    await expect(
      runUpdate({
        $trigger: { event: "articles.items.update", keys: ["art-4"], payload: { status: "published" } },
        existing_article: [
          { id: "art-4", status: "draft", published_at: null, slug: "ok-slug", category_id: null },
        ],
      })
    ).rejects.toThrow(/category_id/i);

    // 5. Zachowanie istniejącego published_at (nie nadpisuje!)
    const keepExistingDate = await runUpdate({
      $trigger: { event: "articles.items.update", keys: ["art-5"], payload: { status: "published" } },
      existing_article: [
        {
          id: "art-5",
          status: "draft",
          published_at: "2026-09-01T12:00:00.000Z",
          slug: "ok-slug",
          category_id: "cat-1",
        },
      ],
    });
    expect(keepExistingDate).toEqual({ status: "published" });
    expect(keepExistingDate.published_at).toBeUndefined();

    // 6. Zachowanie ręcznie podanej daty w payloadzie
    const manualDate = "2026-09-15T10:30:00.000Z";
    const keepManualDate = await runUpdate({
      $trigger: {
        event: "articles.items.update",
        keys: ["art-6"],
        payload: { status: "published", published_at: manualDate },
      },
      existing_article: [
        { id: "art-6", status: "draft", published_at: null, slug: "ok-slug", category_id: "cat-1" },
      ],
    });
    expect(keepManualDate.published_at).toBe(manualDate);

    // 7. Zwykła edycja tytułu już opublikowanego artykułu (bez sluga/kategorii w payloadzie) → przechodzi czysto
    const editTitleOnPublished = await runUpdate({
      $trigger: {
        event: "articles.items.update",
        keys: ["art-7"],
        payload: { title: "Poprawiony tytuł" },
      },
      existing_article: [
        {
          id: "art-7",
          status: "published",
          published_at: "2026-09-01T12:00:00.000Z",
          slug: "ok-slug",
          category_id: "cat-1",
        },
      ],
    });
    expect(editTitleOnPublished).toEqual({ title: "Poprawiony tytuł" });

    // 8. Jawne wyzerowanie sluga na już opublikowanym artykule (bez zmiany statusu) → blokada
    await expect(
      runUpdate({
        $trigger: { event: "articles.items.update", keys: ["art-8"], payload: { slug: "" } },
        existing_article: [
          {
            id: "art-8",
            status: "published",
            published_at: "2026-09-01T12:00:00.000Z",
            slug: "ok-slug",
            category_id: "cat-1",
          },
        ],
      })
    ).rejects.toThrow(/slug/i);

    // 9. Jawne wyzerowanie category_id na już opublikowanym artykule → blokada
    await expect(
      runUpdate({
        $trigger: { event: "articles.items.update", keys: ["art-9"], payload: { category_id: null } },
        existing_article: [
          {
            id: "art-9",
            status: "published",
            published_at: "2026-09-01T12:00:00.000Z",
            slug: "ok-slug",
            category_id: "cat-1",
          },
        ],
      })
    ).rejects.toThrow(/category_id/i);

    // 10. Cofnięcie opublikowanego artykułu do draft wraz z wyzerowaniem sluga → przechodzi
    const demoteToDraft = await runUpdate({
      $trigger: {
        event: "articles.items.update",
        keys: ["art-10"],
        payload: { status: "draft", slug: null },
      },
      existing_article: [
        {
          id: "art-10",
          status: "published",
          published_at: "2026-09-01T12:00:00.000Z",
          slug: "ok-slug",
          category_id: "cat-1",
        },
      ],
    });
    expect(demoteToDraft).toEqual({ status: "draft", slug: null });

    // 11. Batch update (2 poprawne rekordy) → przechodzi, ale NIE nadpisuje/nie ustawia published_at
    const batchOk = await runUpdate({
      $trigger: {
        event: "articles.items.update",
        keys: ["art-11", "art-12"],
        payload: { status: "published" },
      },
      existing_article: [
        { id: "art-11", status: "draft", published_at: null, slug: "slug-11", category_id: "cat-1" },
        {
          id: "art-12",
          status: "draft",
          published_at: "2026-08-01T00:00:00.000Z",
          slug: "slug-12",
          category_id: "cat-2",
        },
      ],
    });
    expect(batchOk).toEqual({ status: "published" });
    expect(batchOk.published_at).toBeUndefined();

    // 12. Batch update, gdzie jeden z rekordów nie ma sluga → blokada
    await expect(
      runUpdate({
        $trigger: {
          event: "articles.items.update",
          keys: ["art-11", "art-13"],
          payload: { status: "published" },
        },
        existing_article: [
          { id: "art-11", status: "draft", published_at: null, slug: "slug-11", category_id: "cat-1" },
          { id: "art-13", status: "draft", published_at: null, slug: null, category_id: "cat-1" },
        ],
      })
    ).rejects.toThrow(/slug/i);

    // 13. Zwykły zapis draft / rejected → zwraca nietknięty payload
    const draftEdit = await runUpdate({
      $trigger: {
        event: "articles.items.update",
        keys: ["art-14"],
        payload: { status: "rejected", rejection_reason: "Duplikat", category_id: null },
      },
      existing_article: [
        { id: "art-14", status: "draft", published_at: null, slug: null, category_id: "cat-1" },
      ],
    });
    expect(draftEdit).toEqual({
      status: "rejected",
      rejection_reason: "Duplikat",
      category_id: null,
    });

    // 14. SCHED-3: published z przyszłą datą w payloadzie → blokada
    const futureIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const pastIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    await expect(
      runUpdate({
        $trigger: {
          event: "articles.items.update",
          keys: ["art-15"],
          payload: { status: "published", published_at: futureIso },
        },
        existing_article: [
          {
            id: "art-15",
            status: "draft",
            published_at: null,
            slug: "ok-slug",
            category_id: "cat-1",
            needs_human_check: false,
            media_status: "ready",
          },
        ],
      })
    ).rejects.toThrow(/Zaplanowany/);

    // 15. SCHED-3: promocja scheduled z przyszłą datą → blokada bez wyczyszczenia daty
    await expect(
      runUpdate({
        $trigger: {
          event: "articles.items.update",
          keys: ["art-16"],
          payload: { status: "published" },
        },
        existing_article: [
          {
            id: "art-16",
            status: "scheduled",
            published_at: futureIso,
            slug: "ok-slug",
            category_id: "cat-1",
            needs_human_check: false,
            media_status: "ready",
          },
        ],
      })
    ).rejects.toThrow(/Zaplanowany/);

    // 16. SCHED-3: promocja scheduled z wyczyszczeniem daty → przechodzi i uzupełnia now
    const promotedCleared = await runUpdate({
      $trigger: {
        event: "articles.items.update",
        keys: ["art-16b"],
        payload: { status: "published", published_at: null },
      },
      existing_article: [
        {
          id: "art-16b",
          status: "scheduled",
          published_at: futureIso,
          slug: "ok-slug",
          category_id: "cat-1",
          needs_human_check: false,
          media_status: "ready",
        },
      ],
    });
    expect(promotedCleared.status).toBe("published");
    expect(typeof promotedCleared.published_at).toBe("string");
    expect(Date.parse(String(promotedCleared.published_at))).toBeLessThanOrEqual(Date.now() + 1000);

    // 17. SCHED-3: promocja scheduled z datą już wymagalną (przeszłą) → przechodzi bez nadpisania daty
    const promotedDue = await runUpdate({
      $trigger: {
        event: "articles.items.update",
        keys: ["art-17"],
        payload: { status: "published" },
      },
      existing_article: [
        {
          id: "art-17",
          status: "scheduled",
          published_at: pastIso,
          slug: "ok-slug",
          category_id: "cat-1",
          needs_human_check: false,
          media_status: "ready",
        },
      ],
    });
    expect(promotedDue).toEqual({ status: "published" });

    // 18. SCHED-3: zmiana published_at na przyszłą datę na już published → blokada
    await expect(
      runUpdate({
        $trigger: {
          event: "articles.items.update",
          keys: ["art-18"],
          payload: { published_at: futureIso },
        },
        existing_article: [
          {
            id: "art-18",
            status: "published",
            published_at: pastIso,
            slug: "ok-slug",
            category_id: "cat-1",
            needs_human_check: false,
            media_status: "ready",
          },
        ],
      })
    ).rejects.toThrow(/Zaplanowany/);

    // 19. SCHED-3: draft → scheduled z przyszłą datą i kompletem → przechodzi bez nadpisywania daty
    const scheduledOk = await runUpdate({
      $trigger: {
        event: "articles.items.update",
        keys: ["art-19"],
        payload: { status: "scheduled", published_at: futureIso },
      },
      existing_article: [
        {
          id: "art-19",
          status: "draft",
          published_at: null,
          slug: "ok-slug",
          category_id: "cat-1",
          needs_human_check: false,
          media_status: "ready",
        },
      ],
    });
    expect(scheduledOk).toEqual({ status: "scheduled", published_at: futureIso });

    // 20. SCHED-3: draft → scheduled bez daty, z przeszłą datą lub niekompletny → blokada
    for (const [payload, rowOverride] of [
      [{ status: "scheduled" }, {}],
      [{ status: "scheduled", published_at: pastIso }, {}],
      [{ status: "scheduled", published_at: futureIso }, { slug: " " }],
      [{ status: "scheduled", published_at: futureIso }, { category_id: null }],
      [{ status: "scheduled", published_at: futureIso }, { needs_human_check: true }],
      [{ status: "scheduled", published_at: futureIso }, { media_status: "pending_media" }],
    ] as Array<[Record<string, unknown>, Record<string, unknown>]>) {
      await expect(
        runUpdate({
          $trigger: { event: "articles.items.update", keys: ["art-20"], payload },
          existing_article: [
            {
              id: "art-20",
              status: "draft",
              published_at: null,
              slug: "ok-slug",
              category_id: "cat-1",
              needs_human_check: false,
              media_status: "ready",
              ...rowOverride,
            },
          ],
        })
      ).rejects.toThrow();
    }

    // 21. SCHED-3: edycja samego tytułu na już scheduled (nawet z datą tuż przed cronem/przeszłą) → przechodzi
    const editTitleScheduled = await runUpdate({
      $trigger: {
        event: "articles.items.update",
        keys: ["art-21"],
        payload: { title: "Poprawiony tytuł tuż przed publikacją" },
      },
      existing_article: [
        {
          id: "art-21",
          status: "scheduled",
          published_at: pastIso,
          slug: "ok-slug",
          category_id: "cat-1",
          needs_human_check: false,
          media_status: "ready",
        },
      ],
    });
    expect(editTitleScheduled).toEqual({ title: "Poprawiony tytuł tuż przed publikacją" });

    // 22. SCHED-3: zmiana published_at na przeszłą albo psucie kompletności na już scheduled → blokada
    for (const badPayload of [
      { published_at: pastIso },
      { slug: "" },
      { category_id: null },
      { needs_human_check: true },
      { media_status: "pending_media" },
    ]) {
      await expect(
        runUpdate({
          $trigger: { event: "articles.items.update", keys: ["art-22"], payload: badPayload },
          existing_article: [
            {
              id: "art-22",
              status: "scheduled",
              published_at: futureIso,
              slug: "ok-slug",
              category_id: "cat-1",
              needs_human_check: false,
              media_status: "ready",
            },
          ],
        })
      ).rejects.toThrow();
    }

    // 23. SCHED-3: cofnięcie scheduled → draft z wyczyszczeniem daty → przechodzi
    const unscheduled = await runUpdate({
      $trigger: {
        event: "articles.items.update",
        keys: ["art-23"],
        payload: { status: "draft", published_at: null },
      },
      existing_article: [
        {
          id: "art-23",
          status: "scheduled",
          published_at: futureIso,
          slug: "ok-slug",
          category_id: "cat-1",
          needs_human_check: false,
          media_status: "ready",
        },
      ],
    });
    expect(unscheduled).toEqual({ status: "draft", published_at: null });

    // 24. SCHED-3: batch update na scheduled (1 zły rekord → blokada; oba dobre → sukces)
    await expect(
      runUpdate({
        $trigger: {
          event: "articles.items.update",
          keys: ["art-24a", "art-24b"],
          payload: { status: "scheduled", published_at: futureIso },
        },
        existing_article: [
          {
            id: "art-24a",
            status: "draft",
            published_at: null,
            slug: "ok-1",
            category_id: "cat-1",
            needs_human_check: false,
            media_status: "ready",
          },
          {
            id: "art-24b",
            status: "draft",
            published_at: null,
            slug: "ok-2",
            category_id: "cat-1",
            needs_human_check: true,
            media_status: "ready",
          },
        ],
      })
    ).rejects.toThrow(/needs_human_check/i);
  });

  it("Opublikuj zaznaczone: filtry publikują wyłącznie poprawne szkice draft, blokują pending_media i nie psują historycznych (media_status=null)", async () => {
    const { now } = await runBuildNow({});
    const nowIso = String(now);

    const rows = [
      {
        id: "draft-ok-no-date",
        status: "draft",
        needs_human_check: false,
        media_status: null,
        category_id: "cat-1",
        slug: "ok-1",
        published_at: null,
      },
      {
        id: "draft-ok-with-date",
        status: "draft",
        needs_human_check: false,
        media_status: "ready",
        category_id: "cat-1",
        slug: "ok-2",
        published_at: "2026-07-01T10:00:00.000Z",
      },
      {
        id: "draft-ok-ai",
        status: "draft",
        needs_human_check: false,
        media_status: "ai",
        category_id: "cat-1",
        slug: "ok-ai",
        published_at: null,
      },
      {
        id: "draft-ok-default",
        status: "draft",
        needs_human_check: false,
        media_status: "default",
        category_id: "cat-1",
        slug: "ok-default",
        published_at: null,
      },
      {
        id: "draft-pending-media-no-date",
        status: "draft",
        needs_human_check: false,
        media_status: "pending_media",
        category_id: "cat-1",
        slug: "pending-1",
        published_at: null,
      },
      {
        id: "draft-pending-media-with-date",
        status: "draft",
        needs_human_check: false,
        media_status: "pending_media",
        category_id: "cat-1",
        slug: "pending-2",
        published_at: "2026-07-05T10:00:00.000Z",
      },
      {
        id: "draft-human-check",
        status: "draft",
        needs_human_check: true,
        media_status: "ready",
        category_id: "cat-1",
        slug: "check-me",
        published_at: null,
      },
      {
        id: "draft-null-slug",
        status: "draft",
        needs_human_check: false,
        media_status: null,
        category_id: "cat-1",
        slug: null,
        published_at: null,
      },
      {
        id: "draft-empty-slug",
        status: "draft",
        needs_human_check: false,
        media_status: null,
        category_id: "cat-1",
        slug: "",
        published_at: null,
      },
      {
        id: "draft-no-category",
        status: "draft",
        needs_human_check: false,
        media_status: null,
        category_id: null,
        slug: "no-cat",
        published_at: null,
      },
      {
        id: "already-published",
        status: "published",
        needs_human_check: false,
        media_status: "ready",
        category_id: "cat-1",
        slug: "already-live",
        published_at: "2026-06-01T09:00:00.000Z",
      },
      {
        id: "rejected-article",
        status: "rejected",
        needs_human_check: false,
        media_status: null,
        category_id: "cat-1",
        slug: "rejected-one",
        published_at: null,
      },
      {
        id: "scheduled-article",
        status: "scheduled",
        needs_human_check: false,
        media_status: "ready",
        category_id: "cat-1",
        slug: "scheduled-one",
        published_at: "2027-01-15T10:00:00.000Z",
      },
      {
        id: "unselected-valid-draft",
        status: "draft",
        needs_human_check: false,
        media_status: "ready",
        category_id: "cat-1",
        slug: "not-selected",
        published_at: null,
      },
    ];

    const selectedKeys = rows.filter((r) => r.id !== "unselected-valid-draft").map((r) => r.id);
    const vars = { "{{$trigger.body.keys}}": selectedKeys };

    // Krok 1: publish_without_date (szkice z istniejącym published_at → tylko status=published)
    for (const row of rows) {
      if (evaluateDirectusFilter(pubWithoutDateFilter, row, vars)) {
        Object.assign(row, pubWithoutDatePayload);
      }
    }
    // Krok 2: publish_with_date (szkice bez published_at → status=published + published_at=now)
    for (const row of rows) {
      if (evaluateDirectusFilter(pubWithDateFilter, row, vars)) {
        const resolvedPayload = {
          ...pubWithDatePayload,
          published_at:
            pubWithDatePayload.published_at === "{{build_now.now}}"
              ? nowIso
              : pubWithDatePayload.published_at,
        };
        Object.assign(row, resolvedPayload);
      }
    }

    const byId = new Map(rows.map((r) => [r.id, r]));

    // Opublikowane wyłącznie poprawne zaznaczone szkice (media_status null/ready/ai/default)
    expect(byId.get("draft-ok-no-date")).toMatchObject({
      status: "published",
      published_at: nowIso,
    });
    expect(byId.get("draft-ok-with-date")).toMatchObject({
      status: "published",
      published_at: "2026-07-01T10:00:00.000Z",
    });
    expect(byId.get("draft-ok-ai")).toMatchObject({
      status: "published",
      published_at: nowIso,
    });
    expect(byId.get("draft-ok-default")).toMatchObject({
      status: "published",
      published_at: nowIso,
    });

    // Szkice pending_media zablokowane (z datą i bez daty)
    expect(byId.get("draft-pending-media-no-date")).toMatchObject({
      status: "draft",
      published_at: null,
    });
    expect(byId.get("draft-pending-media-with-date")).toMatchObject({
      status: "draft",
      published_at: "2026-07-05T10:00:00.000Z",
    });

    // Pozostałe pozostały całkowicie nietknięte
    expect(byId.get("draft-human-check")).toMatchObject({ status: "draft", published_at: null });
    expect(byId.get("draft-null-slug")).toMatchObject({ status: "draft", published_at: null });
    expect(byId.get("draft-empty-slug")).toMatchObject({ status: "draft", published_at: null });
    expect(byId.get("draft-no-category")).toMatchObject({ status: "draft", published_at: null });
    expect(byId.get("already-published")).toMatchObject({
      status: "published",
      published_at: "2026-06-01T09:00:00.000Z",
    });
    expect(byId.get("rejected-article")).toMatchObject({ status: "rejected", published_at: null });
    expect(byId.get("scheduled-article")).toMatchObject({
      status: "scheduled",
      published_at: "2027-01-15T10:00:00.000Z",
    });
    expect(byId.get("unselected-valid-draft")).toMatchObject({
      status: "draft",
      published_at: null,
    });
  });

  it("bookmarki MEDIA-1 i SCHED-3: filtry precyzyjnie rozdzielają zakładki mediów i „Zaplanowane do publikacji”", () => {
    const presetsByBookmark = new Map(
      [...suiteServer!.presets.values()].map((p) => [p.bookmark, p])
    );
    const pendingFilter = presetsByBookmark.get("Czekające na zdjęcia")!.filter!;
    const readyFilter = presetsByBookmark.get("Media gotowe do publikacji")!.filter!;
    const scheduledFilter = presetsByBookmark.get("Zaplanowane do publikacji")!.filter!;

    const sample = [
      { id: "d-pending", status: "draft", media_status: "pending_media" },
      { id: "d-ready", status: "draft", media_status: "ready" },
      { id: "d-ai", status: "draft", media_status: "ai" },
      { id: "d-default", status: "draft", media_status: "default" },
      { id: "d-null", status: "draft", media_status: null },
      { id: "p-pending", status: "published", media_status: "pending_media" },
      { id: "p-ready", status: "published", media_status: "ready" },
      { id: "s-ready", status: "scheduled", media_status: "ready" },
      { id: "s-ai", status: "scheduled", media_status: "ai" },
    ];

    expect(sample.filter((r) => evaluateDirectusFilter(pendingFilter, r)).map((r) => r.id)).toEqual(
      ["d-pending"]
    );
    expect(sample.filter((r) => evaluateDirectusFilter(readyFilter, r)).map((r) => r.id)).toEqual([
      "d-ready",
      "d-ai",
    ]);
    expect(
      sample.filter((r) => evaluateDirectusFilter(scheduledFilter, r)).map((r) => r.id)
    ).toEqual(["s-ready", "s-ai"]);
  });
});
