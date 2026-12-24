import { execFile } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(__dirname, "../..");
const WORKER_CRON_SCRIPT = path.resolve(__dirname, "worker-cron.sh");
const RELEASE_WORKER_SCRIPT = path.resolve(__dirname, "release-worker.sh");
const GITIGNORE_PATH = path.resolve(REPO_ROOT, ".gitignore");

const tempDirs: string[] = [];

interface TestHarness {
  rootDir: string;
  binDir: string;
  dockerLogPath: string;
  curlLogPath: string;
  scheduleFile: string;
  workerEnvFile: string;
}

function createHarness(options: { mockCurl?: boolean } = {}): TestHarness {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "kombain-worker-cron-test-"));
  tempDirs.push(baseDir);

  const rootDir = path.join(baseDir, "repo");
  const deployDir = path.join(rootDir, "deploy");
  const binDir = path.join(baseDir, "bin");
  mkdirSync(deployDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const dockerLogPath = path.join(baseDir, "docker-calls.jsonl");
  const curlLogPath = path.join(baseDir, "curl-calls.jsonl");

  const mockDockerPath = path.join(binDir, "docker");
  writeFileSync(
    mockDockerPath,
    `#!/usr/bin/env bash
python3 - "$DOCKER_LOG_PATH" "$@" <<'PY'
import json, sys
log_path = sys.argv[1]
args = sys.argv[2:]
with open(log_path, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")
PY
exit "\${MOCK_DOCKER_EXIT_CODE:-0}"
`,
    "utf8"
  );
  chmodSync(mockDockerPath, 0o755);

  if (options.mockCurl !== false) {
    const mockCurlPath = path.join(binDir, "curl");
    writeFileSync(
      mockCurlPath,
      `#!/usr/bin/env bash
python3 -c '
import json, sys
log_path = sys.argv[1]
args = sys.argv[2:]
stdin_data = sys.stdin.read()
with open(log_path, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": args, "stdin": stdin_data}) + "\\n")
' "$CURL_LOG_PATH" "$@"
exit 0
`,
      "utf8"
    );
    chmodSync(mockCurlPath, 0o755);
  }

  return {
    rootDir,
    binDir,
    dockerLogPath,
    curlLogPath,
    scheduleFile: path.join(deployDir, "schedule.env"),
    workerEnvFile: path.join(deployDir, "worker.env"),
  };
}

function readJsonl<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => JSON.parse(line) as T);
}

