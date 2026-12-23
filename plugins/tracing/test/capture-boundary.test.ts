import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { dispatch } from "../src/emit.js";
import { memExporter } from "./helpers.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "traceroot-boundary-"));
  tempDirs.push(dir);
  return dir;
}

const baseConfig: Config = {
  enabled: true,
  apiKey: "test-key-1",
  hostUrl: "https://app.traceroot.ai",
  maxChars: 20000,
  maxRequestBytes: 12 * 1024 * 1024,
  debug: false,
  failOnError: false,
  captureImages: false,
};

function rolloutLines(turns: Array<{ id: string; user: string; assistant: string }>): string {
  const lines = [
    JSON.stringify({ timestamp: "2026-12-18T00:00:00.000Z", type: "session_meta", payload: { id: "sess-b", cwd: "/repo" } }),
  ];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const sec = String(i * 10 + 1).padStart(2, "0");
    lines.push(
      JSON.stringify({ timestamp: `2026-12-18T00:00:${sec}.000Z`, type: "event_msg", payload: { type: "task_started", turn_id: t.id } }),
      JSON.stringify({ timestamp: `2026-12-18T00:00:${sec}.100Z`, type: "event_msg", payload: { type: "user_message", message: t.user } }),
      JSON.stringify({ timestamp: `2026-12-18T00:00:${sec}.500Z`, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: t.assistant }] } }),
      JSON.stringify({ timestamp: `2026-12-18T00:00:${sec}.900Z`, type: "event_msg", payload: { type: "task_complete", turn_id: t.id } }),
    );
  }
  return lines.join("\n");
}

