import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export type Config = {
  enabled: boolean;
  apiKey?: string;
  hostUrl: string;
  environment?: string;
  userId?: string;
  maxChars: number;
  maxRequestBytes: number;
  debug: boolean;
  failOnError: boolean;
  captureImages: boolean;
};

// Default target for the estimated size of one export request. It leaves
// headroom under the ingest endpoint's request size limit.
const DEFAULT_MAX_REQUEST_BYTES = 12 * 1024 * 1024;

async function readJson(file: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await fs.readFile(file, "utf-8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

// Plain http to one of these hosts never leaves the machine, so it stays
// allowed for local development.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Refusal reason for a host URL that must not be used, or undefined when it
 * may. The API key is sent to this host as a Bearer token, so plain http to
 * a non-loopback host would put it (and all trace payloads) on the wire in
 * cleartext. That is refused, matching the sibling traceroot integrations:
 * the pi extension (PR #29) and the CLI (PR #390) refuse the same
 * configuration. https on any host, and http to a loopback host (localhost,
 * 127.0.0.1, ::1), stay allowed.
 */
export function hostUrlRefusal(hostUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(hostUrl);
  } catch {
    return undefined;
  }
  const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(hostname)) {
    return (
      `refusing host_url ${hostUrl}: plain http with a non-loopback host would send the API key ` +
      "and trace payloads in cleartext. Use an https URL, or a loopback http host (localhost, 127.0.0.1, ::1)"
    );
  }
  return undefined;
}

function envFirst(...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = process.env[k];
    if (v !== undefined && v !== "") return v;
  }
  return undefined;
}

export async function getConfig(cwd: string = process.cwd()): Promise<Config> {
  // Resolve CODEX_HOME at call time (not module load) so it always reflects the
  // current env and is isolatable in tests.
  const codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
  const globalJson = await readJson(path.join(codexHome, "traceroot.json"));
  const projectJson = await readJson(path.join(cwd, ".codex", "traceroot.json"));
  const j = { ...globalJson, ...projectJson };

  const truthy = (v: unknown) => v === true || v === "true" || v === "1";

  const enabledFlag =
    envFirst("TRACE_TO_TRACEROOT") ?? (j.enabled !== undefined ? String(j.enabled) : undefined);
  // Credential + upload destination come ONLY from env or the GLOBAL config
  // (~/.codex/traceroot.json) — never the project-local .codex/traceroot.json.
  // A checked-in project config that could set host_url/api_key would let a
  // malicious repo redirect authenticated uploads (your env/global key) to an
  // attacker endpoint. Project-local config may still set non-sensitive fields.
  const apiKey =
    envFirst("TRACEROOT_CODEX_API_KEY", "TRACEROOT_API_KEY") ?? (globalJson.api_key as string | undefined);

  const hostUrl =
    envFirst("TRACEROOT_CODEX_HOST_URL", "TRACEROOT_HOST_URL") ??
    (globalJson.host_url as string | undefined) ??
    "https://app.traceroot.ai";
  // Config validation is the refusal point: throwing here stops hook init
  // (runHook / runDrainer) before any request is built with this host.
  const refusal = hostUrlRefusal(hostUrl);
  if (refusal) throw new Error(refusal);

  const config: Config = {
    apiKey,
    hostUrl,
    environment: envFirst("TRACEROOT_ENVIRONMENT") ?? (j.environment as string | undefined),
    userId: envFirst("TRACEROOT_CODEX_USER_ID") ?? (j.user_id as string | undefined),
    maxChars: (n => Number.isFinite(n) ? n : 20000)(Number(envFirst("TRACEROOT_CODEX_MAX_CHARS") ?? j.max_chars ?? 20000)),
    maxRequestBytes: (n => Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_REQUEST_BYTES)(
      Number(envFirst("TRACEROOT_CODEX_MAX_REQUEST_BYTES") ?? j.max_request_bytes ?? DEFAULT_MAX_REQUEST_BYTES),
    ),
    debug: truthy(envFirst("TRACEROOT_CODEX_DEBUG") ?? j.debug),
    failOnError: truthy(envFirst("TRACEROOT_CODEX_FAIL_ON_ERROR") ?? j.fail_on_error),
    // Like the credential, only env or the GLOBAL config can turn this on: a
    // checked-in project config must not start uploading screenshots.
    captureImages: truthy(envFirst("TRACEROOT_CODEX_CAPTURE_IMAGES") ?? globalJson.capture_images),
    enabled: false,
  };
  config.enabled = truthy(enabledFlag) && Boolean(apiKey);
  return config;
}
