# tracing

The Codex plugin that traces OpenAI Codex sessions to [traceroot](https://traceroot.ai).

```bash
codex plugin marketplace add traceroot-ai/traceroot-codex-plugin
codex plugin add tracing@traceroot-codex-plugin
codex features enable hooks
```

Then add your API key to `~/.codex/traceroot.json`:

```json
{
  "enabled": true,
  "api_key": "your-key-from-app.traceroot.ai"
}
```

Codex asks you to review and trust the plugin's hooks before they run. The [full README](https://github.com/traceroot-ai/traceroot-codex-plugin#readme) covers what you are trusting, all settings, headless runs, retries and what is sent to your traceroot host.

Source is in [`src/`](src/). Codex runs the committed bundle, `dist/index.mjs`.

## License

Apache License 2.0, see [LICENSE](https://github.com/traceroot-ai/traceroot-codex-plugin/blob/main/LICENSE).
