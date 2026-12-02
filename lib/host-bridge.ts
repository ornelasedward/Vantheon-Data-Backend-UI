// Mini-app bridge (blueprint chat-to-app-handoff): how the symbol screen talks to a native host that embeds it,
// e.g. an iMessage extension. None exists here yet, so in a browser the bridge is unavailable.
export type BridgeMessage = { type: 'close' } | { type: 'collapse' } | { type: 'openExternal'; url: string };

export interface HostBridge {
  available: boolean;
  send(msg: BridgeMessage): void;
}

type NativeHandler = { postMessage(msg: BridgeMessage): void };
type HostWindow = { webkit?: { messageHandlers?: { marketChat?: NativeHandler } } };

export function hostBridge(): HostBridge {
  const handler = typeof window === 'undefined' ? undefined : (window as HostWindow).webkit?.messageHandlers?.marketChat;
  if (!handler) return { available: false, send: () => {} };
  return { available: true, send: (msg) => handler.postMessage(msg) };
}

// Tests: an available bridge that records each message.
export function createFakeBridge(): HostBridge & { sent: BridgeMessage[] } {
  const sent: BridgeMessage[] = [];
  return { available: true, sent, send: (msg) => void sent.push(msg) };
}
