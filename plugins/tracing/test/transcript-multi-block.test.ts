import { describe, expect, it } from "vitest";
import { parseRollout } from "../src/transcript.js";
import type { RolloutLine } from "../src/types.js";

const line = (type: string, payload: unknown, second: number) =>
  ({ timestamp: `2026-01-01T00:00:0${second}.000Z`, type, payload }) as unknown as RolloutLine;

it("keeps every reasoning block and message of one model call", () => {
  const reasoning = (text: string, at: number) =>
    line("response_item", { type: "reasoning", summary: [{ text }] }, at);
  const message = (text: string, at: number) =>
    line("response_item", { type: "message", role: "assistant", content: [{ text }] }, at);
  const { turns } = parseRollout([
    line("event_msg", { type: "task_started", turn_id: "a" }, 0),
    reasoning("first", 1),
    message("one", 2),
    reasoning("second", 3),
    message("two", 4),
  ]);
  expect(turns[0]!.steps[0]!.reasoning).toBe("first\nsecond");
  expect(turns[0]!.steps[0]!.text).toBe("one\ntwo");
  expect(turns[0]!.finalOutput).toBe("two");
});

it("keeps earlier text when a later item of the same call is empty", () => {
  const item = (payload: unknown, at: number) => line("response_item", payload, at);
  const { turns } = parseRollout([
    line("event_msg", { type: "task_started", turn_id: "a" }, 0),
    item({ type: "reasoning", summary: [{ text: "thought" }] }, 1),
    item({ type: "message", role: "assistant", content: [{ text: "answer" }] }, 2),
    item({ type: "reasoning", summary: [] }, 3),
    item({ type: "message", role: "assistant", content: [] }, 4),
  ]);
  expect(turns[0]!.steps[0]!.reasoning).toBe("thought");
  expect(turns[0]!.steps[0]!.text).toBe("answer");
});
