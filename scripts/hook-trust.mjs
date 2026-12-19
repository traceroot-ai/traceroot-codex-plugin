// Keep this outside plugins/tracing so the diagnostic never changes the bundle.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const plugin = "tracing@traceroot-codex-plugin";
const events = { postToolUse: "post_tool_use", stop: "stop", subagentStop: "subagent_stop" };

export function formatTrust({ data }, report = console.error) {
  if (data.length !== 1) throw new Error("Expected one Codex working directory.");
  const { hooks, errors, warnings } = data[0];
  for (const entry of [...errors, ...warnings]) report(entry.message ?? entry);
  const tracing = hooks.filter(h => h.pluginId === plugin);
  if (tracing.length !== 3) throw new Error("Expected three tracing hooks. Check installation and /hooks.");
  const tables = [];
  const bundles = new Set();
  for (const [event, label] of Object.entries(events)) {
    const key = `${plugin}:hooks/hooks.json:${label}:0:0`;
    const hook = tracing.find(h => h.key === key && h.eventName === event);
    if (!hook || hook.source !== "plugin" || !hook.enabled || hook.isManaged ||
        hook.handlerType !== "command" || hook.command !== 'node "$PLUGIN_ROOT/dist/index.mjs"' ||
        hook.async || hook.matcher != null || hook.timeoutSec !== 30) {
      throw new Error(`Unexpected or disabled ${event} hook. Review /hooks.`);
    }
    report(`${event} (${hook.trustStatus}) ${hook.sourcePath}`);
    const match = /^(sha256:[a-f0-9]{64})\/(sha256:[a-f0-9]{64})$/.exec(hook.currentHash);
    if (!match) throw new Error("Expected definition and bundle hashes from Codex 0.178.0.");
    const [, definition, bundle] = match;
    bundles.add(bundle);
    tables.push(`[hooks.state."${key}"]\ntrusted_hash = "${definition}"\ntrusted_content_hash = "${bundle}"`);
  }
  if (bundles.size !== 1) throw new Error("Inconsistent plugin contents. Review the installation.");
  return tables.join("\n\n");
}

async function inspect() {
  const server = spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: server.stdout });
  const timer = setTimeout(() => server.kill(), 30000);
  const send = request => server.stdin.write(JSON.stringify(request) + "\n");
  server.on("error", error => { console.error(error.message); lines.close(); });
  server.stdin.on("error", error => { console.error(error.message); lines.close(); });
  try {
    send({ id: 1, method: "initialize", params: {
      clientInfo: { name: "traceroot_hook_check", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    } });
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.method || ![1, 2].includes(reply.id)) continue;
      if (reply.error) throw new Error(reply.error.message);
      if (reply.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "hooks/list", params: {} });
      } else {
        console.log(formatTrust(reply.result));
        return;
      }
    }
    throw new Error("Codex exited or timed out before returning hooks.");
  } finally {
    clearTimeout(timer);
    lines.close();
    server.kill();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  inspect().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