afterEach(async () => {
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("pre-enable capture boundary", () => {
  it("skips historical turns before tracing was enabled and exports only newly submitted turns across restarts", async () => {
    const dir = await makeTempDir();
    const transcript = path.join(dir, "rollout.jsonl");
    await fs.writeFile(
      transcript,
      rolloutLines([{ id: "old-turn", user: "SECRET_OLD_MARKER", assistant: "old reply" }]),
      "utf-8",
    );

    const mem1 = new InMemorySpanExporter();
    const res1 = await dispatch(
      { session_id: "sess-b", turn_id: "old-turn", hook_event_name: "Stop", transcript_path: transcript, cwd: dir },
      baseConfig,
      { exporter: () => memExporter(mem1), getGit: async () => ({}) },
    );
    expect(res1.emitted).toBe(0);
    expect(mem1.getFinishedSpans()).toHaveLength(0);

    // Record a new prompt submitted after tracing was enabled.
    await dispatch(
      { session_id: "sess-b", turn_id: "new-turn", hook_event_name: "UserPromptSubmit", transcript_path: transcript, cwd: dir },
      baseConfig,
      { exporter: () => memExporter(mem1), getGit: async () => ({}) },
    );
    await fs.writeFile(
      transcript,
      rolloutLines([
        { id: "old-turn", user: "SECRET_OLD_MARKER", assistant: "old reply" },
        { id: "new-turn", user: "NEW_ELIGIBLE_PROMPT", assistant: "new reply" },
      ]),
      "utf-8",
    );

    // Export after "restart" (fresh exporter, reads persisted sidecar).
    const mem2 = new InMemorySpanExporter();
    const res2 = await dispatch(
      { session_id: "sess-b", turn_id: "new-turn", hook_event_name: "Stop", transcript_path: transcript, cwd: dir },
      baseConfig,
      { exporter: () => memExporter(mem2), getGit: async () => ({}) },
    );
    expect(res2.emitted).toBeGreaterThan(0);
    const serialized = JSON.stringify(mem2.getFinishedSpans().map((s) => s.attributes));
    expect(serialized).toContain("NEW_ELIGIBLE_PROMPT");
    expect(serialized).not.toContain("SECRET_OLD_MARKER");

    // Different API key must not match prior submission keys.
    const mem3 = new InMemorySpanExporter();
    const res3 = await dispatch(
      { session_id: "sess-b", turn_id: "new-turn", hook_event_name: "Stop", transcript_path: transcript, cwd: dir },
      { ...baseConfig, apiKey: "different-key" },
      { exporter: () => memExporter(mem3), getGit: async () => ({}) },
    );
    expect(res3.emitted).toBe(0);
  });

  it("never authorizes the start of an active turn via a follow-up, even across hook restarts", async () => {
    const dir = await makeTempDir();
    const transcript = path.join(dir, "rollout.jsonl");
    const first = { id: "active", user: "PRE_ENABLE", assistant: "private answer" };
    const lines = rolloutLines([first]).split("\n");
    const hook = (hook_event_name: string, turn_id: string) => ({
      transcript_path: transcript, session_id: "sess-b", hook_event_name, turn_id, prompt: "POST_ENABLE",
    });
    const mem = new InMemorySpanExporter();
    const deps = { exporter: () => memExporter(mem), getGit: async () => ({}) };
    // The first two rows and user message predate enabling tracing. Codex
    // submits another message using the same ID, before task_complete.
    await fs.writeFile(transcript, lines.slice(0, 3).join("\n"));
    await dispatch(hook("UserPromptSubmit", "active"), baseConfig, deps);
    lines.splice(3, 0, lines[2]!.replace("PRE_ENABLE", "POST_ENABLE"));
    await fs.writeFile(transcript, lines.join("\n"));
    for (const event of ["PostToolUse", "Stop", "Stop"]) {
      expect((await dispatch(hook(event, "active"), baseConfig, deps)).emitted).toBe(0);
    }
    expect(mem.getFinishedSpans()).toHaveLength(0);
    await dispatch(hook("UserPromptSubmit", "next"), baseConfig, deps);
    const next = { id: "next", user: "NEXT_TURN", assistant: "new answer" };
    await fs.appendFile(transcript, "\n" + rolloutLines([first, next]).split("\n").slice(5).join("\n"));
    await dispatch(hook("Stop", "next"), baseConfig, deps);
    const exported = JSON.stringify(mem.getFinishedSpans().map(span => span.attributes));
    expect(exported).toContain("NEXT_TURN");
    expect(exported).not.toMatch(/PRE_ENABLE|POST_ENABLE|private answer/);
  });

  it("keeps a turn that was enabled from its first submit, including a later follow-up", async () => {
    const dir = await makeTempDir();
    const transcript = path.join(dir, "normal.jsonl");
    const hook = { transcript_path: transcript, session_id: "sess-b", turn_id: "normal", hook_event_name: "UserPromptSubmit" };
    const lines = rolloutLines([{ id: "normal", user: "START_ENABLED", assistant: "reply" }]).split("\n");
    const mem = new InMemorySpanExporter();
    const deps = { exporter: () => memExporter(mem), getGit: async () => ({}) };
    const context = ["developer", "user"].map(role => JSON.stringify({
      timestamp: "2026-12-18T00:00:01.010Z", type: "response_item",
      payload: { type: "message", role, content: [{ type: "input_text", text: role === "user"
        ? "<environment_context>dev</environment_context>" : "instructions" }] },
    }));
    await fs.writeFile(transcript, [...lines.slice(0, 2), ...context].join("\n"));
    await dispatch(hook, baseConfig, deps);
    await fs.writeFile(transcript, lines.slice(0, 3).join("\n"));
    await dispatch(hook, baseConfig, deps);
    lines.splice(3, 0, lines[2]!.replace("START_ENABLED", "FOLLOW_UP"));
    await fs.writeFile(transcript, lines.join("\n"));
    await dispatch({ ...hook, hook_event_name: "Stop" }, baseConfig, deps);
    const exported = JSON.stringify(mem.getFinishedSpans().map(span => span.attributes));
    expect(exported).toContain("START_ENABLED");
    expect(exported).toContain("FOLLOW_UP");
  });

  it("ignores UserPromptSubmit when turn_id is missing", async () => {
    const dir = await makeTempDir();
    const transcript = path.join(dir, "rollout.jsonl");
    await fs.writeFile(
      transcript,
      rolloutLines([{ id: "t1", user: "NO_ID_SUBMIT", assistant: "reply" }]),
      "utf-8",
    );
    const mem = new InMemorySpanExporter();
    await dispatch(
      { session_id: "sess-b", hook_event_name: "UserPromptSubmit", transcript_path: transcript, cwd: dir },
      baseConfig,
      { exporter: () => memExporter(mem), getGit: async () => ({}) },
    );
    const res = await dispatch(
      { session_id: "sess-b", turn_id: "t1", hook_event_name: "Stop", transcript_path: transcript, cwd: dir },
      baseConfig,
      { exporter: () => memExporter(mem), getGit: async () => ({}) },
    );
    expect(res.emitted).toBe(0);
    expect(mem.getFinishedSpans()).toHaveLength(0);
  });
});
