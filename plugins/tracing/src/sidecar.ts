import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import type { Config } from "./config.js";
import { debugLog } from "./util.js";

const suffix = ".traceroot";
const submittedSuffix = ".traceroot.submitted";

export async function loadEmittedSpanIds(rolloutFile: string): Promise<Set<string>> {
  try {
    const data = await fs.readFile(`${rolloutFile}${suffix}`, "utf-8");
    return new Set(data.split("\n").filter(Boolean));
  } catch (error) {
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
 * Opaque HMAC binding a submitted turn to the configured host and API key.
 * Neither the credential nor prompt text is persisted in the sidecar file.
 */
export function submissionKey(
  config: Pick<Config, "hostUrl" | "apiKey">,
  sessionId: string | undefined,
  turnId: string | null | undefined,
  prompt: string | undefined,
): string | undefined {
  if (!config.apiKey || !sessionId || !turnId || typeof prompt !== "string") return undefined;
  return crypto
    .createHmac("sha256", config.apiKey)
    .update(JSON.stringify([config.hostUrl, sessionId, turnId, prompt]))
    .digest("hex");
}

type Grant = { since: number; submittedAt: number };

export async function loadSubmittedTurnKeys(rolloutFile: string): Promise<Map<string, Grant>> {
  try {
    const data = await fs.readFile(`${rolloutFile}${submittedSuffix}`, "utf-8");
    const keys = new Map<string, Grant>();
    for (const line of data.split("\n")) {
      const [key, start, at] = line.split(":");
      if (key && start && at && Number.isSafeInteger(Number(start)) && Number.isSafeInteger(Number(at))) {
        keys.set(key, { since: Number(start), submittedAt: Number(at) });
      }
    }
    return keys;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      debugLog("submitted sidecar read failed; assuming empty:", error);
    }
    return new Map();
  }
}

/** Records a submitted turn key in the sidecar if not already present. */
export async function recordSubmittedTurnKey(rolloutFile: string, key: string, since: number, submittedAt: number): Promise<void> {
  if (!key) return;
  const existing = await loadSubmittedTurnKeys(rolloutFile);
  if (existing.has(key)) return;
  try {
    await fs.appendFile(`${rolloutFile}${submittedSuffix}`, `${key}:${since}:${submittedAt}\n`, "utf-8");
  } catch (error) {
    debugLog("submitted sidecar write failed:", error);
  }
}
