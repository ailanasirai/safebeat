import { useCallback, useEffect, useRef, useState } from 'react';

const TICK_MS = 50;

export interface ReplayClock {
  elapsedMs: number;
  playing: boolean;
  ended: boolean;
  speed: number;
  play(): void;
  pause(): void;
  restart(): void;
  seek(ms: number): void;
  setSpeed(s: number): void;
}

/**
 * Replay clock in recorded milliseconds. Advances by real elapsed time
 * (times `speed`) on a 50 ms timer, so irregular recorded intervals play back
 * at their recorded pace. Stops at `durationMs`; never loops.
 */
export function useReplayClock(durationMs: number): ReplayClock {
  const [elapsedMs, setElapsedState] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const elapsedRef = useRef(0);
  const last = useRef(0);

  const setElapsed = useCallback((ms: number) => {
    elapsedRef.current = ms;
    setElapsedState(ms);
  }, []);

  useEffect(() => {
    if (!playing) return;
    last.current = performance.now();
    const id = setInterval(() => {
      const now = performance.now();
      const next = Math.min(durationMs, elapsedRef.current + (now - last.current) * speed);
      last.current = now;
      setElapsed(next);
      if (next >= durationMs) setPlaying(false); // end of the recorded runs: stop, no loop
    }, TICK_MS);
    return () => clearInterval(id);
  }, [playing, speed, durationMs, setElapsed]);

  const play = useCallback(() => {
    if (elapsedRef.current >= durationMs) setElapsed(0);
    setPlaying(true);
  }, [durationMs, setElapsed]);
  const pause = useCallback(() => setPlaying(false), []);
  const restart = useCallback(() => {
    setPlaying(false);
    setElapsed(0);
  }, [setElapsed]);
  const seek = useCallback((ms: number) => setElapsed(Math.max(0, Math.min(durationMs, ms))), [durationMs, setElapsed]);

  return { elapsedMs, playing, ended: elapsedMs >= durationMs && durationMs > 0, speed, play, pause, restart, seek, setSpeed };
}
