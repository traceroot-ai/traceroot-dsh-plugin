/**
 * Checks the rules in docs/feedback-contract.md against a test-only model and
 * receiver. The plugin does not send feedback yet, so only the last test runs
 * shipped plugin code.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { resolveConfig } from '../src/config.js';
import { createOtelRuntime } from '../src/otlp.js';
import { DshTraceBridge } from '../src/tracer.js';
import type { DshSession, DshSessionEvent } from '../src/types.js';
import {
  MESSAGE_ID,
  NOTE_SENTINEL,
  REMARK_SENTINEL,
  SESSION_ID,
  created,
  deleted,
  edited,
  forkedSession,
  inherited,
  remark,
  session,
  subagentSession,
} from './fixtures/feedback-events.js';

type Rating = 'positive' | 'negative';
type Outcome = 'applied' | 'duplicate' | 'stale' | 'conflict' | 'target_missing' | 'unavailable';

interface Target {
  traceId: string;
  spanId: string;
}

/** Illustrative only. This is not an existing traceroot API payload. */
interface Mutation {
  source: 'dsh';
  sessionId: string;
  messageId: string;
  revision: number;
  target: Target;
  rating: Rating | null;
}

const TARGET: Target = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) };
const MAX_ATTEMPTS = 3;

/** Smallest receiver behavior the contract needs from either storage option. */
class FakeReceiver {
  readonly requests: Mutation[] = [];
  readonly stored = new Map<string, { revision: number; rating: Rating | null }>();
  readonly spans = new Set([TARGET.spanId]);
  /** Called before a request is handled; true means it never arrived. */
  offline: (attempt: number) => boolean = () => false;

  send(mutation: Mutation): Outcome {
    this.requests.push(mutation);
    if (this.offline(this.requests.length)) return 'unavailable';
    return this.apply(mutation);
  }

  apply(mutation: Mutation): Outcome {
    if (!this.spans.has(mutation.target.spanId)) return 'target_missing';
    const key = keyOf(mutation.sessionId, mutation.messageId);
    const current = this.stored.get(key);
    if (current && mutation.revision < current.revision) return 'stale';
    if (current && mutation.revision === current.revision)
      return mutation.rating === current.rating ? 'duplicate' : 'conflict';
    // A delete keeps its revision so a late older put cannot restore the rating.
    this.stored.set(key, { revision: mutation.revision, rating: mutation.rating });
    return 'applied';
  }

  rating(sessionId = SESSION_ID, messageId = MESSAGE_ID): Rating | null | undefined {
    return this.stored.get(keyOf(sessionId, messageId))?.rating;
  }
}

function keyOf(sessionId: string, messageId: string): string {
  return JSON.stringify([sessionId, messageId]);
}

interface ModelOptions {
  tracing?: boolean;
  sharing?: boolean;
  maxTargets?: number;
}

/** Test-only model of the adapter rules, kept separate from the plugin runtime. */
class FeedbackModel {
  private readonly targets = new Map<string, Target>();
  private readonly pending = new Map<string, Mutation>();
  skipped = 0;
  dropped = 0;

  constructor(
    private readonly receiver: FakeReceiver,
    private readonly options: ModelOptions = {},
  ) {}

  private get active(): boolean {
    return this.options.tracing !== false && this.options.sharing === true;
  }

  onMessageExported(sessionId: string, messageId: string, target: Target): void {
    if (!this.active) return;
    this.targets.set(keyOf(sessionId, messageId), target);
    if (this.targets.size > (this.options.maxTargets ?? 8)) {
      this.targets.delete(this.targets.keys().next().value as string);
    }
  }

  onEvent(source: DshSession, event: DshSessionEvent): void {
    const origin = source.header?.origin;
    if (!this.active || (origin !== undefined && origin !== 'rewind')) return;
    if (event.seq < Math.max(source.inheritedEventCount ?? 0, source.firstLiveSeq ?? 0)) return;
    const mutation = this.toMutation(source, event);
    // Only the newest unsent change for one message is worth sending.
    if (mutation) this.pending.set(keyOf(mutation.sessionId, mutation.messageId), mutation);
  }

