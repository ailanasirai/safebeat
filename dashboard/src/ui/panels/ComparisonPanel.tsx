import { memo, type ReactNode } from 'react';
import { CircleCheck, Columns2, OctagonX, PowerOff } from 'lucide-react';
import { formatMs } from '@/domain/format';
import type { PathSnapshot, PathStatus, TelemetryFrame } from '@/domain/telemetry';
import { Card } from '../primitives/Card';
import { SERIES } from '../theme';

const PATH_STATUS_LABEL: Record<PathStatus, string> = {
  FOLLOWING_AI: 'Following AI',
  ACTING_ON_STALE_COMMAND: 'Acting on stale command',
  HOLDING_LAST_SAFE: 'Holding last safe command',
  STOPPED: 'Stopped (safe state)',
  RECOVERING: 'Recovering',
  CONTROL_LOOP_DOWN: 'Control loop down',
};

function Verdict({ path, testId, historical }: { path: PathSnapshot; testId: string; historical: boolean }) {
  let icon: ReactNode;
  let text: string;
  let cls: string;
  if (path.insideKeepOut) {
    icon = <OctagonX size={16} aria-hidden="true" />;
    text = historical ? 'Last reported: KEEP-OUT VIOLATION' : 'KEEP-OUT VIOLATION';
    cls = 'border-danger bg-danger/15 text-danger';
  } else if (path.status === 'CONTROL_LOOP_DOWN') {
    icon = <PowerOff size={16} aria-hidden="true" />;
    text = historical ? 'Last reported: CONTROL LOOP DOWN' : 'CONTROL LOOP DOWN';
    cls = 'border-danger/60 bg-danger/10 text-danger';
  } else {
    icon = <CircleCheck size={16} aria-hidden="true" />;
    text = historical ? 'Last reported: keep-out zone clear' : 'Keep-out zone clear';
    cls = 'border-line bg-raised text-ink-muted';
  }
  return (
    <div className={`flex items-center gap-2 rounded-md border px-2.5 py-2 text-xs font-semibold tracking-wide ${cls}`} data-testid={testId}>
      {icon}
      <span>{text}</span>
    </div>
  );
}

function missTone(n: number): string {
  return n > 0 ? 'text-warn' : 'text-ink';
}

interface Row {
  label: string;
  hint?: string;
  naive: string;
  safebeat: string;
  naiveTone?: string;
  safebeatTone?: string;
}

function rows(frame: TelemetryFrame): Row[] {
  const n = frame.naive;
  const s = frame.safebeat;
  return [
    { label: 'Path status', naive: PATH_STATUS_LABEL[n.status], safebeat: PATH_STATUS_LABEL[s.status] },
    {
      label: 'Control-loop period',
      hint: `target ${frame.timing.controlLoopPeriodMs} ms`,
      naive: formatMs(n.loop.controlLoopPeriodMs, 2),
      safebeat: formatMs(s.loop.controlLoopPeriodMs, 2),
    },
    { label: 'Execution duration', naive: formatMs(n.loop.executionDurationMs, 2), safebeat: formatMs(s.loop.executionDurationMs, 2) },
    { label: 'Jitter', hint: '|period − target|', naive: formatMs(n.loop.jitterMs, 2), safebeat: formatMs(s.loop.jitterMs, 2) },
    {
      label: 'Deadline misses',
      hint: 'cumulative',
      naive: String(n.loop.deadlineMissCount),
      safebeat: String(s.loop.deadlineMissCount),
      naiveTone: missTone(n.loop.deadlineMissCount),
      safebeatTone: missTone(s.loop.deadlineMissCount),
    },
    {
      label: 'Keep-out zone',
      hint: 'as reported',
      naive: n.insideKeepOut ? 'Inside' : 'Clear',
      safebeat: s.insideKeepOut ? 'Inside' : 'Clear',
      naiveTone: n.insideKeepOut ? 'text-danger font-semibold' : 'text-ink',
      safebeatTone: s.insideKeepOut ? 'text-danger font-semibold' : 'text-ink',
    },
  ];
}

