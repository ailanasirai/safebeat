import type { TimingTargets } from '@/domain/telemetry';
import { INITIAL_TIMING } from '@/domain/constants';

export function Footer({ timing }: { timing: TimingTargets | null }) {
  const t = timing ?? INITIAL_TIMING;
  return (
    <footer className="border-t border-line px-4 py-3 text-[11px] leading-relaxed text-ink-faint lg:px-6" data-testid="footer">
      <p>
        Timing parameters are initial targets, not proven guarantees: control-loop period {t.controlLoopPeriodMs} ms, AI command validity
        window {t.aiCommandValidityMs} ms, AI heartbeat timeout {t.aiHeartbeatTimeoutMs} ms.
      </p>
      <p>
        SafeBeat is a simulation. It is not a medical device and makes no clinical or certification claim. QEMU timing is indicative only.
        The telemetry contract is provisional.
      </p>
    </footer>
  );
}
