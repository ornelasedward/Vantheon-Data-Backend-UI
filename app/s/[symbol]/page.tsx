import { SymbolScreen } from '@/components/symbol-screen';

// Direct load or shared link: the symbol screen as its own page.
export default async function SymbolPage({ params }: { params: Promise<{ symbol: string }> }) {
  const { symbol } = await params;
  return (
    <main className="min-h-dvh">
      <SymbolScreen symbol={symbol.toUpperCase()} mode="page" />
    </main>
  );
}
