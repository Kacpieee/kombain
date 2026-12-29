import { execFile, spawn } from "node:child_process";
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
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

const SCRIPT_PATH = path.resolve(__dirname, "publish-scheduled-cron.sh");
const tempDirs: string[] = [];

interface TestHarness {
  baseDir: string;
  rootDir: string;
  binDir: string;
  dockerLogPath: string;
  lockFile: string;
  scheduleFile: string;
}

function createHarness(): TestHarness {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "kombain-publish-scheduled-test-"));
  tempDirs.push(baseDir);

  const rootDir = path.join(baseDir, "repo");
  const deployDir = path.join(rootDir, "deploy");
  const binDir = path.join(baseDir, "bin");
  mkdirSync(deployDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const dockerLogPath = path.join(baseDir, "docker-calls.jsonl");
  const lockFile = path.join(baseDir, "publish-scheduled.lock");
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

  return {
    baseDir,
    rootDir,
    binDir,
    dockerLogPath,
    lockFile,
    scheduleFile: path.join(deployDir, "schedule.env"),
  };
}

function readJsonl<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => JSON.parse(line) as T);
}

async function runWrapper(
  harness: TestHarness,
  extraEnv: Record<string, string | undefined> = {}
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    PATH: `${harness.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: harness.rootDir,
    KOMBAIN_DIR: harness.rootDir,
    DOCKER_LOG_PATH: harness.dockerLogPath,
    PUBLISH_SCHEDULED_LOCK_FILE: harness.lockFile,
  };
  for (const [key, val] of Object.entries(extraEnv)) {
    if (val === undefined) delete env[key];
    else env[key] = val;
  }

  try {
    const { stdout, stderr } = await execFileAsync("bash", [SCRIPT_PATH], { env });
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

describe("publish-scheduled-cron.sh", () => {
  it("jest wykonywalny, przechodzi bash -n i zawiera flock + timeout 120 + publish-scheduled", async () => {
    accessSync(SCRIPT_PATH, fsConstants.X_OK);
    await expect(execFileAsync("bash", ["-n", SCRIPT_PATH])).resolves.toBeDefined();

    const content = readFileSync(SCRIPT_PATH, "utf8");
    expect(content).toContain("/tmp/kombain-publish-scheduled.lock");
    expect(content).toContain("flock -n");
    expect(content).toContain("timeout 120");
    expect(content).toContain("docker compose -f deploy/worker.compose.yml run --rm worker bun src/cli.ts publish-scheduled");
    expect(content).not.toMatch(/^\s*(source|\.|eval)\s+/m);
  });

  it("uruchamia publish-scheduled mimo SCHEDULE_ENABLED=false w deploy/schedule.env", async () => {
    const harness = createHarness();
    writeFileSync(harness.scheduleFile, "SCHEDULE_ENABLED=false\n", "utf8");

    const result = await runWrapper(harness);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");

    const dockerCalls = readJsonl<string[]>(harness.dockerLogPath);
    expect(dockerCalls).toEqual([
      [
        "compose",
        "-f",
        "deploy/worker.compose.yml",
        "run",
        "--rm",
        "worker",
        "bun",
        "src/cli.ts",
        "publish-scheduled",
      ],
    ]);
  });

  it("nie blokuje się, gdy deploy/schedule.env jest nieparsowalny", async () => {
    const harness = createHarness();
    writeFileSync(harness.scheduleFile, "INVALID LINE WITHOUT EQUALS\n", "utf8");

    const result = await runWrapper(harness);
    expect(result.exitCode).toBe(0);
    expect(readJsonl<string[]>(harness.dockerLogPath)).toHaveLength(1);
  });

  it("przekazuje kod wyjścia dockera / timeoutu (np. 124)", async () => {
    const harness = createHarness();

    const result = await runWrapper(harness, { MOCK_DOCKER_EXIT_CODE: "124" });
    expect(result.exitCode).toBe(124);
  });

  it("flock -n pomija nakładające się uruchomienie bez wywołania docker", async () => {
    const harness = createHarness();

    const holder = spawn("flock", [harness.lockFile, "sleep", "5"], { stdio: "ignore" });
    await new Promise((resolve) => setTimeout(resolve, 150));

    try {
      const result = await runWrapper(harness);
      expect(result.exitCode).not.toBe(0);
      expect(readJsonl<string[]>(harness.dockerLogPath)).toHaveLength(0);
    } finally {
      holder.kill("SIGTERM");
      await new Promise((resolve) => holder.once("close", resolve));
    }
  });
});
