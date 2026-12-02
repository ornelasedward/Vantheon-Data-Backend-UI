import { SymbolScreen } from '@/components/symbol-screen';

// Opened from the chat (soft navigation): the symbol screen over the still-mounted chat. It slides up
// below md (.sheet-up in app/globals.css) and fills the viewport like a page on desktop.
export default async function SymbolSheet({ params }: { params: Promise<{ symbol: string }> }) {
  const { symbol } = await params;
  return (
    <div className="sheet-up fixed inset-0 z-40 overflow-y-auto bg-surface">
      <SymbolScreen symbol={symbol.toUpperCase()} mode="sheet" />
    </div>
  );
}
