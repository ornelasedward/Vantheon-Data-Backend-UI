'use client';

import { useEffect, useRef, useState } from 'react';
import { LogoMark } from '@/components/logo-mark';
import { QuoteCard } from '@/components/quote-card';
import { SymbolCard } from '@/components/symbol-card';
import { apiGet, apiPost } from '@/lib/api/client';
import type { AgentReply } from '@/lib/agent';
import type { Conversation } from '@/lib/conversation';
import { CHAT_ID, CHAT_SCROLL_KEY } from '@/lib/symbol-screen';

type Message = { role: 'user' | 'agent'; text: string; quote?: AgentReply['quote']; view?: AgentReply['view'] };
type ChatResponse = AgentReply & { conversationId: string; messageId: string };

const GREETING: Message = { role: 'agent', text: 'Ask me about a stock or crypto.' };
// One saved conversation per browser.
const CONVERSATION_KEY = 'mc:conversationId';

export default function ChatPage() {
  const [messages, setMessages] = useState<Message[]>([GREETING]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  // Where the list was when a card opened the symbol screen; restored once if this page mounts again.
  const savedScroll = useRef<number | null>(null);

  // Reload the saved conversation. The greeting shows until it arrives; a 404 forgets the id,
  // any other failure keeps it for next time.
  useEffect(() => {
    const saved = sessionStorage.getItem(CHAT_SCROLL_KEY);
    if (saved !== null) {
      sessionStorage.removeItem(CHAT_SCROLL_KEY);
      savedScroll.current = Number(saved);
    }
    const id = localStorage.getItem(CONVERSATION_KEY);
    if (!id) {
      savedScroll.current = null;
      return;
    }
    setConversationId(id);
    const controller = new AbortController();
    apiGet<Conversation>(`/api/conversations/${id}`, { signal: controller.signal }).then(({ data, status }) => {
      if (data) {
        // Keep anything sent while the reload was in flight.
        setMessages((m) => (m.length === 1 ? [GREETING, ...data.messages] : m));
        return;
      }
      if (controller.signal.aborted) return;
      // Nothing to restore the position in.
      savedScroll.current = null;
      if (status === 404) {
        localStorage.removeItem(CONVERSATION_KEY);
        setConversationId(null);
      }
    });
    return () => controller.abort();
  }, []);

  // Keep the newest message in view: after a reply, while thinking, and after a reload restores the list.
  // Coming back from the symbol screen, the saved position wins once the reloaded messages are in.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (savedScroll.current !== null && messages.length > 1) {
      list.scrollTop = savedScroll.current;
      savedScroll.current = null;
      return;
    }
    if (savedScroll.current === null) list.scrollTop = list.scrollHeight;
  }, [messages, busy]);

  function saveScroll() {
    if (listRef.current) sessionStorage.setItem(CHAT_SCROLL_KEY, String(listRef.current.scrollTop));
  }

  function remember(id: string | null) {
    if (id) localStorage.setItem(CONVERSATION_KEY, id);
    else localStorage.removeItem(CONVERSATION_KEY);
    setConversationId(id);
  }

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || busy) return;
    setInput('');
    setMessages((m) => [...m, { role: 'user', text }]);
    setBusy(true);
    const { data, code } = await apiPost<ChatResponse>('/api/chat', { message: text, conversationId: conversationId ?? undefined });
    let answer: Message;
    if (data) {
      remember(data.conversationId);
      answer = { role: 'agent', text: data.text, quote: data.quote, view: data.view };
    } else if (code === 'CONVERSATION_NOT_FOUND') {
      remember(null);
      answer = { role: 'agent', text: 'That conversation is gone. Send again to start a new one.' };
    } else {
      answer = { role: 'agent', text: 'Something went wrong. Try again.' };
    }
    setMessages((m) => [...m, answer]);
    setBusy(false);
  }

  return (
    <main id={CHAT_ID} className="mx-auto flex h-dvh max-w-md flex-col">
      <header className="flex items-center gap-2 border-b border-line px-4 py-3 font-semibold">
        <LogoMark className="size-5 text-accent" />
        Market Chat
      </header>
      <ol ref={listRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {messages.map((m, i) => (
          <li key={i} className={m.role === 'user' ? 'flex justify-end' : ''}>
            <div className={`max-w-[85%] rounded-2xl px-3 py-2 ${m.role === 'user' ? 'bg-accent text-white' : 'bg-panel'}`}>
              {m.text}
              {m.view ? <SymbolCard view={m.view} onOpen={saveScroll} /> : m.quote && <QuoteCard quote={m.quote} />}
            </div>
          </li>
        ))}
        {busy && <li className="text-sm text-muted">Thinking…</li>}
      </ol>
      <form onSubmit={send} className="flex gap-2 border-t border-line p-3">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="How is NVDA doing?"
          aria-label="Message"
          className="flex-1 rounded-full border border-line bg-panel px-4 py-2 outline-none focus:border-accent"
        />
        <button disabled={busy} className="rounded-full bg-accent px-4 py-2 font-medium text-white disabled:opacity-50">
          Send
        </button>
      </form>
    </main>
  );
}
