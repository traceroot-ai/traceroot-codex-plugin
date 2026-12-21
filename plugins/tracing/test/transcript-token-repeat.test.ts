import { describe, expect, it } from "vitest";
import { parseRollout } from "../src/transcript.js";
import type { RolloutLine } from "../src/types.js";

const line = (type: string, payload: unknown, second: number) =>
  ({ timestamp: `2026-01-01T00:00:0${second}.000Z`, type, payload }) as unknown as RolloutLine;

const usage = { input_tokens: 100, output_tokens: 10 };
const tokens = (total: number, at: number) =>
  line("event_msg", { type: "token_count", info: { last_token_usage: usage, total_token_usage: { input_tokens: total } } }, at);
const used = (lines: RolloutLine[]) =>
  parseRollout(lines).turns.flatMap((t) => t.steps).filter((s) => s.usage).length;

describe("repeated token_count events", () => {
  const start = line("event_msg", { type: "task_started", turn_id: "a" }, 0);

  it("counts an unchanged running total once, also across turns", () => {
    expect(used([start, tokens(100, 1), tokens(100, 2), start, tokens(100, 3)])).toBe(1);
  });

  it("ignores key order and events that carry no total", () => {
    const event = (total_token_usage: unknown, at: number) =>
      line("event_msg", { type: "token_count", info: { last_token_usage: usage, total_token_usage } }, at);
    const lines = [start, event({ input_tokens: 100, output_tokens: 10 }, 1), event(null, 2), event({ output_tokens: 10, input_tokens: 100 }, 3)];
    expect(used(lines)).toBe(2);
  });

  it("counts every call that moves the total", () => {
    expect(used([start, tokens(100, 1), tokens(200, 2)])).toBe(2);
  });
});
