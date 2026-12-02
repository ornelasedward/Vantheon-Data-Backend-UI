import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentReply } from '@/lib/agent';
import type { ChatMessage, Conversation } from '@/lib/conversation';
import { Quote } from '@/lib/market';
import { SymbolView } from '@/lib/symbol-view';
import { nowIso } from '../db/client';
import { ApiError } from '../errors';

export type ConversationsService = ReturnType<typeof createConversationsService>;

// GET returns the newest messages up to this many, oldest first.
const MAX_MESSAGES = 500;

const notFound = () => new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found');

type MessageRow = {
  id: string;
  role: 'user' | 'agent';
  text: string;
  card_type: 'quote' | 'view' | null;
  card_json: string | null;
  created_at: string;
};

// The card as shown: the view when there is one (it holds its quote), else the quote.
function cardOf(reply: AgentReply) {
  if (reply.view) {
    const view = SymbolView.parse(reply.view);
    return { type: 'view', json: JSON.stringify(view), source: view.quote.source, asOf: view.quote.asOf };
  }
  if (reply.quote) {
    const quote = Quote.parse(reply.quote);
    return { type: 'quote', json: JSON.stringify(quote), source: quote.source, asOf: quote.asOf };
  }
  return null;
}

type Log = { warn(obj: object, msg: string): void };

// The card is best effort on read: one that no longer parses is dropped (and logged), never fails the chat.
function toMessage(row: MessageRow, log?: Log): ChatMessage {
  const message: ChatMessage = { id: row.id, role: row.role, text: row.text, createdAt: row.created_at };
  if (row.card_type === null) return message;
  let json: unknown;
  try {
    json = JSON.parse(row.card_json!);
  } catch {
    json = undefined;
  }
  if (row.card_type === 'view') {
    const view = SymbolView.safeParse(json);
    if (view.success) return { ...message, quote: view.data.quote, view: view.data };
  } else {
    const quote = Quote.safeParse(json);
    if (quote.success) return { ...message, quote: quote.data };
  }
  // Ids only: card_json and text are private.
  log?.warn({ messageId: row.id, cardType: row.card_type }, 'conversation: stored card unreadable, sent without it');
  return message;
}

// Chat history in SQLite. Private data: never cached. No repository layer; SQL with ? parameters only.
export function createConversationsService(db: DatabaseSync, now: () => Date, log?: Log) {
  const liveConversation = (id: string) =>
    db.prepare('SELECT id, created_at, updated_at FROM conversations WHERE id = ? AND deleted_at IS NULL').get(id) as
      | { id: string; created_at: string; updated_at: string }
      | undefined;

  function transaction<T>(fn: () => T): T {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  return {
    // Saves one exchange (the user message and the agent reply) into a new or existing conversation.
    append(conversationId: string | undefined, user: string, reply: AgentReply): { conversationId: string; messageId: string } {
      const card = cardOf(reply);
      return transaction(() => {
        const at = nowIso(now);
        let id = conversationId;
        if (id === undefined) {
          id = randomUUID();
          db.prepare('INSERT INTO conversations (id, created_at, updated_at) VALUES (?, ?, ?)').run(id, at, at);
        } else {
          if (!liveConversation(id)) throw notFound();
          db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(at, id);
        }
        const { next } = db
          .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM messages WHERE conversation_id = ?')
          .get(id) as { next: number };
        const insert = db.prepare(
          `INSERT INTO messages (id, conversation_id, position, role, text, card_type, card_json, card_source, card_as_of, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        insert.run(randomUUID(), id, next, 'user', user, null, null, null, null, at, at);
        const messageId = randomUUID();
        insert.run(messageId, id, next + 1, 'agent', reply.text, card?.type ?? null, card?.json ?? null, card?.source ?? null, card?.asOf ?? null, at, at);
        return { conversationId: id, messageId };
      });
    },

    get(id: string): Conversation {
      const conversation = liveConversation(id);
      if (!conversation) throw notFound();
      const rows = db
        .prepare(
          `SELECT * FROM (
             SELECT id, role, text, card_type, card_json, created_at, position FROM messages
             WHERE conversation_id = ? AND deleted_at IS NULL ORDER BY position DESC LIMIT ?
           ) ORDER BY position ASC`,
        )
        .all(id, MAX_MESSAGES) as MessageRow[];
      return {
        id: conversation.id,
        createdAt: conversation.created_at,
        updatedAt: conversation.updated_at,
        messages: rows.map((row) => toMessage(row, log)),
      };
    },

    // Not routed yet (no delete endpoint); used by tests.
    softDelete(id: string): void {
      const at = nowIso(now);
      db.prepare('UPDATE conversations SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL').run(at, at, id);
    },
  };
}
