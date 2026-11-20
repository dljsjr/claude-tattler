// Pending inbox for direct Tattler messages.
//
// Ported from sandpiper-ai `extensions/tattler/tattler-inbox.ts` and
// `tattler-inbox-persistence.ts`, without the Chorus message kind.
//
// This file has no engine or Node dependency, so it runs in the hooks sandbox
// and under any test runner.

export const AGENT_MESSAGE_KIND = 'tattler.agent-message.v0';

/**
 * - `pending`: waiting to be delivered.
 * - `reserved`: taken into a batch that has not been handed over yet.
 * - `handedToTurn`: handed to the engine; delivery is not confirmed yet.
 *
 * A delivered item leaves the inbox.
 */
export type PendingState = 'pending' | 'reserved' | 'handedToTurn';

export interface PendingMessage {
  readonly id: string;
  readonly from: string;
  readonly message: string;
}

export interface InboxItem {
  readonly key: string;
  readonly sequence: number;
  readonly state: PendingState;
  readonly batchId?: string;
  readonly message: PendingMessage;
}

export interface InboxBatch {
  readonly batchId: string;
  readonly items: readonly InboxItem[];
  /** The batch as the model reads it. */
  readonly text: string;
}

export interface InboxCounts {
  readonly pending: number;
  readonly reserved: number;
  readonly handedToTurn: number;
  readonly total: number;
}

export interface EnqueueResult {
  readonly accepted: boolean;
  readonly key: string;
}

export interface InboxSnapshotItem {
  readonly key: string;
  readonly sequence: number;
  readonly message: PendingMessage;
}

export interface InboxSnapshot {
  readonly version: 1;
  readonly items: readonly InboxSnapshotItem[];
}

export function pendingMessageKey(message: PendingMessage): string {
  return `${AGENT_MESSAGE_KIND}:${message.id}`;
}

export class PendingInbox {
  private readonly items = new Map<string, InboxItem>();
  private nextSequence = 0;
  private nextBatch = 0;

  clear(): void {
    this.items.clear();
    this.nextSequence = 0;
  }

  /** Adds a message. A message whose ID is already in the inbox is ignored. */
  enqueue(message: PendingMessage): EnqueueResult {
    const key = pendingMessageKey(message);
    if (this.items.has(key)) {
      return { accepted: false, key };
    }
    this.items.set(key, { key, sequence: this.nextSequence++, state: 'pending', message });
    return { accepted: true, key };
  }

  counts(): InboxCounts {
    let pending = 0;
    let reserved = 0;
    let handedToTurn = 0;
    for (const item of this.items.values()) {
      if (item.state === 'pending') pending++;
      if (item.state === 'reserved') reserved++;
      if (item.state === 'handedToTurn') handedToTurn++;
    }
    return { pending, reserved, handedToTurn, total: this.items.size };
  }

  /** All items in arrival order. */
  snapshot(): readonly InboxItem[] {
    return [...this.items.values()].sort((a, b) => a.sequence - b.sequence);
  }

  pendingMessages(): readonly PendingMessage[] {
    return this.snapshot()
      .filter((item) => item.state === 'pending')
      .map((item) => item.message);
  }

  /**
   * Takes pending items, oldest first, into one batch. The batch stops before
   * the item that would take its text past `maxChars`; it always holds at
   * least one item. Returns undefined when none is pending.
   */
  reserveBatch(maxChars: number = Number.POSITIVE_INFINITY): InboxBatch | undefined {
    const pendingItems = this.snapshot().filter((item) => item.state === 'pending');
    if (pendingItems.length === 0) {
      return undefined;
    }
    const batchId = `tattler-batch-${++this.nextBatch}`;
    const items: InboxItem[] = [];
    let length = formatInboxBatch([]).length;
    for (const item of pendingItems) {
      length += formatMessageLine(item.message).length + 1;
      if (items.length > 0 && length > maxChars) {
        break;
      }
      items.push({ ...item, state: 'reserved', batchId });
    }
    for (const item of items) {
      this.items.set(item.key, item);
    }
    return { batchId, items, text: formatInboxBatch(items.map((item) => item.message)) };
  }

  /** Removes the oldest pending item and returns its message. Used to keep the inbox bounded. */
  dropOldestPending(): PendingMessage | undefined {
    const oldest = this.snapshot().find((item) => item.state === 'pending');
    if (!oldest) {
      return undefined;
    }
    this.items.delete(oldest.key);
    return oldest.message;
  }

  markBatchHandedToTurn(batchId: string): void {
    for (const item of this.items.values()) {
      if (item.state === 'reserved' && item.batchId === batchId) {
        this.items.set(item.key, { ...item, state: 'handedToTurn' });
      }
    }
  }

  /** Removes the batch's items. Returns how many were removed. */
  markBatchDelivered(batchId: string): number {
    let removed = 0;
    for (const item of this.items.values()) {
      if ((item.state === 'reserved' || item.state === 'handedToTurn') && item.batchId === batchId) {
        this.items.delete(item.key);
        removed++;
      }
    }
    return removed;
  }

  /** Returns the batch's items to `pending`. Returns how many were released. */
  releaseBatch(batchId: string): number {
    let released = 0;
    for (const item of this.items.values()) {
      if ((item.state === 'reserved' || item.state === 'handedToTurn') && item.batchId === batchId) {
        this.items.set(item.key, { key: item.key, sequence: item.sequence, state: 'pending', message: item.message });
        released++;
      }
    }
    return released;
  }

  /** Every undelivered item, whatever its state. This is what a restart restores. */
  toSnapshot(): InboxSnapshot {
    return {
      version: 1,
      items: this.snapshot().map((item) => ({ key: item.key, sequence: item.sequence, message: item.message })),
    };
  }

  /** Replaces the contents with a stored snapshot. Every restored item is `pending`. */
  restore(snapshot: unknown): void {
    this.clear();
    if (!isInboxSnapshot(snapshot)) {
      return;
    }
    for (const item of [...snapshot.items].sort((a, b) => a.sequence - b.sequence)) {
      this.enqueue(item.message);
    }
  }
}

function isPendingMessage(value: unknown): value is PendingMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const message = value as Partial<PendingMessage>;
  return typeof message.id === 'string' && typeof message.from === 'string' && typeof message.message === 'string';
}

export function isInboxSnapshot(value: unknown): value is InboxSnapshot {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const snapshot = value as Partial<InboxSnapshot>;
  return (
    snapshot.version === 1 &&
    Array.isArray(snapshot.items) &&
    snapshot.items.every(
      (item: Partial<InboxSnapshotItem> | null) =>
        typeof item === 'object' &&
        item !== null &&
        typeof item.key === 'string' &&
        typeof item.sequence === 'number' &&
        isPendingMessage(item.message),
    )
  );
}

export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * The batch format Sandpiper agents read. `visibility="hidden"` tells the
 * model that the person does not see these messages.
 */
export function formatInboxBatch(messages: readonly PendingMessage[]): string {
  return [
    `<tattler_inbox pending="${messages.length}" visibility="hidden">`,
    ...messages.map(formatMessageLine),
    '</tattler_inbox>',
  ].join('\n');
}

function formatMessageLine(message: PendingMessage): string {
  return `  <message from="${escapeXml(message.from)}" id="${escapeXml(message.id)}">${escapeXml(message.message)}</message>`;
}

/** UTF-8 byte length without `Buffer` or `TextEncoder`. */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const char of value) {
    const codePoint = char.codePointAt(0) as number;
    bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
  }
  return bytes;
}
