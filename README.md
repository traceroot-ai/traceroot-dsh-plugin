# traceroot-dsh-plugin

Observability plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that sends per-turn traces to [traceroot](https://traceroot.ai).

Each observed ordinary top-level turn becomes an `AGENT` trace with settled `LLM` attempts and paired `TOOL` spans, grouped by the DSH session ID. The package is `@traceroot-ai/deepseek-harness`.

---

## Installation

Validated target: Linux x86-64, DSH 0.2.3-alpha.4, Node 24.22.3 or 24.23.0, pnpm 12.28.0, headless profile.

### From npm

The initial npm release is pending. Once published, install the package through DSH so its bundled Cordis patch is activated:

```bash
dsh plugin --profile headless add @traceroot-ai/deepseek-harness@0.1.0 --strict-peer-dependencies --ignore-scripts
```

Use the source installation below until that version is available.

### From source

From a checkout of this repository, build a local package and install it through the DSH plugin command:

```bash
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm run build
pnpm pack
dsh plugin --profile headless add ./traceroot-ai-deepseek-harness-0.1.0.tgz --strict-peer-dependencies --ignore-scripts
```

---

## Configuration

Set the following environment variables before starting DSH:

| Variable | Required | Description |
|---|---|---|
| `TRACEROOT_API_KEY` | Yes | Your traceroot API key from [app.traceroot.ai](https://app.traceroot.ai). Missing credentials disable tracing. |
| `TRACEROOT_HOST_URL` | No | traceroot base URL. Defaults to `https://app.traceroot.ai`. Use an HTTPS origin, or loopback HTTP for local testing. Redirects are rejected. |
| `TRACEROOT_CAPTURE_CONTENT` | No | Set to `true` to capture bounded text and tool I/O. Off by default. |
| `TRACEROOT_ENVIRONMENT` | No | Environment tag used when the plugin's `environment` setting is absent. |

Example (add to `~/.zshrc`, `~/.bashrc`, or your shell profile):

```bash
export TRACEROOT_API_KEY="your-key-from-app.traceroot.ai"
# Optional: only needed for self-hosted deployments
# export TRACEROOT_HOST_URL="https://your-traceroot.example.com"
# Optional: capture text and tool I/O
# export TRACEROOT_CAPTURE_CONTENT=true
```

Restart DSH, or open a new terminal session, after setting the variables. Credentials, destination and content capture come only from the launching environment. Plugin configuration containing `apiKey` or `hostUrl` is rejected; configuration cannot enable content capture. Set the plugin's `enabled: false` to disable tracing explicitly.

---

## Privacy

By default only metadata and usage are captured. Content opt-in includes user and assistant text, tool arguments and successful tool results, bounded to 4,096 UTF-8 bytes per field. These fields can contain prompts, commands and file contents. Reasoning, system instructions, raw error results and images are excluded.

---

## Sending and accounting

The plugin exports gzip-compressed OTLP protobuf through serial requests with bounded in-memory buffering. Export failure, overflow or abrupt process exit can lose spans. Shutdown attempts to drain within ten seconds. There is no persisted retry queue or exactly-once delivery.

Usage is recorded once per settled attempt with complete reported counts, including failed attempts. Unsettled or incomplete accounting is excluded and marked where observable, so totals can be partial. Cached input is accounted separately from uncached input. The plugin sends no cost.

Inherited history, side sessions and subagent sessions are excluded. Ordinary forks capture new live turns without replaying their inherited history.

---

## Development

```bash
pnpm run typecheck
pnpm run build
pnpm test
pnpm test:package
```

`test:package` builds a tarball, checks its contents, imports it from a clean npm consumer, installs it with the pinned DSH CLI in an isolated headless profile, and runs an npm publication dry-run. It needs network access but no model or ingest credentials. `npm pack` also builds automatically through `prepack`.

For releases, prepare and review a version bump in `package.json` and the installation command above, merge it to `main`, and tag that commit as `v<version>`. Publish the reviewed GitHub release to start `Publish npm Package`; stable versions use `latest`, while prereleases use `next`. The workflow verifies the package before publishing it with npm trusted publishing and provenance. A failed publish can be retried with `publish.yml`'s manual dispatch for the existing release tag.

The first npm publication requires a maintainer with access to the `@traceroot-ai` scope. Subsequent releases require an npm trusted publisher bound to this repository's `publish.yml` workflow and a protected `npm` GitHub environment. No npm token is stored in the workflow.

---

## License

Apache License 2.0 — see [LICENSE](LICENSE).