async function runWorkerCron(
  harness: TestHarness,
  extraEnv: Record<string, string | undefined> = {}
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    PATH: `${harness.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: harness.rootDir,
    KOMBAIN_DIR: harness.rootDir,
    DOCKER_LOG_PATH: harness.dockerLogPath,
    CURL_LOG_PATH: harness.curlLogPath,
  };
  for (const [key, val] of Object.entries(extraEnv)) {
    if (val === undefined) {
      delete env[key];
    } else {
      env[key] = val;
    }
  }

  try {
    const { stdout, stderr } = await execFileAsync("bash", [WORKER_CRON_SCRIPT], { env });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("worker-cron.sh i release-worker.sh — statyczne kontrakty", () => {
  it("oba skrypty przechodzą bash -n i są wykonywalne", async () => {
    accessSync(WORKER_CRON_SCRIPT, fsConstants.X_OK);
    accessSync(RELEASE_WORKER_SCRIPT, fsConstants.X_OK);

    await expect(execFileAsync("bash", ["-n", WORKER_CRON_SCRIPT])).resolves.toBeDefined();
    await expect(execFileAsync("bash", ["-n", RELEASE_WORKER_SCRIPT])).resolves.toBeDefined();
  });

  it("worker-cron.sh nie używa source / . / eval do parsowania plików env", () => {
    const content = readFileSync(WORKER_CRON_SCRIPT, "utf8");
    const nonCommentLines = content
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));

    for (const line of nonCommentLines) {
      expect(line).not.toMatch(/(^|[;&|]\s*)(source|\.)\s+/);
      expect(line).not.toMatch(/(^|[;&|]\s*)eval\s+/);
    }
  });

  it("release-worker.sh wyklucza deploy/schedule.env, a .gitignore zawiera deploy/schedule.env", () => {
    const releaseScript = readFileSync(RELEASE_WORKER_SCRIPT, "utf8");
    expect(releaseScript).toMatch(/--exclude=['"]deploy\/schedule\.env\*?['"]/);

    const gitignoreLines = readFileSync(GITIGNORE_PATH, "utf8")
      .split("\n")
      .map((line) => line.trim());
    expect(gitignoreLines).toContain("deploy/schedule.env");
  });
});

describe("worker-cron.sh — obsługa deploy/schedule.env", () => {
  it("brak schedule.env → uruchamia docker z --trigger cron --notify-mode auto --json bez -e MAX_PUBLISHED_*", async () => {
    const harness = createHarness();

    const result = await runWorkerCron(harness);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");

    const dockerCalls = readJsonl<string[]>(harness.dockerLogPath);
    expect(dockerCalls).toHaveLength(1);
    expect(dockerCalls[0]).toEqual([
      "compose",
      "-f",
      "deploy/worker.compose.yml",
      "run",
      "--rm",
      "worker",
      "bun",
      "src/cli.ts",
      "run",
      "--trigger",
      "cron",
      "--notify-mode",
      "auto",
      "--json",
    ]);
    expect(dockerCalls[0]).not.toContain("-e");
    expect(dockerCalls[0]).not.toContain("--limit");
    expect(readJsonl(harness.curlLogPath)).toHaveLength(0);
  });

  it("SCHEDULE_ENABLED=false → exit 0, JSONL cron_skipped, zero wywołań docker i curl", async () => {
    const harness = createHarness();
    writeFileSync(harness.scheduleFile, "# wyłączony harmonogram\nSCHEDULE_ENABLED=false\n", "utf8");

    const result = await runWorkerCron(harness);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");

    const lines = result.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      event: "cron_skipped",
      reason: "schedule_disabled",
    });

    expect(readJsonl(harness.dockerLogPath)).toHaveLength(0);
    expect(readJsonl(harness.curlLogPath)).toHaveLength(0);
  });

  it("poprawny schedule.env z komentarzami i pustymi liniami przekazuje parametry do docker (obsługuje też SCHEDULE_ENV_FILE)", async () => {
    const harness = createHarness();
    const customSchedule = path.join(harness.rootDir, "custom-schedule.env");
    writeFileSync(
      customSchedule,
      [
        "# Komentarz na górze",
        "",
        "   # Komentarz z wcięciem",
        "SCHEDULE_ENABLED=true\r",
        "MAX_PUBLISHED_PER_RUN=1",
        "",
        "MAX_PUBLISHED_PER_DAY=2",
        "NOTIFY_MODE=webhook",
      ].join("\n"),
      "utf8"
    );

    const result = await runWorkerCron(harness, { SCHEDULE_ENV_FILE: customSchedule });
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");

    const dockerCalls = readJsonl<string[]>(harness.dockerLogPath);
    expect(dockerCalls).toHaveLength(1);
    expect(dockerCalls[0]).toEqual([
      "compose",
      "-f",
      "deploy/worker.compose.yml",
      "run",
      "--rm",
      "-e",
      "MAX_PUBLISHED_PER_RUN=1",
      "-e",
      "MAX_PUBLISHED_PER_DAY=2",
      "worker",
      "bun",
      "src/cli.ts",
      "run",
      "--trigger",
      "cron",
      "--notify-mode",
      "webhook",
      "--json",
      "--limit",
      "1",
    ]);
  });

  it("częściowy schedule.env (tylko MAX_PUBLISHED_PER_DAY=3) nie nadpisuje MAX_PUBLISHED_PER_RUN", async () => {
    const harness = createHarness();
    writeFileSync(harness.scheduleFile, "MAX_PUBLISHED_PER_DAY=3\nNOTIFY_MODE=both\n", "utf8");

    const result = await runWorkerCron(harness);
    expect(result.exitCode).toBe(0);

    const dockerCalls = readJsonl<string[]>(harness.dockerLogPath);
    expect(dockerCalls).toHaveLength(1);
    expect(dockerCalls[0]).toEqual([
      "compose",
      "-f",
      "deploy/worker.compose.yml",
      "run",
      "--rm",
      "-e",
      "MAX_PUBLISHED_PER_DAY=3",
      "worker",
      "bun",
      "src/cli.ts",
      "run",
      "--trigger",
      "cron",
      "--notify-mode",
      "both",
      "--json",
    ]);
  });

  it.each([
    ["MAX_PUBLISHED_PER_RUN powyżej 2", "MAX_PUBLISHED_PER_RUN=3\n"],
    ["MAX_PUBLISHED_PER_RUN=0", "MAX_PUBLISHED_PER_RUN=0\n"],
    ["MAX_PUBLISHED_PER_DAY powyżej 3", "MAX_PUBLISHED_PER_DAY=4\n"],
    ["MAX_PUBLISHED_PER_DAY=0", "MAX_PUBLISHED_PER_DAY=0\n"],
    ["nieznany klucz", "UNKNOWN_KEY=1\n"],
    ["próba wstrzyknięcia sekretu/obcego klucza", "GEMINI_API_KEY=not-allowed\n"],
    ["nieznany NOTIFY_MODE", "NOTIFY_MODE=sms\n"],
    ["nieprawidłowy SCHEDULE_ENABLED", "SCHEDULE_ENABLED=yes\n"],
    ["brak znaku =", "INVALID_LINE_WITHOUT_EQUALS\n"],
    ["wartość w cudzysłowach", 'MAX_PUBLISHED_PER_RUN="1"\n'],
    ["wartość w apostrofach", "NOTIFY_MODE='auto'\n"],
    ["komentarz inline w wartości", "MAX_PUBLISHED_PER_RUN=1 # inline\n"],
    ["export przed kluczem", "export SCHEDULE_ENABLED=true\n"],
  ])("fail-closed dla nieprawidłowego schedule.env: %s", async (_label, content) => {
    const harness = createHarness();
    writeFileSync(harness.scheduleFile, content, "utf8");

    const result = await runWorkerCron(harness);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("ERROR:");
    expect(readJsonl(harness.dockerLogPath)).toHaveLength(0);
    expect(readJsonl(harness.curlLogPath)).toHaveLength(0);
  });

  it("blokuje próby command injection ($(...), backticks, klucz $(...)) bez wykonania powłoki i bez wywołania docker", async () => {
    const harness = createHarness();
    const marker1 = path.join(harness.rootDir, "pwned-dollar");
    const marker2 = path.join(harness.rootDir, "pwned-backtick");
    const marker3 = path.join(harness.rootDir, "pwned-key");

    const payloads = [
      `MAX_PUBLISHED_PER_RUN=$(touch "${marker1}")\n`,
      `MAX_PUBLISHED_PER_RUN=\`touch "${marker2}"\`\n`,
      `$(touch "${marker3}")=1\n`,
    ];

    for (const payload of payloads) {
      writeFileSync(harness.scheduleFile, payload, "utf8");
      const result = await runWorkerCron(harness);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("ERROR:");
    }

    expect(existsSync(marker1)).toBe(false);
    expect(existsSync(marker2)).toBe(false);
    expect(existsSync(marker3)).toBe(false);
    expect(readJsonl(harness.dockerLogPath)).toHaveLength(0);
  });
});

