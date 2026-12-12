import { OctagonX, RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-react';
import type { SupervisorState } from '@/domain/telemetry';

export function StateIcon({ state, size = 16 }: { state: SupervisorState; size?: number }) {
  const props = { size, 'aria-hidden': true, strokeWidth: 2 } as const;
  switch (state) {
    case 'NORMAL':
      return <ShieldCheck {...props} />;
    case 'DEGRADED':
      return <TriangleAlert {...props} />;
    case 'SAFE_STOP':
      return <OctagonX {...props} />;
    case 'RECOVER':
      return <RefreshCw {...props} />;
  }
}