export interface ComparisonPanelProps {
  frame: TelemetryFrame | null;
  mock: boolean;
  historical?: boolean;
}

export const ComparisonPanel = memo(function ComparisonPanel({ frame, mock, historical = false }: ComparisonPanelProps) {
  return (
    <Card
      title="Naive vs SafeBeat"
      subtitle="Same scenario, same fault, two designs"
      icon={<Columns2 size={14} />}
      mock={mock}
      stale={historical}
      testId="comparison-panel"
    >
      {!frame ? (
        <p className="text-sm text-ink-muted">Waiting for telemetry…</p>
      ) : (
        <>
          <table className="w-full table-fixed border-collapse text-xs">
            <caption className="sr-only">Comparison of Design A (naive) and Design B (SafeBeat)</caption>
            <colgroup>
              <col className="w-[34%]" />
              <col className="w-[33%]" />
              <col className="w-[33%]" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col" className="pb-2 text-left font-normal text-ink-faint">Metric</th>
                <th scope="col" className="pb-2 pr-1 text-left align-top">
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-ink">
                    <span className="inline-block h-2 w-2 rounded-full" style={{ background: SERIES.naive }} aria-hidden="true" />
                    Naive
                  </span>
                  <span className="block text-[10px] font-normal text-ink-faint">Design A · AI and loop in one process</span>
                </th>
                <th scope="col" className="pb-2 pl-1 text-left align-top">
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-ink">
                    <span className="inline-block h-2 w-2 rounded-full" style={{ background: SERIES.safebeat }} aria-hidden="true" />
                    SafeBeat
                  </span>
                  <span className="block text-[10px] font-normal text-ink-faint">Design B · supervisor separated</span>
                </th>
              </tr>
              <tr>
                <td className="pb-2" />
                <td className="pb-2 pr-1"><Verdict path={frame.naive} testId="verdict-naive" historical={historical} /></td>
                <td className="pb-2 pl-1"><Verdict path={frame.safebeat} testId="verdict-safebeat" historical={historical} /></td>
              </tr>
            </thead>
            <tbody>
              {rows(frame).map((r) => (
                <tr key={r.label} className="border-t border-line">
                  <th scope="row" className="py-1.5 pr-2 text-left font-normal text-ink-muted">
                    {r.label}
                    {r.hint && <span className="block text-[10px] text-ink-faint">{r.hint}</span>}
                  </th>
                  <td className={`py-1.5 pr-1 font-mono tabular-nums ${r.naiveTone ?? 'text-ink'}`}>{r.naive}</td>
                  <td className={`py-1.5 pl-1 font-mono tabular-nums ${r.safebeatTone ?? 'text-ink'}`}>{r.safebeat}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="mt-3 rounded-md border border-line bg-raised px-3 py-2">
            <p className="text-[10px] uppercase tracking-wider text-ink-faint">Shared AI planner (untrusted, advisory)</p>
            <dl className="mt-1 grid grid-cols-3 gap-2 text-xs">
              <div>
                <dt className="text-ink-faint">Response latency</dt>
                <dd className="font-mono tabular-nums text-ink" data-testid="ai-latency">{frame.ai.responseLatencyMs === null ? 'no response' : formatMs(frame.ai.responseLatencyMs)}</dd>
              </div>
              <div>
                <dt className="text-ink-faint">Command age</dt>
                <dd className="font-mono tabular-nums text-ink">{formatMs(frame.ai.commandAgeMs, 0)}</dd>
              </div>
              <div>
                <dt className="text-ink-faint">Validity window</dt>
                <dd className="font-mono tabular-nums text-ink">{frame.timing.aiCommandValidityMs} ms</dd>
              </div>
            </dl>
          </div>
        </>
      )}
    </Card>
  );
});