  private toMutation(source: DshSession, event: DshSessionEvent): Mutation | undefined {
    if (event.type !== 'feedback/message-put' && event.type !== 'feedback/message-delete') return;
    if (event.data.sessionId !== source.id) return;
    const item = event.data.item as { messageId: string; rating: Rating } | undefined;
    const messageId = item?.messageId ?? (event.data.messageId as string);
    const target = this.targets.get(keyOf(source.id, messageId));
    if (!target) {
      this.skipped++;
      return;
    }
    return {
      source: 'dsh',
      sessionId: source.id,
      messageId,
      revision: event.seq,
      target,
      rating: item?.rating ?? null,
    };
  }

  drain(): Outcome[] {
    const outcomes: Outcome[] = [];
    for (const [key, mutation] of this.pending) {
      this.pending.delete(key);
      let outcome: Outcome = 'unavailable';
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        outcome = this.receiver.send(mutation);
        if (outcome !== 'unavailable' && outcome !== 'target_missing') break;
      }
      if (outcome === 'unavailable' || outcome === 'target_missing') this.dropped++;
      outcomes.push(outcome);
    }
    return outcomes;
  }
}

function setup(options: ModelOptions = { sharing: true }) {
  const receiver = new FakeReceiver();
  const model = new FeedbackModel(receiver, options);
  model.onMessageExported(SESSION_ID, MESSAGE_ID, TARGET);
  const deliver = (event: DshSessionEvent, source: DshSession = session) => {
    model.onEvent(source, event);
    return model.drain();
  };
  return { receiver, model, deliver };
}

test('create, edit and delete leave one current value on the exported span', () => {
  const { receiver, deliver } = setup();

  assert.deepEqual(deliver(created), ['applied']);
  assert.equal(receiver.rating(), 'positive');
  assert.deepEqual(receiver.requests[0], {
    source: 'dsh',
    sessionId: SESSION_ID,
    messageId: MESSAGE_ID,
    revision: 10,
    target: TARGET,
    rating: 'positive',
  });

  assert.deepEqual(deliver(edited), ['applied']);
  assert.equal(receiver.rating(), 'negative');
  assert.deepEqual(deliver(deleted), ['applied']);
  assert.equal(receiver.rating(), null);
  assert.equal(receiver.stored.size, 1);
});

test('notes, categories, remarks and actor IDs never reach a request', () => {
  const { receiver, deliver } = setup();

  assert.deepEqual(deliver(edited), ['applied']);
  assert.deepEqual(deliver(remark), []);

  const body = JSON.stringify(receiver.requests);
  for (const secret of [NOTE_SENTINEL, REMARK_SENTINEL, 'task-result', 'author', 'actor'])
    assert.ok(!body.includes(secret), `request contains ${secret}`);
});

test('a repeated delivery is a duplicate, and a reused revision cannot change the value', () => {
  const { receiver, deliver } = setup();

  deliver(created);
  assert.deepEqual(deliver(created), ['duplicate']);
  assert.equal(receiver.apply({ ...receiver.requests[0], rating: 'negative' }), 'conflict');
  assert.equal(receiver.rating(), 'positive');
});

test('a timed-out older rating that arrives late cannot replace an edit or undo a delete', () => {
  const { receiver, model, deliver } = setup();
  receiver.offline = () => true;
  assert.deepEqual(deliver(created), ['unavailable']);
  assert.equal(model.dropped, 1);
  const late = receiver.requests[0];

  receiver.offline = () => false;
  deliver(edited);
  assert.equal(receiver.apply(late), 'stale');
  assert.equal(receiver.rating(), 'negative');

  deliver(deleted);
  assert.equal(receiver.apply(late), 'stale');
  assert.equal(receiver.rating(), null);
});

test('only the newest pending change for a message is sent', () => {
  const { receiver, model } = setup();

  for (const event of [created, edited, deleted]) model.onEvent(session, event);
  assert.deepEqual(model.drain(), ['applied']);
  assert.deepEqual(
    receiver.requests.map(({ revision, rating }) => ({ revision, rating })),
    [{ revision: 12, rating: null }],
  );
});

test('a target that is not ingested yet is retried, then dropped at the attempt limit', () => {
  const recovered = setup();
  recovered.receiver.spans.clear();
  recovered.receiver.offline = (attempt) => {
    if (attempt === 2) recovered.receiver.spans.add(TARGET.spanId);
    return false;
  };
  assert.deepEqual(recovered.deliver(created), ['applied']);
  assert.equal(recovered.receiver.requests.length, 2);
  assert.equal(recovered.model.dropped, 0);

  const missing = setup();
  missing.receiver.spans.clear();
  assert.deepEqual(missing.deliver(created), ['target_missing']);
  assert.equal(missing.receiver.requests.length, MAX_ATTEMPTS);
  assert.equal(missing.model.dropped, 1);
  assert.equal(missing.receiver.rating(), undefined);
});

