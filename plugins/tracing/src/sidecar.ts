import * as fs from "node:fs/promises";
import { debugLog } from "./util.js";

const suffix = ".traceroot";
const gitSuffix = ".traceroot.git";

export type GitContext = { repo?: string; ref?: string };

export async function loadEmittedSpanIds(rolloutFile: string): Promise<Set<string>> {
  try {
    const data = await fs.readFile(`${rolloutFile}${suffix}`, "utf-8");
    return new Set(data.split("\n").filter(Boolean));
  } catch (error) {
    // Fail-open: ENOENT is the normal first-run case; any other read failure
    // (e.g. permissions) should also degrade to "nothing emitted yet" rather
    // than abort emission. Duplicate emits are idempotent (deterministic ids +
    // backend upsert), so proceeding is strictly safer than dropping the trace.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      debugLog("sidecar read failed; assuming empty:", error);
    }
    return new Set();
  }
}

/** Records `spanIds` as sent, in one append; an empty list writes nothing. */
export async function markSpansEmitted(rolloutFile: string, spanIds: string[]): Promise<void> {
  if (spanIds.length === 0) return;
  try {
    await fs.appendFile(`${rolloutFile}${suffix}`, `${spanIds.join("\n")}\n`, "utf-8");
  } catch {
    // Best-effort: a failed write only risks a duplicate emit next time.
  }
}

/**
 * The git context recorded for each turn, by turn id. The trace root of every turn is
 * sent again on every hook, so a finished turn needs the commit it ran on, not the
 * one checked out now.
 */
export async function loadTurnGit(rolloutFile: string): Promise<Map<string, GitContext>> {
  const recorded = new Map<string, GitContext>();
  const data = await fs.readFile(`${rolloutFile}${gitSuffix}`, "utf-8").catch(() => "");
  for (const line of data.split("\n")) {
    try {
      const { turnId, repo, ref } = JSON.parse(line) as GitContext & { turnId?: unknown };
      if (typeof turnId === "string") recorded.set(turnId, { repo, ref });
    } catch {
      // Blank, or cut short by a killed hook.
    }
  }
  return recorded;
}

/**
 * Records the git context `turnId` ran with; the last one recorded for a turn wins. It
 * starts on a new line, so a record a killed hook cut short can't swallow it.
 */
export async function recordTurnGit(rolloutFile: string, turnId: string, git: GitContext): Promise<void> {
  try {
    await fs.appendFile(
      `${rolloutFile}${gitSuffix}`, `\n${JSON.stringify({ turnId, repo: git.repo, ref: git.ref })}\n`, "utf-8",
    );
  } catch {
    // Best-effort: a turn without a record is sent with the current git context.
  }
}
