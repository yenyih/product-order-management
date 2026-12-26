'use client';

import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useId,
  useState,
} from 'react';
import { scaleOf, sizeOf } from '@/lib/chart';

// Charts in plain SVG, drawn at the width they have. Each stands above a table with every figure,
// and shows nothing that is not in there. Colours: app/globals.css.

/** What a colour stands for. An estimate also has stripes, so that no one needs to see the colour. */
export type Look = 'solid' | 'striped';
export interface Series {
  text: string;
  look: Look;
}

export interface Bar {
  key: string;
  name: string;
  /** One for each series, as the API sends it. Null is no value. */
  values: (string | number | null)[];
  /** What is said about the bar, as text: names and figures. The first is the main one. */
  figures: [name: string, figure: string][];
}

/** The width of what `ref` is on, also once that is another element. 0 until it is known. */
function useWidth() {
  const [element, ref] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [ref, width] as const;
}

const fillOf = (look: Look, stripes: string) => (look === 'solid' ? undefined : `url(#${stripes})`);

/** Once for each chart: every SVG of the page can use it by its id. */
function Stripes({ id }: { id: string }) {
  return (
    <svg width="0" height="0" aria-hidden="true" className="absolute">
      <defs>
        <pattern id={id} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="6" height="6" className="fill-chart-soft" />
          <rect width="2" height="6" className="fill-chart" />
        </pattern>
      </defs>
    </svg>
  );
}

function Legend({ series, stripes }: { series: Series[]; stripes: string }) {
  if (series.length < 2) return null;
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {series.map(({ text, look }) => (
        <li key={text} className="flex items-center gap-1.5">
          <svg width="14" height="14" aria-hidden="true">
            <rect width="14" height="14" rx="2" fill={fillOf(look, stripes)} className={FILL[look]} />
          </svg>
          {text}
        </li>
      ))}
    </ul>
  );
}

const FILL: Record<Look, string> = { solid: 'fill-chart', striped: '' };
const GAP = 2;
const ROUND = 4;

interface Piece {
  look: Look;
  /** Along the axis, in pixels. */
  from: number;
  to: number;
  /** Nothing is on top of it, on the side away from zero. */
  isEnd: boolean;
}

/** Stacks the values away from zero: what was earned on one side, and losses on the other. */
function piecesOf(values: Bar['values'], series: Series[], at: (value: number) => number): Piece[] {
  const sides = [1, -1].map((sign) => {
    const own = values.flatMap((value, index) => {
      const size = sizeOf(value);
      return size * sign > 0 ? [{ size, look: series[index]!.look }] : [];
    });
    return own.map(({ size, look }, index) => {
      const before = own.slice(0, index).reduce((sum, each) => sum + each.size, 0);
      const [start, end] = [at(before), at(before + size)];
      // The gap comes off the later one. A sliver stays to be seen.
      const gap = index > 0 && Math.abs(end - start) > GAP + 1 ? GAP * Math.sign(end - start) : 0;
      return { look, from: start + gap, to: end, isEnd: index === own.length - 1 };
    });
  });
  return sides.flat();
}

/** A column with its far end rounded. `across` is its place on the other axis. */
function columnPath({ from, to, isEnd }: Piece, across: number, width: number): string {
  const r = isEnd ? Math.min(ROUND, width / 2, Math.abs(to - from)) : 0;
  const back = to < from ? r : -r;
  const right = across + width;
  return (
    `M${across},${from}V${to + back}Q${across},${to} ${across + r},${to}` +
    `H${right - r}Q${right},${to} ${right},${to + back}V${from}Z`
  );
}

/** As `columnPath`, for one that lies. */
function barPath({ from, to, isEnd }: Piece, height: number): string {
  const r = isEnd ? Math.min(ROUND, height / 2, Math.abs(to - from)) : 0;
  const back = to < from ? r : -r;
  return (
    `M${from},0H${to + back}Q${to},0 ${to},${r}V${height - r}Q${to},${height} ${to + back},${height}` +
    `H${from}Z`
  );
}

