# DSH feedback contract

Status: proposed. The plugin does not send feedback today, and this document adds no runtime behavior. It defines what a later implementation must do and what it needs from the traceroot backend first. Tracked in [traceroot#4579](https://github.com/traceroot-ai/traceroot/issues/4579).

Synthetic events are in [`test/fixtures/feedback-events.ts`](../test/fixtures/feedback-events.ts). The rules below are checked against a test-only model in [`test/feedback-contract.test.ts`](../test/feedback-contract.test.ts).

## Scope of the first version

Message ratings only: create, edit and delete of `positive` or `negative` on one assistant message.

Session remarks, notes and categories are not sent. They need a place to store free text and a session-level target, and neither exists yet.

## What DSH emits

| Event                     | Target                | Data                                                                                                   | Operation                                         |
| ------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `feedback/message-put`    | One assistant message | `sessionId`, `item` (`messageId`, `rating`, `note?`, `category?`, `version`, `createdAt`, `updatedAt`) | Create or edit, always the complete current value |
| `feedback/message-delete` | One assistant message | `sessionId`, `messageId`                                                                               | Delete                                            |
| `feedback/record`         | Whole session         | `text?`, `category?`                                                                                   | Create only. It has no ID, edit or delete         |

Checked by composing the published DSH packages for 0.2.3-alpha.4 and 0.4.0-rc.1 (session store, JSONL persistence, message feedback and command feedback) and recording `session/event`. Both versions behaved the same:

- Create and edit share one event type. Each change gets a new `version` and a higher `seq`.
- Repeating the same rating, deleting twice, or rating an unknown message emits nothing.
- Restoring a session emits no stored feedback. A later edit or delete continues the same `seq`.
- A fork copies parent feedback events, which keep the parent's `sessionId` and are not published again. Rating a copied message in the fork emits an event with the fork's own `sessionId`.

The web UI was not driven for this check. Message ratings are mounted only by the DSH web profile, which this plugin does not support yet ([#13](https://github.com/traceroot-ai/traceroot-dsh-plugin/issues/13)).

## Identity and target

- **Feedback key:** source `dsh`, `sessionId` and `messageId`. There is at most one current rating per key.
- **Revision:** the event `seq`. It orders changes to one key. `version` only supports equality checks, and timestamps can repeat, so neither is used for ordering.
- **Target:** the trace ID and LLM span ID created for the `assistant/message` event whose `data.message.id` equals `messageId`.
- **Mapping:** the plugin keeps a bounded, in-memory map from (`sessionId`, `messageId`) to the target. An entry is added only after that span has been handed to the exporter. The map holds IDs only, never content.

A target is never guessed from text, turn number or shared history. If a fork rates a message it inherited, the plugin has no target for it under the fork's session ID, so the rating is skipped. It is not attached to the parent's trace.

## Admission and consent

A change is sent only when all of these are true:

1. Tracing is enabled under the existing `TRACEROOT_ENABLED` and configuration rules.
2. Feedback sharing is enabled by its own launch setting, proposed as `TRACEROOT_DSH_SHARE_FEEDBACK`. It is off by default, read only from the trusted launch environment, and an invalid value keeps it off. A project file cannot enable it.
3. The event is live (`seq` is at or after both the inherited and first-live positions) and its `data.sessionId` is the emitting session.
4. The session is one the plugin traces. Subagent, side and unknown origins stay excluded.
5. The mapping has a target for the message.

Feedback never causes a span, turn or earlier conversation to be exported. This differs from DSH's own telemetry, where feedback authorizes upload of the session log up to that point. The two settings are independent, and this plugin does not change the DSH one.

**Content off:** a rating is not free text, so `TRACEROOT_CAPTURE_CONTENT=false` does not block it once sharing is enabled. Notes, categories and remarks are never sent in this version, whatever the content setting. If notes are added later, they must require both sharing and content capture, and need their own size limit.

## Actor and provenance

DSH feedback events record no actor, and a host plugin can also write them. The contract is therefore:

- **Actor: unknown.** The plugin must not send a shared placeholder, the DSH anonymous user ID, an OS user or a value taken from the API key.
- **Provenance: the DSH plugin.** The integration that delivered the rating is recorded separately from who gave it.

`author_id` on the current labels API means the end user who applied the label, so it must not carry either value.

## Delivery

- **Order:** one change in flight per key. While it is pending, a newer change replaces any older unsent one.
- **Duplicates:** resending the same key, revision and rating succeeds without another write. The same revision with a different rating is rejected.
- **Late changes:** the receiver ignores a revision lower than the one it holds. Ordering in the plugin is not enough, because a request that timed out can still arrive after a newer one.
- **Delete:** clears the rating but keeps the key and revision, so a late older rating cannot restore it. Deleting a rating that is not stored also succeeds.
- **Missing target:** ingest is asynchronous, so a recently exported span may not exist yet. Retry within the limits below, then drop the change.
- **Retry:** only for a missing target, a timeout, a connection failure, 429 or 5xx. Proposed limits are 5 attempts within 30 seconds with backoff, honoring `Retry-After` inside that window. Other 4xx responses are not retried.
- **Isolation:** feedback has its own bounded queue. A feedback failure never delays, drops or fails a trace export. Shutdown stops retries and does not extend the existing shutdown time.
- **Reporting:** dropped and skipped changes are counted. Warnings are rate limited and contain no IDs or content.

Delivery is best effort. Nothing is written to disk, so changes still queued when the process exits are lost.

## Limitations to accept or reject

These need a maintainer decision when this contract is reviewed. They are not accepted yet.

1. **Stale feedback after restart.** The mapping lives in one process. After a restart, an edit or delete of an earlier rating is skipped, and traceroot keeps showing the old value, including one the user deleted.
2. **Stale feedback after eviction.** The same happens within one process once the message's mapping entry has been evicted.
3. **Stale feedback after a dropped change.** If an edit or delete runs out of retries, the previous value remains.
4. **Revision reuse after a crash.** DSH publishes an event before it is flushed to disk. If the process crashes in between, the restored session can use that `seq` again, and a later change may be rejected as stale or conflicting.

Limits 1 and 2 come from needing the span for every change. They could be reduced if the backend accepts an edit or delete by feedback key alone and applies it only to an existing record. The plugin would then send IDs for feedback it may never have shared, so that needs its own consent decision.

## Backend prerequisite

No existing traceroot endpoint meets this contract. Storage is left open. Both options need the same core behavior:

- Set or clear one current rating per feedback key in a single atomic operation.
- Compare revisions as described under Delivery, and keep the revision after a delete.
- Accept an unknown actor, and store provenance separately.
- Check that the target belongs to the API key's project, and return distinct errors for a missing target and for invalid configuration.
- Remove the feedback when its trace is deleted or expires.

### Option A: labels

`POST /api/v1/public/labels` can already attach a project label to a trace or span, and labels appear in the trace viewer and filters. It is missing:

- **Replace and clear.** There is no public removal, and SDK assignments are not exclusive, so an edit leaves both values.
- **Ordering.** The idempotency key only recognizes an exact retry. A delayed older rating with its own key is still applied.
- **Unknown actor.** `author_id` is required.
- **Provenance.** The stored source only distinguishes human from SDK.
- **Distinct errors.** An undefined label and a missing target both return 404.

It also needs a decision on which label names represent the two ratings and who creates them, because a label must exist in the project before it is applied.

Smallest prerequisite: an API-key operation that sets or clears the label held by one feedback key, with the core behavior above.

### Option B: dedicated feedback

A separate record keyed by the feedback key, holding the target, rating, revision and provenance. It does not change what labels mean, and could later hold notes or a session target.

Smallest prerequisite: storage and an API-key write operation with the core behavior above, a way to read the current value back, and a place to show it in the trace viewer. Labels already have the last two.

Neither option maps ratings to evaluation scores. This document does not propose routes or payloads, and the requests in the tests are illustrative.

## Implementation scope

One plugin change, after the dependencies below:

- Record the message-to-span mapping when an LLM span is exported.
- Handle `feedback/message-put` and `feedback/message-delete` under the admission rules.
- Add the sharing setting, and a bounded feedback client with the delivery rules.
- Turn the contract tests into tests of that code, and add a real-host check on both supported versions.

Dependencies:

1. Maintainer decisions on storage, unknown actor and the limitations above.
2. The chosen backend prerequisite, as a separate issue in [traceroot-ai/traceroot](https://github.com/traceroot-ai/traceroot).
3. Web profile support in [#13](https://github.com/traceroot-ai/traceroot-dsh-plugin/issues/13), for ratings made through the DSH UI.
