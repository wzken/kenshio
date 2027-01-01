import * as React from 'react';
import { Pause, Play } from 'lucide-react';
import { cn } from '../../lib/utils';

interface TimelineProps {
  maxSeq: number;
  atSeq: number | null;
  setAtSeq: (next: number | null) => void;
  isStarmap: boolean;
}

/** Leaving the graph or returning to the latest view stops playback. */
export function MemoryGraphTimeline({ maxSeq, atSeq, setAtSeq, isStarmap }: TimelineProps) {
  const [playing, setPlaying] = React.useState(false);
  React.useEffect(() => {
    if (atSeq === null) { setPlaying(false); return; }
    if (!playing || maxSeq <= 1) return;
    const timer = window.setTimeout(() => {
      const step = Math.max(1, Math.ceil(maxSeq / 24));
      setAtSeq(atSeq >= maxSeq ? null : Math.min(maxSeq, atSeq + step));
    }, 850);
    return () => window.clearTimeout(timer);
  }, [playing, maxSeq, atSeq, setAtSeq]);
  if (maxSeq <= 1) return null;
  return (
    <div
      className={cn(
        'memory-timeline absolute bottom-3 left-1/2 z-10 flex w-[min(25rem,calc(100%-17rem))] -translate-x-1/2 items-center gap-2.5 rounded-full px-3.5 py-2 text-[12px]',
        isStarmap ? 'starmap-hud' : 'classic-hud text-zinc-700 dark:text-zinc-200',
      )}
    >
      <button
        type="button"
        aria-label={playing ? '暂停记忆生长回放' : '播放记忆生长回放'}
        title={playing ? '暂停生长回放' : '播放记忆生长'}
        onClick={() => {
          if (!playing && (atSeq === null || atSeq >= maxSeq)) {
            setAtSeq(1);
          }
          setPlaying((v) => !v);
        }}
        className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)] transition-colors hover:bg-[var(--coss-brand)]/25"
      >
        {playing ? <Pause className="size-3" /> : <Play className="size-3 translate-x-[0.5px]" />}
      </button>
      <input
        type="range"
        min={1}
        max={maxSeq}
        value={atSeq ?? maxSeq}
        aria-label="记忆生长时间轴"
        onChange={(e) => {
          setPlaying(false);
          const val = Number(e.target.value);
          setAtSeq(val >= maxSeq ? null : val);
        }}
        className={cn('starmap-slider flex-1', !isStarmap && 'classic-slider')}
      />
      <span className="shrink-0 font-mono text-[12px] opacity-80">
        #{atSeq ?? maxSeq}/{maxSeq}
      </span>
      {atSeq !== null && (
        <button
          type="button"
          onClick={() => {
            setPlaying(false);
            setAtSeq(null);
          }}
          className="shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-[12px] font-medium text-[var(--coss-brand-fg)] hover:bg-[var(--coss-brand-soft)]"
        >
          最新
        </button>
      )}
    </div>
  );
}