function Readout({ bar }: { bar: Bar }) {
  const [main, ...others] = bar.figures;
  return (
    <>
      <p className="text-xs text-muted">{bar.name}</p>
      {main && (
        <p className="font-semibold whitespace-nowrap">
          {main[1]} <span className="font-normal text-muted">{main[0]}</span>
        </p>
      )}
      {others.map(([name, figure]) => (
        <p key={name} className="text-xs whitespace-nowrap">
          {figure} <span className="text-muted">{name}</span>
        </p>
      ))}
    </>
  );
}

const TIP = 'pointer-events-none absolute z-10 rounded-md border border-line bg-white px-2.5 py-1.5 shadow-md';
const HEIGHT = 220;
const TOP = 10;
const BOTTOM = 24;
const LEFT = 64;
const LABEL_WIDTH = 96;
const TIP_WIDTH = 180;

/**
 * Something for each day of a period. The pointer, or the arrow keys, show the figures of a day.
 */
export function ColumnChart({
  title,
  series,
  bars,
  tickText,
}: {
  title: string;
  series: Series[];
  bars: Bar[];
  /** Such as "MYR 1,000", for the round numbers of the axis. */
  tickText: (tick: number) => string;
}) {
  const [ref, width] = useWidth();
  const [active, setActive] = useState<number | null>(null);
  const stripes = useId();
  const sums = bars.flatMap(({ values }) => [
    values.reduce<number>((sum, value) => sum + Math.max(0, sizeOf(value)), 0),
    values.reduce<number>((sum, value) => sum + Math.min(0, sizeOf(value)), 0),
  ]);
  const ticks = scaleOf(sums);
  const [low, high] = [ticks[0]!, ticks.at(-1)!];
  const plotWidth = Math.max(0, width - LEFT);
  const slot = plotWidth / bars.length;
  const column = slot > 5 ? Math.min(24, slot - GAP) : slot * 0.8;
  const y = (value: number) => TOP + ((high - value) / (high - low)) * (HEIGHT - TOP - BOTTOM);
  const middle = (index: number) => LEFT + slot * (index + 0.5);
  const labelEvery = Math.max(1, Math.ceil(LABEL_WIDTH / slot));
  const shown = active === null ? undefined : bars[active];

  const point = (event: PointerEvent<HTMLDivElement>) => {
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left - LEFT;
    const index = Math.floor(x / slot);
    setActive(index >= 0 && index < bars.length ? index : null);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const last = bars.length - 1;
    const from = active ?? last;
    const next = {
      ArrowLeft: active === null ? last : Math.max(0, from - 1),
      ArrowRight: active === null ? 0 : Math.min(last, from + 1),
      Home: 0,
      End: last,
    }[event.key];
    if (event.key === 'Escape') setActive(null);
    if (next === undefined) return;
    event.preventDefault();
    setActive(next);
  };
  return (
    <figure className="space-y-2">
      <Stripes id={stripes} />
      <Legend series={series} stripes={stripes} />
      <div
        ref={ref}
        role="group"
        aria-label={`${title}, as a chart. Arrow keys go through the days. The table has every figure.`}
        tabIndex={0}
        className="relative"
        onPointerMove={point}
        onPointerDown={point}
        onPointerLeave={() => setActive(null)}
        onBlur={() => setActive(null)}
        onKeyDown={onKeyDown}
      >
        <svg width={width} height={HEIGHT} aria-hidden="true" className="block">
          {ticks.map((tick) => (
            <g key={tick}>
              <line
                x1={LEFT}
                x2={width}
                y1={y(tick)}
                y2={y(tick)}
                className={tick === 0 ? 'stroke-slate-400' : 'stroke-line'}
              />
              <text
                x={LEFT - 8}
                y={y(tick)}
                dy="0.32em"
                textAnchor="end"
                className="fill-muted text-[11px] tabular-nums"
              >
                {tickText(tick)}
              </text>
            </g>
          ))}
          {active !== null && (
            <rect
              x={middle(active) - Math.max(slot, 3) / 2}
              y={TOP}
              width={Math.max(slot, 3)}
              height={HEIGHT - TOP - BOTTOM}
              className="fill-slate-200/70"
            />
          )}
          {width > 0 &&
            bars.map(({ key, name, values }, index) => (
              <g key={key}>
                {piecesOf(values, series, y).map((piece) => (
                  <path
                    key={`${piece.look} ${piece.from}`}
                    d={columnPath(piece, middle(index) - column / 2, column)}
                    fill={fillOf(piece.look, stripes)}
                    className={FILL[piece.look]}
                  />
                ))}
                {index % labelEvery === 0 && middle(index) + LABEL_WIDTH / 2 <= width + 8 && (
                  <text
                    x={middle(index)}
                    y={HEIGHT - 6}
                    textAnchor={index === 0 ? 'start' : 'middle'}
                    dx={index === 0 ? -slot / 2 : 0}
                    className="fill-muted text-[11px]"
                  >
                    {name}
                  </text>
                )}
              </g>
            ))}
        </svg>
        <div aria-live="polite">
          {shown && active !== null && (
            <div
              className={TIP}
              style={{
                top: 0,
                left: Math.max(
                  0,
                  middle(active) + TIP_WIDTH + 12 > width
                    ? middle(active) - TIP_WIDTH - 12
                    : middle(active) + 12,
                ),
                minWidth: TIP_WIDTH,
              }}
            >
              <Readout bar={shown} />
            </div>
          )}
        </div>
      </div>
    </figure>
  );
}

