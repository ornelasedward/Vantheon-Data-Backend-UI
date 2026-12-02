'use client';

import { useRef, useState } from 'react';
import { apiGet } from '@/lib/api/client';
import { Range, type Candle } from '@/lib/candles';
import { mergeBar } from '@/lib/live/live-quote';
import { trendUp } from '@/lib/symbol-screen';

const W = 300;
const H = 100;

// Price to SVG y, over the closes and any reference line drawn with them.
function yScale(values: number[]) {
  const min = Math.min(...values);
  const span = Math.max(...values) - min || 1;
  return (v: number) => (H - ((v - min) / span) * H).toFixed(1);
}

function linePath(closes: number[], y: (v: number) => string) {
  return closes.map((c, i) => `${i === 0 ? 'M' : 'L'}${((i / (closes.length - 1)) * W).toFixed(1)},${y(c)}`).join(' ');
}

// liveBar: the forming 1D bar from the market hub, merged by t while the 1D range is shown.
// variant 'full' (symbol screen): taller, selected tab filled in the trend colour. live: the LIVE series
// (seed closes + hub ticks), given only while the hub streams; it adds a LIVE tab first, drawn with no fetch.
// liveDot: a pulsing dot on the latest point of the 1D or LIVE line.
export function PriceChart({
  symbol,
  range: initialRange,
  bars: initialBars,
  liveBar,
  prevClose,
  variant = 'card',
  live,
  liveDot = false,
}: {
  symbol: string;
  range: Range;
  bars: Candle[];
  liveBar?: Candle;
  prevClose?: number;
  variant?: 'card' | 'full';
  live?: number[];
  liveDot?: boolean;
}) {
  const [range, setRange] = useState(initialRange);
  const [bars, setBars] = useState(initialBars);
  const [pending, setPending] = useState<Range | null>(null);
  const [failed, setFailed] = useState<Range | null>(null);
  const [liveChosen, setLiveChosen] = useState(false);
  const latest = useRef(0);

  async function load(next: Range) {
    const id = ++latest.current;
    setLiveChosen(false);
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

  function showLive() {
    // Drops any range load still in flight.
    latest.current++;
    setPending(null);
    setFailed(null);
    setLiveChosen(true);
  }

  // LIVE falls back to the range when the hub stops streaming.
  const onLive = liveChosen && live !== undefined;
  const selected: Range | 'LIVE' = onLive ? 'LIVE' : (pending ?? failed ?? range);
  // The previous close is the reference for today's change, so it is drawn on 1D only.
  const baseline = !onLive && range === '1D' ? prevClose : undefined;
  const shownBars = range === '1D' && liveBar ? mergeBar(bars, liveBar) : bars;
  const closes = onLive ? live : shownBars.map((b) => b.c);
  const y = yScale([...closes, ...(baseline === undefined ? [] : [baseline])]);
  // On 1D the trend is today's move from the previous close, matching the change shown beside the chart.
  const first = onLive ? closes[0] : shownBars[0]?.o;
  const up = closes.length > 0 && trendUp(first, closes.at(-1)!, baseline);
  const full = variant === 'full';
  const height = full ? 'h-48' : 'h-24';
  // The dot is an HTML element at the point's % position, so the stretched SVG doesn't squash it.
  const dot = liveDot && (onLive || range === '1D') && closes.length >= 2 ? { top: (Number(y(closes.at(-1)!)) / H) * 100 } : null;
  const tabs: (Range | 'LIVE')[] = live === undefined ? Range.options : ['LIVE', ...Range.options];

  function tabClass(r: Range | 'LIVE') {
    if (r !== selected) return 'text-muted';
    if (!full) return 'bg-line text-ink';
    return up ? 'bg-up text-surface' : 'bg-down text-surface';
  }

  return (
    <div className="mt-2">
      {closes.length < 2 ? (
        <div className={`flex ${height} items-center justify-center text-xs text-muted ${pending ? 'opacity-40' : ''}`}>
          Not enough data yet
        </div>
      ) : (
        <div className={`relative ${up ? 'text-up' : 'text-down'} ${pending ? 'opacity-40' : ''}`}>
          <svg
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`${symbol} ${onLive ? 'LIVE' : range} price chart`}
            className={`${height} w-full`}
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
            <path d={linePath(closes, y)} fill="none" stroke="currentColor" strokeWidth={full ? 2 : 1.5} vectorEffect="non-scaling-stroke" />
          </svg>
          {dot && (
            <span aria-hidden className="absolute right-0 size-2.5 translate-x-1/2 -translate-y-1/2" style={{ top: `${dot.top}%` }}>
              <span className="absolute inset-0 animate-ping rounded-full bg-current opacity-75 motion-reduce:animate-none" />
              <span className="absolute inset-0 rounded-full bg-current" />
            </span>
          )}
        </div>
      )}
      {failed && !onLive && (
        <div className="mt-1 flex items-center gap-2 text-xs text-down">
          Couldn&apos;t load {failed} chart
          <button onClick={() => load(failed)} className="rounded-full border border-line px-3 py-2 text-ink">
            Retry
          </button>
        </div>
      )}
      <div role="tablist" aria-label="Chart range" className="mt-2 flex gap-1">
        {tabs.map((r) => (
          <button
            key={r}
            role="tab"
            aria-selected={r === selected}
            aria-busy={r === pending}
            onClick={() => r !== selected && (r === 'LIVE' ? showLive() : load(r))}
            className={`flex-1 rounded-full px-2 py-3 text-xs font-medium ${tabClass(r)} ${r === pending ? 'animate-pulse' : ''}`}
          >
            {r}
          </button>
        ))}
      </div>
    </div>
  );
}
