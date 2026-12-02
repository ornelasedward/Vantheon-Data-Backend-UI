import { describe, expect, it } from 'vitest';
import { reply } from '@/lib/agent';
import { Conversation } from '@/lib/conversation';
import { openDatabase } from '../db/client';
import { migrate } from '../db/migrate';
import { ApiError } from '../errors';
import { createConversationsService } from './conversations';

const NOW = new Date('2026-12-01T15:00:00.000Z');

function setup() {
  const db = openDatabase(':memory:');
  migrate(db);
  const warnings: { obj: object; msg: string }[] = [];
  const log = { warn: (obj: object, msg: string) => void warnings.push({ obj, msg }) };
  return { db, warnings, service: createConversationsService(db, () => NOW, log) };
}

function expectNotFound(fn: () => unknown) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
    expect((err as ApiError).code).toBe('CONVERSATION_NOT_FOUND');
    return;
  }
  throw new Error('expected CONVERSATION_NOT_FOUND');
}

describe('conversations service', () => {
  it('round-trips an exchange with its card', () => {
    const { db, service } = setup();
    const answer = reply('how is NVDA doing?');
    expect(answer.view).toBeDefined();
    const { conversationId, messageId } = service.append(undefined, 'how is NVDA doing?', answer);

    const conversation = Conversation.parse(service.get(conversationId));
    expect(conversation.id).toBe(conversationId);
    expect(conversation.createdAt).toBe(NOW.toISOString());
    expect(conversation.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'how is NVDA doing?'],
      ['agent', answer.text],
    ]);
    const agent = conversation.messages[1];
    expect(agent.id).toBe(messageId);
    expect(agent.view).toEqual(answer.view);
    expect(agent.quote).toEqual(answer.quote);
    expect(agent.quote?.source).toBe(answer.view!.quote.source);
    expect(agent.quote?.asOf).toBe(answer.view!.quote.asOf);

    const row = db.prepare('SELECT card_type, card_source, card_as_of FROM messages WHERE id = ?').get(messageId);
    expect(row).toEqual({ card_type: 'view', card_source: answer.view!.quote.source, card_as_of: answer.view!.quote.asOf });
  });

  it('continues a conversation in order and saves replies without a card', () => {
    const { service } = setup();
    const { conversationId } = service.append(undefined, 'hi', reply('hi'));
    expect(service.append(conversationId, 'and TSLA?', reply('and TSLA?')).conversationId).toBe(conversationId);
    const messages = service.get(conversationId).messages;
    expect(messages.map((m) => m.text.slice(0, 9))).toEqual(['hi', 'I can loo', 'and TSLA?', 'Tesla Inc']);
    expect(messages[1].quote).toBeUndefined();
    expect(messages[1].view).toBeUndefined();
    expect(messages[3].view?.quote.symbol).toBe('TSLA');
  });

  it('loads a view stored before prevClose existed', () => {
    const { db, service } = setup();
    const answer = reply('how is NVDA doing?');
    expect(answer.view?.prevClose).toBeDefined();
    const { conversationId, messageId } = service.append(undefined, 'how is NVDA doing?', answer);
    const { prevClose: _, ...old } = answer.view!;
    db.prepare('UPDATE messages SET card_json = ? WHERE id = ?').run(JSON.stringify(old), messageId);
    const agent = service.get(conversationId).messages[1];
    expect(agent.view).toEqual(old);
    expect(agent.view?.prevClose).toBeUndefined();
  });

  it('returns every message when one stored card no longer parses', () => {
    const { db, warnings, service } = setup();
    const nvda = reply('how is NVDA doing?');
    const { conversationId, messageId } = service.append(undefined, 'how is NVDA doing?', nvda);
    service.append(conversationId, 'and TSLA?', reply('and TSLA?'));
    const { summary: _, ...broken } = nvda.view!;
    db.prepare('UPDATE messages SET card_json = ? WHERE id = ?').run(JSON.stringify(broken), messageId);

    const conversation = Conversation.parse(service.get(conversationId));
    expect(conversation.messages).toHaveLength(4);
    const agent = conversation.messages[1];
    expect(agent).toEqual({ id: messageId, role: 'agent', text: nvda.text, createdAt: NOW.toISOString() });
    expect(conversation.messages[3].view?.quote.symbol).toBe('TSLA');
    expect(warnings).toEqual([{ obj: { messageId, cardType: 'view' }, msg: expect.any(String) }]);
  });

  it('drops a stored card that is not JSON, or a quote card that no longer parses', () => {
    const { db, warnings, service } = setup();
    const { conversationId, messageId } = service.append(undefined, 'how is NVDA doing?', reply('how is NVDA doing?'));
    db.prepare("UPDATE messages SET card_json = 'not json' WHERE id = ?").run(messageId);
    expect(service.get(conversationId).messages[1].view).toBeUndefined();
    db.prepare("UPDATE messages SET card_type = 'quote', card_json = '{}' WHERE id = ?").run(messageId);
    expect(service.get(conversationId).messages[1].quote).toBeUndefined();
    expect(warnings.map((w) => w.obj)).toEqual([
      { messageId, cardType: 'view' },
      { messageId, cardType: 'quote' },
    ]);
  });

  it('soft-deleted conversation disappears', () => {
    const { service } = setup();
    const { conversationId } = service.append(undefined, 'how is NVDA doing?', reply('how is NVDA doing?'));
    service.softDelete(conversationId);
    expectNotFound(() => service.get(conversationId));
    expectNotFound(() => service.append(conversationId, 'still there?', reply('still there?')));
  });

  it('writes nothing for an unknown conversation id', () => {
    const { db, service } = setup();
    expectNotFound(() => service.append(crypto.randomUUID(), 'hi', reply('hi')));
    expect(db.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 0 });
  });

  it('rejects the role CHECK', () => {
    const { db, service } = setup();
    const { conversationId } = service.append(undefined, 'hi', reply('hi'));
    expect(() =>
      db
        .prepare("INSERT INTO messages (id, conversation_id, position, role, text) VALUES (?, ?, 99, 'system', 'x')")
        .run(crypto.randomUUID(), conversationId),
    ).toThrow(/CHECK constraint failed/);
  });
});
