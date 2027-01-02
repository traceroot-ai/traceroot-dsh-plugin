/**
 * Synthetic DSH feedback events for docs/feedback-contract.md. The shapes match
 * DSH 0.2.3-alpha.4 and 0.4.0-rc.1; every ID and text value here is made up.
 */
import type { DshSession, DshSessionEvent } from '../../src/types.js';

export const SESSION_ID = 'sess-feedback';
export const MESSAGE_ID = 'msg-answer';
export const NOTE_SENTINEL = 'private-note-sentinel';
export const REMARK_SENTINEL = 'private-remark-sentinel';

export const session: DshSession = { id: SESSION_ID, inheritedEventCount: 0, firstLiveSeq: 0 };

/** The fork starts with six copied parent events and its own inherited marker. */
export const forkedSession: DshSession = {
  id: 'sess-feedback-fork',
  inheritedEventCount: 6,
  firstLiveSeq: 7,
};

export const subagentSession: DshSession = {
  id: 'sess-feedback-child',
  header: { origin: 'subagent' },
  inheritedEventCount: 0,
  firstLiveSeq: 0,
};

/** Create and edit have the same event type. Only the version and values change. */
export const created: DshSessionEvent = {
  seq: 10,
  time: 1000,
  type: 'feedback/message-put',
  data: {
    sessionId: SESSION_ID,
    item: {
      messageId: MESSAGE_ID,
      rating: 'positive',
      version: '00000000-0000-4000-8000-000000000001',
      createdAt: 1000,
      updatedAt: 1000,
    },
  },
};

export const edited: DshSessionEvent = {
  seq: 11,
  time: 2000,
  type: 'feedback/message-put',
  data: {
    sessionId: SESSION_ID,
    item: {
      messageId: MESSAGE_ID,
      rating: 'negative',
      note: NOTE_SENTINEL,
      category: 'task-result',
      version: '00000000-0000-4000-8000-000000000002',
      createdAt: 1000,
      updatedAt: 2000,
    },
  },
};

export const deleted: DshSessionEvent = {
  seq: 12,
  time: 3000,
  type: 'feedback/message-delete',
  data: { sessionId: SESSION_ID, messageId: MESSAGE_ID },
};

/** A session remark has no ID, and DSH has no edit or delete event for it. */
export const remark: DshSessionEvent = {
  seq: 13,
  time: 4000,
  type: 'feedback/record',
  data: { text: REMARK_SENTINEL, category: 'other' },
};

/** Parent feedback copied into the fork keeps the parent's session ID. */
export const inherited: DshSessionEvent = { ...created, seq: 5 };