describe("worker-cron.sh — timeout 124 i bezpieczeństwo sekretów", () => {
  it("przy kodzie 124 wysyła Telegram timeout + healthchecks /fail bez przekazywania sekretów w argv ani logach", async () => {
    const harness = createHarness();
    const mockToken = "123456:MOCK_TELEGRAM_SECRET_TOKEN";
    const mockChatId = "987654321";
    const mockHcUrl = "https://hc-ping.test/mock-secret-uuid";

    writeFileSync(
      harness.workerEnvFile,
      [
        `TELEGRAM_BOT_TOKEN=${mockToken}`,
        `TELEGRAM_CHAT_ID=${mockChatId}`,
        `HEALTHCHECKS_PING_URL=${mockHcUrl}/`,
      ].join("\n") + "\n",
      "utf8"
    );

    const result = await runWorkerCron(harness, { MOCK_DOCKER_EXIT_CODE: "124" });
    expect(result.exitCode).toBe(124);
    expect(result.stdout).not.toContain(mockToken);
    expect(result.stderr).not.toContain(mockToken);
    expect(result.stdout).not.toContain(mockHcUrl);
    expect(result.stderr).not.toContain(mockHcUrl);

    const curlCalls = readJsonl<{ argv: string[]; stdin: string }>(harness.curlLogPath);
    expect(curlCalls).toHaveLength(2);

    for (const call of curlCalls) {
      const joinedArgv = call.argv.join(" ");
      expect(joinedArgv).toContain("-K");
      expect(joinedArgv).not.toContain(mockToken);
      expect(joinedArgv).not.toContain(mockChatId);
      expect(joinedArgv).not.toContain(mockHcUrl);
    }

    expect(curlCalls[0]!.stdin).toContain(`https://api.telegram.org/bot${mockToken}/sendMessage`);
    expect(curlCalls[0]!.stdin).toContain(`chat_id=${mockChatId}`);
    expect(curlCalls[0]!.stdin).toContain("worker timeout po 30 min");

    expect(curlCalls[1]!.stdin).toContain(`${mockHcUrl}/fail`);
  });

  it("prawdziwy curl -K - poprawnie wysyła /fail do lokalnego serwera HTTP przy timeoucie 124", async () => {
    const harness = createHarness({ mockCurl: false });
    const receivedPaths: string[] = [];

    const server = http.createServer((req, res) => {
      receivedPaths.push(req.url ?? "");
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("OK");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      writeFileSync(
        harness.workerEnvFile,
        `HEALTHCHECKS_PING_URL=http://127.0.0.1:${port}/hc-check-123/\n`,
        "utf8"
      );

      const result = await runWorkerCron(harness, { MOCK_DOCKER_EXIT_CODE: "124" });
      expect(result.exitCode).toBe(124);
      expect(receivedPaths).toEqual(["/hc-check-123/fail"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
