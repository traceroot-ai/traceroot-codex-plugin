# traceroot-codex-plugin

Trace OpenAI Codex sessions to [traceroot](https://traceroot.ai). Every query becomes **one live trace** — agent turn, model calls, tool calls, file edits, and any subagents it spawns — streamed as the agent works and linked to your git repo. No service to run, and the hooks fail open, so a tracing error doesn't stop Codex.

## Install

Add the marketplace, then install the plugin from it:

```bash
codex plugin marketplace add traceroot-ai/traceroot-codex-plugin
codex plugin add tracing@traceroot-codex-plugin
```

Enable Codex hooks (the plugin runs as a hook):

```bash
codex features enable hooks
```

This writes `features.hooks = true` to `~/.codex/config.toml`. The `codex plugin add` step above also enables the plugin there:

```toml
features.hooks = true

[plugins."tracing@traceroot-codex-plugin"]
enabled = true
```

Trust the plugin's hooks. Codex won't run a plugin's hooks until you've reviewed and trusted them, and installing the plugin doesn't do that for you. The reason it asks: hooks run as your user, outside Codex's sandbox. What you're trusting here is three hook definitions in [`plugins/tracing/hooks/hooks.json`](plugins/tracing/hooks/hooks.json) (`PostToolUse`, `Stop`, `SubagentStop`), each running `node "$PLUGIN_ROOT/dist/index.mjs"`. That script reads the session transcript and sends spans to your traceroot host; it writes nothing back into Codex and fails open. Hooks of one session take turns through a lock directory next to the transcript (`<transcript>.traceroot.lock.d`). A hook that waits more than 10 s for it leaves a request in `<transcript>.traceroot.pending.d` and exits, and may start a background copy of the same script (`node dist/index.mjs --drain`, holding `<transcript>.traceroot.drainer.d` while it works) that sends the rest and exits within 2 minutes. Source is in [`plugins/tracing/src/`](plugins/tracing/src/).

Start `codex` and open `/hooks`. Review and approve the three `tracing@traceroot-codex-plugin` hooks. The startup option **Trust all and continue** approves every pending hook. Codex 0.178.0 records both the hook definition (`trusted_hash`) and installed plugin contents (`trusted_content_hash`) in `~/.codex/config.toml`. Review changes and renew approval after updating the plugin, even when `hooks.json` stays the same. See [Codex hooks](https://developers.openai.com/codex/hooks).

Running Codex non-interactively (`codex exec`, the SDK, CI, containers)? There is no prompt there and untrusted hooks are skipped without an error. See [Headless runs](#headless-runs).

## Configure

Add `~/.codex/traceroot.json` — that's all that's required:

```json
{
  "enabled": true,
  "api_key": "your-key-from-app.traceroot.ai"
}
```

Get your API key at [app.traceroot.ai](https://app.traceroot.ai). (The plugin runs as a Codex hook, which doesn't reliably inherit your shell environment, so the config file is preferred over environment variables.)

<details>
<summary>Optional settings</summary>

Resolved highest-precedence first: env vars → project `.codex/traceroot.json` → global `~/.codex/traceroot.json` → defaults. `api_key`, `host_url` and `capture_images` are read only from env vars or the global file, so a repository you open can't redirect your uploads or turn on image capture.

| JSON key | Env var | Default | Notes |
|----------|---------|---------|-------|
| `enabled` | `TRACE_TO_TRACEROOT` | `false` | Turn tracing on (an API key must also be set). |
| `api_key` | `TRACEROOT_CODEX_API_KEY` or `TRACEROOT_API_KEY` | — | Required. |
| `host_url` | `TRACEROOT_CODEX_HOST_URL` or `TRACEROOT_HOST_URL` | `https://app.traceroot.ai` | Point at a self-hosted instance. |
| `environment` | `TRACEROOT_ENVIRONMENT` | — | Environment recorded on each trace. |
| `user_id` | `TRACEROOT_CODEX_USER_ID` | — | User ID recorded on each trace. |
| `max_chars` | `TRACEROOT_CODEX_MAX_CHARS` | `20000` | Truncate long span attributes. |
| `max_request_bytes` | `TRACEROOT_CODEX_MAX_REQUEST_BYTES` | `12582912` (12 MiB) | Target for the estimated size of one upload request. Larger batches of spans, or more than 1,024 spans, are sent as several requests. A single span larger than this is sent in a request of its own. |
| `debug` | `TRACEROOT_CODEX_DEBUG` | `false` | Log to stderr. |
| `fail_on_error` | `TRACEROOT_CODEX_FAIL_ON_ERROR` | `false` | Off by default — tracing never blocks a Codex turn. |
| `capture_images` | `TRACEROOT_CODEX_CAPTURE_IMAGES` | `false` | Send screenshots from tool output and images attached to prompts. See [Images](#images). |

</details>

## Headless runs

`codex exec` cannot prompt for approval. Run interactive Codex once with the same installed plugin and Codex home, then review and approve the three tracing hooks under `/hooks`. For CI, use a staging environment with the same Codex version, platform and plugin files. Copy only the three complete `[hooks.state."tracing@traceroot-codex-plugin:…"]` tables from its `config.toml` into the config used by the job. Replace existing tables with the same keys to avoid duplicate TOML entries.

On Codex 0.178.0, keep both `trusted_hash` and `trusted_content_hash` in each table. The `trusted_hash` values previously published here for Codex 0.135–0.163 differ from the definitions computed by 0.178.0. With those old entries, Codex can report `PostToolUse Failed` and `Stop Failed` before starting Node. Adding a content hash alone won’t fix a mismatched definition. Even a matching definition without a content hash relies on [legacy approval migration](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/hooks/src/engine/plugin_trust.rs), which can fail after the installed files change. If you used those examples, back up `config.toml`, remove only the three old tracing tables and restart interactive Codex. Review the installed files and approve those hooks in `/hooks` before copying the new tables. Leave other hooks and the `.hook-trust` directory intact.

For a headless installation without an interactive prompt, review the installed plugin first. Run [`scripts/hook-trust.mjs`](scripts/hook-trust.mjs) with Node 22+ in the same environment as the job, with `codex` on PATH. Keep the script outside the installed plugin directory.

```bash
node scripts/hook-trust.mjs
```

The script asks Codex 0.178.0 for `hooks/list`, reports paths and trust status on stderr, and prints proposed TOML on stdout. It does not edit `config.toml`. Verify the paths and bundle before replacing the three tracing tables. The hashes identify the files on disk and do not establish their origin. Do not pipe the output into your config or regenerate approvals automatically on each run.

Check with `codex exec --skip-git-repo-check "Run echo hello, then reply ok." < /dev/null`. Expect `hook: Stop Completed` and a trace in traceroot.

### Troubleshooting

**No hook lines.** Check that the plugin and hooks are enabled and that the headless run uses the config where you approved the hooks.

**Hook failed before Node started.** Codex 0.178.0 [verifies plugin contents before launching the command](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/hooks/src/engine/command_runner.rs). Check `/hooks` for changed files and confirm Codex can read the plugin and write to `$CODEX_HOME/.hook-trust` (normally `~/.codex/.hook-trust`). If using an app-server client, inspect `hooks/list` for warnings and trust status. For a run through that client, check `hook/completed` under `params.run.entries` for error text.

**Hook completed without a trace.** Check `api_key` and `host_url` in the traceroot configuration.

## Images

By default, tool output is cut at `max_chars`, which also cuts any screenshot in it, and images attached to a prompt are left out of the trace. Set `capture_images` to `true` in `~/.codex/traceroot.json` (or `TRACEROOT_CODEX_CAPTURE_IMAGES=true`) to keep them. A project's `.codex/traceroot.json` can't turn this on, so a repository you open can't start sending your screen content. With it on:

- Tool output keeps PNG, JPEG, GIF and WebP images (`data:image/...;base64,` URLs) whole. `max_chars` applies to the rest of the output.
- Images attached to a prompt, in the same four formats, appear in the first model call's input. An image attached to a message you send while the turn is running appears in the input of the model call that follows it. The turn's input shows `[image: see first model call]` or `[image: see model call <n>]` in their place, where `<n>` is that call's `codex.step_index`, because the turn is sent again on every hook.
- When a tool's output is fed to the next model call, each image in it shows there as `[image: see tool call <call id>]` instead of a second copy. The tool span's metadata carries the matching `call_id`.
- An image larger than 5 MiB is replaced with `[image omitted: larger than 5 MiB]`. If a span would still be larger than 8 MiB, its largest images are replaced with `[image omitted: span larger than 8 MiB]` until it fits. Where a placeholder would point at an image replaced this way, it shows the same text instead.

Screenshots are stored as images only when your traceroot server has image extraction enabled for the project. On a self-hosted server, set `ATTACHMENT_ENABLED=true`, and optionally `ATTACHMENT_PROJECT_IDS` to a comma-separated list of the projects to enable it for. Without it, screenshots are stored inline in the span text. See [Images in span input and output](https://traceroot.ai/docs/tracing/data-capture#images-in-span-input-and-output) for the server's own limits and placeholders, and [Self-hosting](https://traceroot.ai/docs/developer/self-hosting#image-attachments) for its settings.

## Sending and retries

Each hook sends what it read in requests of up to `max_request_bytes`, one at a time, and records a span as sent (in `<transcript>.traceroot`) only once traceroot accepts the request carrying it. A request answered with 429, 502, 503 or 504 is retried a few times within the export's 10 s timeout, following `Retry-After`. Spans that still aren't accepted are sent by the session's next hook, after the next tool call or turn end.

A hook that hands its run to the lock holder starts the background drainer described in [Install](#install), as does a holder that exits with handed-off runs still waiting, because a run failed or it used its 15 s budget. Only one drainer runs per session. It retries a failed run after 1 s, 2 s, 4 s and so on, up to 15 s apart, starts no run after 90 s, and exits within 2 minutes; anything left is sent by the session's next hook. Set `debug` to see these steps on stderr.

## Privacy

Only what appears in your traces is sent to your traceroot host: prompts, tool inputs/outputs (which can include commands and file contents), model and token info, and git repo/branch. If your tools handle secrets, their inputs/outputs are part of the trace. With `capture_images` on, screenshots and other images in tool output, and images you attach to prompts, are sent too.

## License

Apache License 2.0 — see [LICENSE](LICENSE).