const BAR = 16;

/** Something for each of a few groups, one below the other. Every bar has its figure beside it. */
export function BarChart({ title, series, bars }: { title: string; series: Series[]; bars: Bar[] }) {
  const [ref, width] = useWidth();
  const stripes = useId();
  const ends = bars.flatMap(({ values }) => {
    const sizes = values.map(sizeOf);
    return [
      sizes.reduce((sum, size) => sum + Math.max(0, size), 0),
      sizes.reduce((sum, size) => sum + Math.min(0, size), 0),
    ];
  });
  const [low, high] = [Math.min(0, ...ends), Math.max(0, ...ends)];
  const x = (value: number) => (high === low ? 0 : ((value - low) / (high - low)) * width);
  return (
    <figure className="space-y-2" aria-label={`${title}, as a chart`}>
      <Stripes id={stripes} />
      <Legend series={series} stripes={stripes} />
      <ul className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1.5 sm:grid-cols-[minmax(6rem,14rem)_1fr_auto]">
        {bars.map((bar, index) => (
          <li key={bar.key} className="group relative contents">
            <span className="col-span-2 text-xs wrap-anywhere sm:col-span-1">{bar.name}</span>
            <Hoverable bar={bar}>
              <div ref={index === 0 ? ref : undefined}>
                <svg width={width} height={BAR} aria-hidden="true" className="block">
                  {width > 0 &&
                    piecesOf(bar.values, series, x).map((piece) => (
                      <path
                        key={`${piece.look} ${piece.from}`}
                        d={barPath(piece, BAR)}
                        fill={fillOf(piece.look, stripes)}
                        className={FILL[piece.look]}
                      />
                    ))}
                  {low < 0 && (
                    <line x1={x(0)} x2={x(0)} y1={0} y2={BAR} className="stroke-slate-400" />
                  )}
                </svg>
              </div>
            </Hoverable>
            <span className="text-right text-xs font-medium whitespace-nowrap tabular-nums">
              {bar.figures[0]?.[1]}
            </span>
          </li>
        ))}
      </ul>
    </figure>
  );
}

/** A bar whose figures come up under the pointer, and with the focus. */
function Hoverable({ bar, children }: { bar: Bar; children: ReactNode }) {
  const [isOn, setIsOn] = useState(false);
  return (
    <div
      role="group"
      aria-label={`${bar.name}: ${bar.figures.map(([name, figure]) => `${name} ${figure}`).join(', ')}`}
      tabIndex={0}
      className="relative min-w-0 rounded py-1 hover:bg-slate-100"
      onPointerEnter={() => setIsOn(true)}
      onPointerLeave={() => setIsOn(false)}
      onFocus={() => setIsOn(true)}
      onBlur={() => setIsOn(false)}
    >
      {children}
      {isOn && (
        <div className={`${TIP} top-full left-2`}>
          <Readout bar={bar} />
        </div>
      )}
    </div>
  );
}
