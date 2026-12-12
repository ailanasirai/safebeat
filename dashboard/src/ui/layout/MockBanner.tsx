import { FlaskConical } from 'lucide-react';

export function MockBanner() {
  return (
    <div
      role="note"
      aria-label="Mock telemetry notice"
      data-testid="mock-banner"
      className="sticky top-0 z-20 flex items-center justify-center gap-2 border-b border-warn/40 bg-[#2a1f08] px-3 py-1.5 text-center text-xs font-semibold tracking-wide text-warn"
    >
      <FlaskConical size={14} aria-hidden="true" className="shrink-0" />
      <span>MOCK TELEMETRY: simulated data, not measured QNX results</span>
    </div>
  );
}
