'use client';

import { useState } from 'react';
import { QuoteCard } from '@/components/quote-card';
import { SymbolCard } from '@/components/symbol-card';
import type { AgentReply } from '@/lib/agent';

type Message = { role: 'user' | 'agent'; text: string; quote?: AgentReply['quote']; view?: AgentReply['view'] };

export default function ChatPage() {
  const [messages, setMessages] = useState<Message[]>([
    { role: 'agent', text: 'Ask me about a stock or crypto.' },
  ]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || busy) return;
    setInput('');
    setMessages((m) => [...m, { role: 'user', text }]);
    setBusy(true);
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: text }),
      });
      const data: AgentReply = await res.json();
      setMessages((m) => [...m, { role: 'agent', ...data }]);
    } catch {
      setMessages((m) => [...m, { role: 'agent', text: 'Something went wrong. Try again.' }]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex h-dvh max-w-md flex-col">
      <header className="border-b border-line px-4 py-3 font-semibold">Market Chat</header>
      <ol className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {messages.map((m, i) => (
          <li key={i} className={m.role === 'user' ? 'flex justify-end' : ''}>
            <div className={`max-w-[85%] rounded-2xl px-3 py-2 ${m.role === 'user' ? 'bg-accent text-white' : 'bg-panel'}`}>
              {m.text}
              {m.view ? <SymbolCard view={m.view} /> : m.quote && <QuoteCard quote={m.quote} />}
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
