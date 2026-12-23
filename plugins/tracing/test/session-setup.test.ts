import { createHmac } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getConfig } from "../src/config.js";
import { dispatch } from "../src/emit.js";
import { makeTraceId, makeSpanId } from "../src/ids.js";
import { copyFixture, failed, ScriptedExporter, testConfig } from "./helpers.js";

const attempt = "a".repeat(32), config = testConfig(), session = "sess-abc", turn = "turn-1";
let file: string, dir: string;
const hook = (hook_event_name: string) => ({
  hook_event_name, session_id: session, turn_id: turn, transcript_path: file, prompt: "list the files",
});
const receipt = () => readFile(join(dir, attempt + ".receipt"), "utf8");
const state = (sessionId?: string) => ({
  client: "codex", attempt, host: config.hostUrl, project: "p", phase: "waiting_for_turn",
  session: sessionId, armedAt: 1, expiresAt: Date.now() + 10000,
  binding: createHmac("sha256", config.apiKey!).update(["codex", attempt, config.hostUrl, "p"].join("\0")).digest("hex"),
});
const deps = { getGit: async () => ({}), exporter: () => new ScriptedExporter() };

beforeEach(async () => {
  file = await copyFixture();
  vi.stubEnv("HOME", dirname(file));
  dir = join(dirname(file), ".config", "traceroot", "session-setup");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "codex.json"), JSON.stringify(state(session)));
});
afterEach(() => vi.unstubAllEnvs());

it("only records the bound root after delivery, including a retry after a failed export", async () => {
  await dispatch(hook("UserPromptSubmit"), config, deps);
  await dispatch(hook("Stop"), config, { ...deps, exporter: () => new ScriptedExporter(() => failed("retry")) }).catch(() => {});
  await expect(receipt()).rejects.toThrow();
  await dispatch(hook("Stop"), config, deps);
  const raw = await receipt();
  expect(JSON.parse(raw)).toMatchObject({ attempt, client: "codex", session, turn, trace: makeTraceId(session, turn), root: makeSpanId(turn + ":root") });
  expect(raw).not.toContain(config.apiKey);
  expect(raw).not.toContain("list the files");
  expect((await stat(join(dir, attempt + ".receipt"))).mode & 0o777).toBe(0o600);
  await dispatch(hook("Stop"), config, deps);
  expect(await receipt()).toBe(raw);
});

it("excludes a sibling, child, stale destination, expired attempt and old turn", async () => {
  const submit = hook("UserPromptSubmit");
  await dispatch({ ...submit, session_id: "other" }, config, deps);
  await dispatch({ ...submit, agent_id: "child" }, config, deps);
  await dispatch(submit, { ...config, apiKey: "different" }, deps);
  await writeFile(join(dir, "codex.json"), JSON.stringify({ ...state(session), expiresAt: 1 }));
  await dispatch(submit, config, deps);
  await expect(stat(join(dir, attempt + ".turn"))).rejects.toThrow();
  await writeFile(join(dir, "codex.json"), JSON.stringify({ ...state(session), armedAt: Date.now() }));
  await dispatch(submit, config, deps);
  await dispatch(hook("Stop"), config, deps);
  await expect(receipt()).rejects.toThrow();
});

it("requires an exact, one-use marker outside the original chat", async () => {
  await writeFile(join(dir, "codex.json"), JSON.stringify(state()));
  const submit = hook("UserPromptSubmit");
  await dispatch(submit, config, deps);
  await expect(stat(join(dir, attempt + ".turn"))).rejects.toThrow();
  const verified = { ...submit, prompt: "traceroot-verify-" + attempt };
  await dispatch(verified, config, deps);
  await dispatch({ ...verified, session_id: "sibling" }, config, deps);
  await dispatch(hook("Stop"), config, deps);
  expect(JSON.parse(await receipt()).session).toBe(session);
});

it("holds a new key inactive until read-back and rejects a subsequent host override", async () => {
  vi.stubEnv("TRACEROOT_CODEX_API_KEY", "preview-key");
  vi.stubEnv("TRACE_TO_TRACEROOT", "true");
  vi.stubEnv("TRACEROOT_CODEX_HOST_URL", "https://example.org");
  const tag = createHmac("sha256", "preview-key").update("traceroot:session:destination").digest("hex");
  const pin = join(dir, tag + ".host");
  await writeFile(pin, "");
  expect((await getConfig()).enabled).toBe(false);
  await writeFile(pin, "https://example.org");
  expect((await getConfig()).enabled).toBe(true);
  vi.stubEnv("TRACEROOT_CODEX_HOST_URL", "https://other.invalid");
  expect((await getConfig()).enabled).toBe(false);
  vi.stubEnv("TRACEROOT_CODEX_API_KEY", "manual");
  expect((await getConfig()).enabled).toBe(true);
});
