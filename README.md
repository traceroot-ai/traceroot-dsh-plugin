# traceroot-dsh-plugin

[![npm version](https://img.shields.io/npm/v/%40traceroot-ai%2Fdeepseek-harness)](https://www.npmjs.com/package/@traceroot-ai/deepseek-harness)

traceroot plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that sends per-turn traces to [traceroot](https://traceroot.ai).

Each trace contains model calls, tool executions and token usage, grouped by the DSH session ID.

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

## Export limits

Each plugin instance keeps up to 1,024 ended spans and an estimated 8 MiB of export data across the SDK buffer, queued batches and the active request. The shutdown summary reports drops separately from failed or uncertain deliveries.

The exporter drops the newest child span if admitting it would push the total above 7.5 MiB. This keeps 512 KiB available for turn roots, which end last, enough for several roots with large inputs and outputs. Roots still count toward the 1,024-span and 8 MiB limits.

The estimate charges the larger of UTF-8 and UTF-16 byte lengths for text, including names, attributes, status messages, events, links and resource and scope metadata. It adds 512 bytes per span, 128 per event or link, 64 per attribute and 32 per array element for scalar values and framing. This budget is separate from the bridge’s 2 MiB live text limit and does not cap process memory (RSS).

The exporter splits batches above a 512 KiB estimate before protobuf encoding. It compresses one request at a time, with at most 256 KiB of protobuf input and a 512 KiB gzip output limit. A single span above the 512 KiB estimate is rejected before encoding, even if its protobuf would fit. A span whose protobuf exceeds 256 KiB is also rejected.

---

## License

Apache-2.0
