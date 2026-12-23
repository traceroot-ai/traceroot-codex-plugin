// Local handoff to `traceroot sessions status`. Never make a network request
// on behalf of a pending setup, and never save the prompt or a credential.
import { createHmac } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.js";
import { makeSpanId, makeTraceId } from "./ids.js";
import type { HookInput, Turn } from "./types.js";

const directory = () => join(homedir(), ".config", "traceroot", "session-setup");

// Keys created by sessions connect have a private destination pin. An
// empty pin means native configuration has not passed read-back yet.
export async function allowsDestination(key: string, host: string): Promise<boolean> {
  const tag = createHmac("sha256", key).update("traceroot:session:destination").digest("hex");
  try {
    return await readFile(join(directory(), tag + ".host"), "utf8") === host;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"; // Manual key.
  }
}

type Attempt = {
  client: string; attempt: string; project: string; host: string;
  phase: string; binding: string; session?: string; armedAt: number; expiresAt: number;
};

async function active(config: Config): Promise<Attempt | undefined> {
  const a: Attempt = JSON.parse(await readFile(join(directory(), "codex.json"), "utf8"));
  if (a.client !== "codex" || a.phase !== "waiting_for_turn" || !config.apiKey ||
      !/^[a-f0-9]{32}$/.test(a.attempt) || a.host !== config.hostUrl ||
      !(a.armedAt <= Date.now() && Date.now() < a.expiresAt)) return;
  const tag = createHmac("sha256", config.apiKey)
    .update([a.client, a.attempt, a.host, a.project].join("\0")).digest("hex");
  if (tag === a.binding) return a;
}

// Exclusive creation chooses one turn even when two windows submit at once.
// The CLI treats a partially written receipt as pending.
export async function bindTurn(config: Config, hook: HookInput): Promise<void> {
  if (!hook.session_id || !hook.turn_id || hook.agent_id) return;
  try {
    const a = await active(config);
    if (!a || (a.session ? hook.session_id !== a.session : hook.prompt?.trim() !== "traceroot-verify-" + a.attempt)) return;
    const turn = { session: hook.session_id, turn: hook.turn_id, submittedAt: Date.now() };
    await writeFile(join(directory(), a.attempt + ".turn"), JSON.stringify(turn), { mode: 0o600, flag: "wx" });
  } catch { /* No active setup, already bound or local storage unavailable. */ }
}

export async function recordDelivery(
  config: Config, session: string, turns: Turn[], delivered: string[],
): Promise<void> {
  try {
    const a = await active(config);
    if (!a || (a.session && a.session !== session)) return;
    const bound = JSON.parse(await readFile(join(directory(), a.attempt + ".turn"), "utf8"));
    if (session !== bound.session || bound.submittedAt < a.armedAt) return;
    const turn = turns.find(t => t.turnId === bound.turn);
    if (!turn?.turnId || turn.aborted || !turn.userInput || turn.startTime < a.armedAt) return;
    const root = makeSpanId(turn.turnId + ":root");
    if (!delivered.includes(root)) return;
    const receipt = {
      attempt: a.attempt, client: a.client, session, turn: turn.turnId,
      trace: makeTraceId(session, turn.turnId), root, sentAt: Date.now(),
    };
    await writeFile(join(directory(), a.attempt + ".receipt"), JSON.stringify(receipt), { mode: 0o600, flag: "wx" });
  } catch { /* The CLI can only verify a complete receipt. Tracing stays independent. */ }
}
