// The hook only runs the exact local CLI authenticated at setup.
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Config } from "./config.js";
import { makeSpanId, makeTraceId } from "./ids.js";
import type { HookInput, Turn } from "./types.js";

const directory = () => join(homedir(), ".config", "traceroot", "session-setup");

// Keys created by plugins setup have a private destination pin. An
// empty pin means native configuration has not passed read-back yet.
export async function allowsDestination(key: string, host: string): Promise<boolean> {
  const tag = createHmac("sha256", key).update("traceroot:session:destination").digest("hex");
  try {
    return await readFile(join(directory(), tag + ".host"), "utf8") === host;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"; // Manual key.
  }
}

export type Attempt = {
  verifier?: { node: string; bin: string; credentials: string; signature: string };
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

export type HookOutput =
  | { systemMessage: string }
  | { hookSpecificOutput: { hookEventName: "UserPromptSubmit"; additionalContext: string } };

export async function currentSetup(config: Config): Promise<Attempt | undefined> {
  return active(config).catch(() => undefined);
}

// Only the next different top-level turn in the bound chat can claim a retry.
// Atomically claim before handing off, even if the agent cannot run the command.
export async function bindTurn(a: Attempt, hook: HookInput): Promise<HookOutput | undefined> {
  if (!hook.session_id || !hook.turn_id || hook.agent_id || (a.session && hook.session_id !== a.session)) return;
  const prefix = join(directory(), a.attempt);
  try {
    const bound = JSON.parse(await readFile(prefix + ".turn", "utf8"));
    if (bound.session !== hook.session_id || bound.turn === hook.turn_id || bound.submittedAt < a.armedAt) return;
    const receipt = JSON.parse(await readFile(prefix + ".receipt", "utf8"));
    if (receipt.attempt !== a.attempt || receipt.client !== a.client ||
        receipt.session !== bound.session || receipt.turn !== bound.turn) return;
    await rename(prefix + ".retry", prefix + ".claimed");
    return { hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: `For this turn only, run traceroot plugins status --attempt ${a.attempt} --json once. Share trace_url only if status is verified. If pending or unavailable, give the user the command for a manual check. Do not poll.`,
    }};
  } catch { /* The first matching window can still claim an unbound attempt. */ }
  if (!a.session && hook.prompt?.trim() !== "traceroot-verify-" + a.attempt) return;
  try {
    const turn = { session: hook.session_id, turn: hook.turn_id, submittedAt: Date.now() };
    await writeFile(prefix + ".turn", JSON.stringify(turn), { mode: 0o600, flag: "wx" });
  } catch { /* Already bound or local storage unavailable. */ }
}

// The exclusive receipt writer checks once, after export and outside the export lock.
// Never resolve an executable from the repository, PATH, or unsigned settings.
export async function checkDelivery(a: Attempt, config: Config): Promise<HookOutput | undefined> {
  const command = `traceroot plugins status --attempt ${a.attempt}`;
  const manual = { systemMessage: `Check this trace with ${command}` };
  const v = a.verifier;
  if (!v || !config.apiKey) return manual;
  try {
    const { node, bin, credentials } = v;
    const tag = createHmac("sha256", config.apiKey)
      .update(["verify-v2", a.binding, a.session ?? "", a.armedAt, a.expiresAt, node, bin, credentials].join("\0"))
      .digest("hex");
    if (tag !== v.signature || ![node, bin, credentials].every(isAbsolute) || Date.now() >= a.expiresAt) return;
    const { stdout } = await promisify(execFile)(node,
      [bin, "plugins", "status", "--attempt", a.attempt, "--json", "--timeout", "1800"],
      { cwd: homedir(), timeout: 5000, maxBuffer: 16384, windowsHide: true,
        env: {
          HOME: homedir(), USERPROFILE: homedir(), TRACEROOT_CREDENTIALS_PATH: credentials,
          TRACEROOT_SESSION_SETUP_METRICS: process.env.TRACEROOT_SESSION_SETUP_METRICS,
        } });
    const result = JSON.parse(stdout);
    if (result.attempt !== a.attempt || Date.now() >= a.expiresAt) return;
    if (result.status === "verified" && result.trace_url) {
      return { systemMessage: `traceroot verified this chat.\n${result.trace_url}` };
    }
    if (result.status === "waiting_for_turn") {
      await writeFile(join(directory(), a.attempt + ".retry"), "", { mode: 0o600, flag: "wx" });
      return;
    }
    if (result.status === "retry" || result.status === "needs_login") return manual;
  } catch { return manual; }
}

export async function recordDelivery(
  config: Config, session: string, turns: Turn[], delivered: string[],
): Promise<Attempt | undefined> {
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
      trace: makeTraceId(session, turn.turnId), root, startedAt: turn.startTime, sentAt: Date.now(),
    };
    await writeFile(join(directory(), a.attempt + ".receipt"), JSON.stringify(receipt), { mode: 0o600, flag: "wx" });
    return a;
  } catch { /* The CLI can only verify a complete receipt. Tracing stays independent. */ }
}
