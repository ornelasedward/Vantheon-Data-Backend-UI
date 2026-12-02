'use client';

import { useRef, useState } from 'react';
import { apiGet } from '@/lib/api/client';
import { Range, type Candle } from '@/lib/candles';
import { mergeBar } from '@/lib/live/live-quote';

const W = 300;
const H = 100;

// Price to SVG y, over the closes and any reference line drawn with them.
function yScale(values: number[]) {
  const min = Math.min(...values);
  const span = Math.max(...values) - min || 1;
  return (v: number) => (H - ((v - min) / span) * H).toFixed(1);
}

function linePath(bars: Candle[], y: (v: number) => string) {
  return bars.map((b, i) => `${i === 0 ? 'M' : 'L'}${((i / (bars.length - 1)) * W).toFixed(1)},${y(b.c)}`).join(' ');
}

// liveBar: the forming 1D bar from the market hub, merged by t while the 1D range is shown.
export function PriceChart({
  symbol,
  range: initialRange,
  bars: initialBars,
  liveBar,
  prevClose,
}: {
  symbol: string;
  range: Range;
  bars: Candle[];
  liveBar?: Candle;
  prevClose?: number;
}) {
  const [range, setRange] = useState(initialRange);
  const [bars, setBars] = useState(initialBars);
  const [pending, setPending] = useState<Range | null>(null);
  const [failed, setFailed] = useState<Range | null>(null);
  const latest = useRef(0);

  async function load(next: Range) {
    const id = ++latest.current;
    setPending(next);
    setFailed(null);
    const { data } = await apiGet<Candle[]>(`/api/symbols/${symbol}/bars?range=${next}`);
    if (id !== latest.current) return;
    if (data) {
      setBars(data);
      setRange(next);
    } else {
      setFailed(next);
    }
    setPending(null);
  }

  const selected = pending ?? failed ?? range;
  // The previous close is the reference for today's change, so it is drawn on 1D only.
  const baseline = range === '1D' ? prevClose : undefined;
  const shown = range === '1D' && liveBar ? mergeBar(bars, liveBar) : bars;
  const y = yScale([...shown.map((b) => b.c), ...(baseline === undefined ? [] : [baseline])]);
  const up = shown.length > 0 && shown.at(-1)!.c >= shown[0].o;

  return (
    <div className="mt-2">
      {shown.length < 2 ? (
        <div className={`flex h-24 items-center justify-center text-xs text-muted ${pending ? 'opacity-40' : ''}`}>
          Not enough data yet
        </div>
      ) : (
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`${symbol} ${range} price chart`}
          className={`h-24 w-full ${up ? 'text-up' : 'text-down'} ${pending ? 'opacity-40' : ''}`}
        >
          {baseline !== undefined && (
            <line
              x1={0}
              x2={W}
              y1={y(baseline)}
              y2={y(baseline)}
              className="text-muted"
              stroke="currentColor"
              strokeWidth={1}
              strokeDasharray="4 4"
              vectorEffect="non-scaling-stroke"
            />
          )}
          <path d={linePath(shown, y)} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
        </svg>
      )}
      {failed && (
        <div className="mt-1 flex items-center gap-2 text-xs text-down">
          Couldn&apos;t load {failed} chart
          <button onClick={() => load(failed)} className="rounded-full border border-line px-3 py-2 text-ink">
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
            className={`flex-1 rounded-full px-2 py-3 text-xs font-medium ${r === selected ? 'bg-line text-ink' : 'text-muted'} ${r === pending ? 'animate-pulse' : ''}`}
          >
            {r}
          </button>
        ))}
      </div>
    </div>
  );
}
