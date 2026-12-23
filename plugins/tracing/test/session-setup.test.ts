import { createHmac } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pendingOf } from "./lock-helpers.js";
import { getConfig } from "../src/config.js";
import { dispatch, drain } from "../src/emit.js";
import { makeTraceId, makeSpanId } from "../src/ids.js";
import { copyFixture, failed, OK, ScriptedExporter, testConfig } from "./helpers.js";

const attempt = "a".repeat(32), config = testConfig(), session = "sess-abc", turn = "turn-1";
let file: string, dir: string, completed: string;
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
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-23T23:21:33.050Z"));
  file = await copyFixture();
  completed = await readFile(file, "utf8");
  await writeFile(file, completed.split("\n").slice(0, 2).join("\n"));
  vi.stubEnv("HOME", dirname(file));
  dir = join(dirname(file), ".config", "traceroot", "session-setup");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "codex.json"), JSON.stringify(state(session)));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it("only records the bound root after delivery, including a retry after a failed export", async () => {
  await dispatch(hook("UserPromptSubmit"), config, deps);
  await writeFile(file, completed);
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
  await writeFile(file, completed);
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
  await writeFile(file, completed.replace("list the files", verified.prompt));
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

it("checks the capture boundary again on export when the rollout only arrives after submit", async () => {
  await writeFile(file, "");
  await writeFile(join(dir, "codex.json"), JSON.stringify({ ...state(session), armedAt: Date.now() }));
  await dispatch(hook("UserPromptSubmit"), config, deps);
  await writeFile(file, completed);
  const result = await dispatch(hook("Stop"), config, deps);
  expect(result.emitted).toBe(0);
  await expect(receipt()).rejects.toThrow();
});

async function installVerifier(status: string, original = true) {
  const a = state(original ? session : undefined);
  const node = process.execPath, bin = join(dir, "status.mjs"), credentials = join(dir, "login");
  const signature = createHmac("sha256", config.apiKey!)
    .update(["verify-v2", a.binding, a.session ?? "", a.armedAt, a.expiresAt, node, bin, credentials].join("\0"))
    .digest("hex");
  const verifier = { node, bin, credentials, signature };
  await writeFile(join(dir, "codex.json"), JSON.stringify({ ...a, verifier }));
  await writeFile(bin, `
    import { appendFileSync } from "node:fs";
    if (process.env.PATH || process.env.NODE_OPTIONS) process.exit(2);
    appendFileSync(new URL("calls", import.meta.url), process.argv.slice(2).join(" ")+"\\n");
    console.log(JSON.stringify({ status: "${status}", attempt: "${attempt}", trace_url: "https://example.org/traces/exact" }));
  `);
  return { ...a, verifier };
}

it.each(["verified", "mismatch", "expired"])("checks the first completed export once and never leaks a link on %s", async status => {
  await installVerifier(status);
  await dispatch(hook("UserPromptSubmit"), config, deps);
  await writeFile(file, completed.split("\n").slice(0, 8).join("\n"));
  await dispatch(hook("PostToolUse"), config, deps);
  await expect(receipt()).rejects.toThrow();
  await writeFile(file, completed);
  const result = await dispatch(hook("Stop"), config, deps);
  if (status === "verified") expect(result.output).toMatchObject({ systemMessage: expect.stringContaining("traces/exact") });
  else expect(result.output).toBeUndefined();
  expect((await dispatch(hook("Stop"), config, deps)).output).toBeUndefined();
  const calls = (await readFile(join(dir, "calls"), "utf8")).trim().split("\n");
  expect(calls).toEqual([`plugins status --attempt ${attempt} --json --timeout 1800`]);
  expect((await dispatch({ ...hook("UserPromptSubmit"), turn_id: "next" }, config, deps)).output).toBeUndefined();
});

it.each([true, false])("hands off a pending check only on the next turn in the same chat (original: %s)", async original => {
  await installVerifier("waiting_for_turn", original);
  const submit = hook("UserPromptSubmit");
  const prompt = original ? submit.prompt : "traceroot-verify-" + attempt;
  await dispatch({ ...submit, prompt }, config, deps);
  await writeFile(file, completed.replace("list the files", prompt));
  expect((await dispatch(hook("Stop"), config, deps)).output).toBeUndefined();
  const next = { ...submit, turn_id: "next" };
  for (const other of [submit, { ...next, agent_id: "child" }, { ...next, session_id: "sibling" }]) {
    expect((await dispatch(other, config, deps)).output).toBeUndefined();
  }
  const results = await Promise.all([dispatch(next, config, deps), dispatch(next, config, deps)]);
  const outputs = results.flatMap(r => r.output ?? []);
  expect(outputs).toEqual([{ hookSpecificOutput: {
    hookEventName: "UserPromptSubmit", additionalContext: expect.stringContaining(`traceroot plugins status --attempt ${attempt} --json once`),
  }}]);
  expect((await dispatch({ ...next, turn_id: "third" }, config, deps)).output).toBeUndefined();
  expect((await readFile(join(dir, "calls"), "utf8")).trim().split("\n")).toHaveLength(1);
});

it.each([true, false])("recovers a missed first reply only in the selected chat (original: %s)", async original => {
  await installVerifier("verified", original);
  const submit = hook("UserPromptSubmit");
  vi.setSystemTime(new Date("2026-06-23T23:21:32.000Z"));
  await writeFile(file, "");
  await dispatch({ ...submit, turn_id: "lost", prompt: original ? "lost" : "traceroot-verify-" + attempt }, config, deps);
  await dispatch({ ...submit, session_id: "other", prompt: "traceroot-verify-" + attempt }, config, deps);
  vi.setSystemTime(new Date("2026-06-23T23:21:33.050Z"));
  await dispatch(submit, config, deps);
  vi.setSystemTime(new Date("2026-06-23T23:21:39.000Z"));
  await writeFile(file, completed);
  const output = (await dispatch(hook("Stop"), config, deps)).output;
  expect(output).toMatchObject({ systemMessage: expect.stringContaining("traces/exact") });
  expect(JSON.parse(await receipt())).toMatchObject({ session, turn });
  expect(JSON.parse(await readFile(join(dir, attempt + ".turn"), "utf8"))).toMatchObject({ session, turn });
});

it.each(["partial", "drain"])("returns verification once to the selected chat after %s delivery", async mode => {
  await installVerifier("verified");
  await dispatch(hook("UserPromptSubmit"), config, deps);
  await writeFile(file, completed);
  const stop = hook("Stop");
  if (mode === "partial") {
    let rootSent = false;
    const exporter = new ScriptedExporter(spans => {
      if (rootSent) return failed("later request failed");
      rootSent = spans.some(s => s.spanContext().spanId === makeSpanId(turn + ":root"));
      return OK;
    });
    await expect(dispatch(stop, { ...config, maxRequestBytes: 1 }, { ...deps, exporter: () => exporter }))
      .rejects.toThrow("later request failed");
  } else {
    await mkdir(pendingOf(file));
    await writeFile(join(pendingOf(file), "stop-request"), String(Date.now()));
    await drain(stop, config, deps);
  }
  expect(JSON.parse(await receipt())).toMatchObject({ session, turn });
  // A real CLI clears the pending state, binding and verifier on success.
  await writeFile(join(dir, "codex.json"), JSON.stringify({
    ...state(), phase: "verified", binding: undefined,
  }));
  for (const other of [{ session_id: "other" }, { agent_id: "child" }]) {
    expect((await dispatch({ ...stop, ...other }, config, deps)).output).toBeUndefined();
  }
  const retry = mode === "drain" ? { ...hook("UserPromptSubmit"), turn_id: "another" } : stop;
  expect((await dispatch(retry, config, deps)).output).toMatchObject({ systemMessage: expect.stringContaining("traces/exact") });
  expect((await dispatch(retry, config, deps)).output).toBeUndefined();
  expect((await readFile(join(dir, "calls"), "utf8")).trim().split("\n")).toHaveLength(1);
});

it("does not run a verifier whose pinned paths were changed", async () => {
  const a = await installVerifier("verified");
  a.verifier.credentials += ".other";
  await writeFile(join(dir, "codex.json"), JSON.stringify(a));
  await dispatch(hook("UserPromptSubmit"), config, deps);
  await writeFile(file, completed);
  expect((await dispatch(hook("Stop"), config, deps)).output).toBeUndefined();
  await expect(stat(join(dir, "calls"))).rejects.toThrow();
});
