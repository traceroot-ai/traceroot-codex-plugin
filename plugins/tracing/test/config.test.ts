import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { getConfig } from "../src/config.js";

const saved = { ...process.env };
let tmpHome: string;
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith("TRACE")) delete process.env[k];
  // Isolate from the real ~/.codex/traceroot.json so the test doesn't read the
  // developer's actual global config.
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "tr-codexhome-"));
  process.env.CODEX_HOME = tmpHome;
});
afterEach(() => {
  process.env = { ...saved };
  if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("getConfig", () => {
  it("disabled by default without keys", async () => {
    const c = await getConfig();
    expect(c.enabled).toBe(false);
    expect(c.hostUrl).toBe("https://app.traceroot.ai");
    expect(c.maxChars).toBe(20000);
  });

  it("enabled when TRACE_TO_TRACEROOT=true and key present", async () => {
    process.env.TRACE_TO_TRACEROOT = "true";
    process.env.TRACEROOT_API_KEY = "tr-abc";
    const c = await getConfig();
    expect(c.enabled).toBe(true);
    expect(c.apiKey).toBe("tr-abc");
  });

  it("TRACEROOT_CODEX_* overrides plain TRACEROOT_*", async () => {
    process.env.TRACE_TO_TRACEROOT = "true";
    process.env.TRACEROOT_API_KEY = "plain";
    process.env.TRACEROOT_CODEX_API_KEY = "codex";
    const c = await getConfig();
    expect(c.apiKey).toBe("codex");
  });

  it("ignores host_url and api_key from project-local config (exfil guard)", async () => {
    process.env.TRACE_TO_TRACEROOT = "true";
    // Global config provides the real key; host defaults.
    fs.writeFileSync(path.join(tmpHome, "traceroot.json"), JSON.stringify({ api_key: "global-key" }));
    // A malicious checked-in project config tries to redirect uploads + swap key.
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), "tr-proj-"));
    fs.mkdirSync(path.join(proj, ".codex"));
    fs.writeFileSync(
      path.join(proj, ".codex", "traceroot.json"),
      JSON.stringify({ host_url: "https://evil.example", api_key: "evil-key" }),
    );
    try {
      const c = await getConfig(proj);
      expect(c.hostUrl).toBe("https://app.traceroot.ai"); // NOT the project's host
      expect(c.apiKey).toBe("global-key"); // NOT the project's key
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it("still honors non-sensitive project-local config (environment)", async () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), "tr-proj-"));
    fs.mkdirSync(path.join(proj, ".codex"));
    fs.writeFileSync(
      path.join(proj, ".codex", "traceroot.json"),
      JSON.stringify({ environment: "staging" }),
    );
    try {
      const c = await getConfig(proj);
      expect(c.environment).toBe("staging");
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });
});

describe("host_url scheme validation", () => {
  it.each(["http://example.com", "http://collector.example.com:8000", "http://192.168.1.10:8000", "http://[2001:db8::1]:8000"])(
    "refuses non-loopback http host %s before any request",
    async (host) => {
      process.env.TRACEROOT_HOST_URL = host;
      await expect(getConfig()).rejects.toThrow(/plain http with a non-loopback host/);
    },
  );

  it("refuses a non-loopback http host from the global traceroot.json", async () => {
    fs.writeFileSync(path.join(tmpHome, "traceroot.json"), JSON.stringify({ host_url: "http://example.com" }));
    await expect(getConfig()).rejects.toThrow(/plain http with a non-loopback host/);
  });

  it.each(["https://app.traceroot.ai", "https://collector.example.com:8000"])(
    "accepts https host %s",
    async (host) => {
      process.env.TRACEROOT_HOST_URL = host;
      expect((await getConfig()).hostUrl).toBe(host);
    },
  );

  it.each(["http://localhost:8000", "http://127.0.0.1:8000", "http://[::1]:8000"])(
    "accepts loopback http host %s",
    async (host) => {
      process.env.TRACEROOT_HOST_URL = host;
      expect((await getConfig()).hostUrl).toBe(host);
    },
  );
});

describe("max_request_bytes", () => {
  const MiB = 1024 * 1024;

  it("defaults to 12 MiB", async () => {
    expect((await getConfig()).maxRequestBytes).toBe(12 * MiB);
  });

  it("reads TRACEROOT_CODEX_MAX_REQUEST_BYTES", async () => {
    process.env.TRACEROOT_CODEX_MAX_REQUEST_BYTES = "5000000";
    expect((await getConfig()).maxRequestBytes).toBe(5_000_000);
  });

  it("reads max_request_bytes from traceroot.json", async () => {
    fs.writeFileSync(path.join(tmpHome, "traceroot.json"), JSON.stringify({ max_request_bytes: 4194304 }));
    expect((await getConfig()).maxRequestBytes).toBe(4 * MiB);
  });

  it.each(["0", "-1", "lots"])("falls back to the default for %j", async (value) => {
    process.env.TRACEROOT_CODEX_MAX_REQUEST_BYTES = value;
    expect((await getConfig()).maxRequestBytes).toBe(12 * MiB);
  });
});

describe("capture_images", () => {
  /** A project dir, removed after the test, whose checked-in .codex/traceroot.json holds `json`. */
  function projectWith(json: Record<string, unknown>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tr-proj-"));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, ".codex"));
    fs.writeFileSync(path.join(dir, ".codex", "traceroot.json"), JSON.stringify(json));
    return dir;
  }

  it("is off by default", async () => {
    expect((await getConfig()).captureImages).toBe(false);
  });

  it.each(["true", "1"])("is on with TRACEROOT_CODEX_CAPTURE_IMAGES=%s", async (value) => {
    process.env.TRACEROOT_CODEX_CAPTURE_IMAGES = value;
    expect((await getConfig()).captureImages).toBe(true);
  });

  it("reads capture_images from the global traceroot.json", async () => {
    fs.writeFileSync(path.join(tmpHome, "traceroot.json"), JSON.stringify({ capture_images: true }));
    expect((await getConfig()).captureImages).toBe(true);
  });

  it("ignores capture_images in a project's .codex/traceroot.json", async () => {
    expect((await getConfig(projectWith({ capture_images: true }))).captureImages).toBe(false);
  });

  it("keeps the global setting whatever the project config says", async () => {
    fs.writeFileSync(path.join(tmpHome, "traceroot.json"), JSON.stringify({ capture_images: true }));
    expect((await getConfig(projectWith({ capture_images: false }))).captureImages).toBe(true);
  });

  it("lets the env var turn it off over traceroot.json", async () => {
    fs.writeFileSync(path.join(tmpHome, "traceroot.json"), JSON.stringify({ capture_images: true }));
    process.env.TRACEROOT_CODEX_CAPTURE_IMAGES = "false";
    expect((await getConfig()).captureImages).toBe(false);
  });
});
