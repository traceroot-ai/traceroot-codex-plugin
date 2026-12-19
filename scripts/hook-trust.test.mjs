import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { formatTrust } from "./hook-trust.mjs";

const manifest = JSON.parse(readFileSync(new URL("../plugins/tracing/hooks/hooks.json", import.meta.url)));
const pluginId = "tracing@traceroot-codex-plugin";
const bundle = "sha256:" + "a".repeat(64);

function listing() {
  const hooks = Object.entries(manifest.hooks).map(([name, groups], index) => {
    const { command, timeout } = groups[0].hooks[0];
    const label = name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
    return {
      pluginId, source: "plugin", enabled: true, handlerType: "command", command,
      timeoutSec: timeout, eventName: name[0].toLowerCase() + name.slice(1),
      key: `${pluginId}:hooks/hooks.json:${label}:0:0`,
      currentHash: `sha256:${String(index).repeat(64)}/${bundle}`,
    };
  });
  return { data: [{ hooks, warnings: [], errors: [] }] };
}

it("prints both approval fields for just the three installed tracing hooks", () => {
  const response = listing();
  const hooks = response.data[0].hooks;
  hooks.push({ ...hooks[0], pluginId: "other", key: "other" });
  const result = formatTrust(response, () => {});
  expect(result.split("\n\n")).toHaveLength(3);
  expect(result).not.toContain("other");
  for (const hook of hooks.slice(0, 3)) {
    expect(result).toContain(`[hooks.state."${hook.key}"]\ntrusted_hash = "${hook.currentHash.split("/")[0]}"\ntrusted_content_hash = "${bundle}"`);
  }
});

it.each([
  { currentHash: "sha256:" + "a".repeat(64) },
  { currentHash: "sha256:" + "b".repeat(64) + "/sha256:" + "c".repeat(64) },
  { enabled: false },
  { command: "unexpected" },
  { handlerType: "prompt" },
  { key: "wrong" },
])("rejects incompatible metadata %o", change => {
  const response = listing();
  Object.assign(response.data[0].hooks[0], change);
  expect(() => formatTrust(response, () => {})).toThrow();
});
