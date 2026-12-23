import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import * as fs from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { dispatch } from "../src/emit.js";
import { ScriptedExporter, testConfig, writeRollout } from "./helpers.js";

const config = testConfig();
const COMMIT_1 = { repo: "o/r", ref: "1".repeat(40) };
const COMMIT_2 = { repo: "o/r", ref: "2".repeat(40) };

const event = (second: number, payload: object) =>
  ({ timestamp: `2026-06-30T00:00:${String(second).padStart(2, "0")}.000Z`, type: "event_msg", payload });

const turn = (id: string, second: number) => [
  event(second, { type: "task_started", turn_id: id }),
  event(second + 1, { type: "user_message", message: `prompt of ${id}` }),
  event(second + 2, { type: "task_complete", turn_id: id }),
];

const SESSION = { timestamp: "2026-06-30T00:00:00.000Z", type: "session_meta", payload: { id: "sess-1" } };

/** Runs a Stop hook with `git` checked out; returns the ref sent for each turn's root, by prompt. */
async function stop(transcript: string, git: object): Promise<Record<string, unknown>> {
  const exporter = new ScriptedExporter();
  await dispatch(
    { transcript_path: transcript, hook_event_name: "Stop" }, config,
    { exporter: () => exporter, getGit: async () => git },
  );
  return Object.fromEntries(exporter.calls.flat().map((span: ReadableSpan) =>
    [span.attributes["traceroot.span.input"], span.attributes["traceroot.git.ref"]]));
}

async function addTurn(transcript: string, id: string, second: number): Promise<void> {
  await fs.appendFile(transcript, `\n${turn(id, second).map((l) => JSON.stringify(l)).join("\n")}`);
}

describe("the git ref of a turn", () => {
  it("stays the commit the turn ran on after a later turn runs on another", async () => {
    const transcript = await writeRollout([SESSION, ...turn("t1", 1)]);
    expect(await stop(transcript, COMMIT_1)).toEqual({ "prompt of t1": COMMIT_1.ref });

    await addTurn(transcript, "t2", 10);

    expect(await stop(transcript, COMMIT_2)).toEqual({
      "prompt of t1": COMMIT_1.ref, "prompt of t2": COMMIT_2.ref,
    });
  });

  it("follows a commit made while the turn is the latest", async () => {
    const transcript = await writeRollout([SESSION, ...turn("t1", 1)]);
    await stop(transcript, COMMIT_1);
    expect(await stop(transcript, COMMIT_2)).toEqual({ "prompt of t1": COMMIT_2.ref });

    await addTurn(transcript, "t2", 10);

    expect((await stop(transcript, COMMIT_1))["prompt of t1"]).toBe(COMMIT_2.ref);
  });

  it("is the current commit for an earlier turn with nothing recorded", async () => {
    const transcript = await writeRollout([SESSION, ...turn("t1", 1), ...turn("t2", 10)]);
    expect(await stop(transcript, COMMIT_1)).toEqual({
      "prompt of t1": COMMIT_1.ref, "prompt of t2": COMMIT_1.ref,
    });
  });

  it("skips a record cut short by a killed hook", async () => {
    const transcript = await writeRollout([SESSION, ...turn("t1", 1)]);
    await stop(transcript, COMMIT_1);
    await fs.appendFile(`${transcript}.traceroot.git`, '{"turnId":"t1","re');
    await addTurn(transcript, "t2", 10);

    expect((await stop(transcript, COMMIT_2))["prompt of t1"]).toBe(COMMIT_1.ref);
    expect((await stop(transcript, {}))["prompt of t2"]).toBe(COMMIT_2.ref); // recorded after the cut
  });
});
