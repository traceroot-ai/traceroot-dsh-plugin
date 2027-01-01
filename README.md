# traceroot-dsh-plugin

[![npm version](https://img.shields.io/npm/v/%40traceroot-ai%2Fdeepseek-harness)](https://www.npmjs.com/package/@traceroot-ai/deepseek-harness)

traceroot plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that sends per-turn traces to [traceroot](https://traceroot.ai).

Each trace contains model calls, tool executions and token usage, grouped by the DSH session ID. Local turns in a Git repository also attach commit SHA and GitHub `owner/repository` metadata.

---

## Installation

Install [@traceroot-ai/deepseek-harness](https://www.npmjs.com/package/@traceroot-ai/deepseek-harness) from npm:

```bash
dsh plugin --profile headless add @traceroot-ai/deepseek-harness --strict-peer-dependencies --ignore-scripts
```

Use the headless profile when running DSH with this plugin.

---

## Configuration

Tracing is opt-in. Set the following environment variables before starting DSH:

| Variable                    | Required | Description                                                                                                |
| --------------------------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `TRACEROOT_ENABLED`         | Yes      | Set to `true` to enable tracing. Off by default.                                                           |
| `TRACEROOT_API_KEY`         | Yes      | Your traceroot API key. Find it at [app.traceroot.ai](https://app.traceroot.ai) under Settings > API Keys. |
| `TRACEROOT_HOST_URL`        | No       | traceroot base URL. Defaults to `https://app.traceroot.ai`. Set this only when self-hosting.               |
| `TRACEROOT_CAPTURE_CONTENT` | No       | Captures text and tool I/O by default. Set to `false` to disable content capture.                          |

Example (add to `~/.zshrc`, `~/.bashrc`, or your shell profile):

```bash
export TRACEROOT_ENABLED=true
export TRACEROOT_API_KEY="tr-..."
# Optional: only needed for self-hosted deployments
# export TRACEROOT_HOST_URL="https://your-traceroot.example.com"
# Optional: disable text and tool I/O capture
# export TRACEROOT_CAPTURE_CONTENT=false
```

Restart DSH, or open a new terminal session, after setting the variables.

---

## License

Apache-2.0
