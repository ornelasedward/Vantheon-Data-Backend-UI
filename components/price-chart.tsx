'use client';

import { useRef, useState } from 'react';
import { Range, type Candle } from '@/lib/candles';

const W = 300;
const H = 100;

function linePath(bars: Candle[]) {
  const closes = bars.map((b) => b.c);
  const min = Math.min(...closes);
  const span = Math.max(...closes) - min || 1;
  return closes
    .map((c, i) => `${i === 0 ? 'M' : 'L'}${((i / (closes.length - 1)) * W).toFixed(1)},${(H - ((c - min) / span) * H).toFixed(1)}`)
    .join(' ');
}

export function PriceChart({ symbol, range: initialRange, bars: initialBars }: { symbol: string; range: Range; bars: Candle[] }) {
  const [range, setRange] = useState(initialRange);
  const [bars, setBars] = useState(initialBars);
  const [pending, setPending] = useState<Range | null>(null);
  const [failed, setFailed] = useState<Range | null>(null);
  const latest = useRef(0);

  async function load(next: Range) {
    const id = ++latest.current;
    setPending(next);
    setFailed(null);
    try {
      const res = await fetch(`/api/symbols/${symbol}/bars?range=${next}`);
      if (!res.ok) throw new Error(`bars request failed: ${res.status}`);
      const data: Candle[] = await res.json();
      if (id !== latest.current) return;
      setBars(data);
      setRange(next);
    } catch {
      if (id === latest.current) setFailed(next);
    } finally {
      if (id === latest.current) setPending(null);
    }
  }

  const selected = pending ?? failed ?? range;
  const up = bars.at(-1)!.c >= bars[0].o;

  return (
    <div className="mt-2">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`${symbol} ${range} price chart`}
        className={`h-24 w-full ${up ? 'text-up' : 'text-down'} ${pending ? 'opacity-40' : ''}`}
      >
        <path d={linePath(bars)} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      </svg>
      {failed && (
        <div className="mt-1 flex items-center gap-2 text-xs text-down">
          Couldn&apos;t load {failed} chart
          <button onClick={() => load(failed)} className="rounded-full border border-line px-2 py-0.5 text-ink">
            Retry
          </button>
        </div>
      )}
      <div role="tablist" aria-label="Chart range" className="mt-2 flex gap-1">
        {Range.options.map((r) => (
          <button
            key={r}
            role="tab"
            aria-selected={r === selected}
            aria-busy={r === pending}
            onClick={() => r !== selected && load(r)}
            className={`flex-1 rounded-full px-2 py-1 text-xs font-medium ${r === selected ? 'bg-line text-ink' : 'text-muted'} ${r === pending ? 'animate-pulse' : ''}`}
          >
            {r}
          </button>
        ))}
      </div>
    </div>
  );
}