test('feedback for a message that was never exported sends nothing', () => {
  const receiver = new FakeReceiver();
  const model = new FeedbackModel(receiver, { sharing: true });

  for (const event of [created, edited, deleted]) model.onEvent(session, event);
  assert.deepEqual(model.drain(), []);
  assert.deepEqual(receiver.requests, []);
  assert.equal(model.skipped, 3);
});

test('known limit: an edit or delete after restart leaves the remote rating stale', () => {
  const { receiver, deliver } = setup();
  deliver(created);

  const restarted = new FeedbackModel(receiver, { sharing: true });
  restarted.onEvent(session, edited);
  restarted.onEvent(session, deleted);
  assert.deepEqual(restarted.drain(), []);
  assert.equal(restarted.skipped, 2);
  assert.equal(receiver.rating(), 'positive');
});

test('known limit: an edit or delete after mapping eviction leaves the remote rating stale', () => {
  const { receiver, model, deliver } = setup({ sharing: true, maxTargets: 1 });
  deliver(created);

  model.onMessageExported(SESSION_ID, 'msg-newer', { ...TARGET, spanId: 'c'.repeat(16) });
  assert.deepEqual(deliver(edited), []);
  assert.deepEqual(deliver(deleted), []);
  assert.equal(model.skipped, 2);
  assert.equal(receiver.rating(), 'positive');
});

test('inherited and stored feedback, subagents and side sessions are ignored', () => {
  const { receiver, model, deliver } = setup();
  model.onMessageExported(forkedSession.id, MESSAGE_ID, TARGET);
  model.onMessageExported(subagentSession.id, MESSAGE_ID, TARGET);

  assert.deepEqual(deliver(inherited, forkedSession), []);
  // The payload's session ID alone also excludes it, without the sequence check.
  assert.deepEqual(deliver({ ...inherited, seq: 20 }, forkedSession), []);
  const childRating = { ...created, data: { ...created.data, sessionId: subagentSession.id } };
  assert.deepEqual(deliver(childRating, subagentSession), []);
  assert.deepEqual(deliver(childRating, { ...subagentSession, header: { origin: 'side' } }), []);
  assert.deepEqual(receiver.requests, []);

  const ownRating = { ...created, data: { ...created.data, sessionId: forkedSession.id } };
  // A stored event is ignored even when it belongs to this session.
  assert.deepEqual(deliver({ ...ownRating, seq: 6 }, forkedSession), []);
  assert.deepEqual(deliver(ownRating, forkedSession), ['applied']);
  assert.equal(receiver.rating(forkedSession.id), 'positive');
});

test('sharing is off by default and cannot override disabled tracing', () => {
  for (const options of [{}, { sharing: false }, { tracing: false, sharing: true }]) {
    const { receiver, deliver } = setup(options);
    for (const event of [created, edited, deleted, remark]) assert.deepEqual(deliver(event), []);
    assert.deepEqual(receiver.requests, []);
  }
});

test('the current plugin exports nothing for feedback events', () => {
  const exporter = new InMemorySpanExporter();
  const runtime = createOtelRuntime(
    resolveConfig({}, { TRACEROOT_ENABLED: 'true', TRACEROOT_API_KEY: 'test-key' }),
    new SimpleSpanProcessor(exporter),
  );
  const bridge = new DshTraceBridge(runtime, true);

  bridge.onSessionEvent(session, { seq: 1, time: 500, type: 'turn/start', data: { turn: 1 } });
  for (const event of [created, edited, deleted, remark]) bridge.onSessionEvent(session, event);
  bridge.onSessionEvent(session, { seq: 14, time: 5000, type: 'turn/end', data: { turn: 1 } });

  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 1);
  const exported = JSON.stringify(
    spans.map(({ name, attributes, events }) => [name, attributes, events]),
  );
  for (const secret of [NOTE_SENTINEL, REMARK_SENTINEL, MESSAGE_ID, 'feedback'])
    assert.ok(!exported.replaceAll(SESSION_ID, '').includes(secret), `span contains ${secret}`);
});
