/**
 * Command availability policy (D02, DR14.12). Pure; used by the UI to disable
 * controls and by the provider as the synchronous guard before any command is
 * sent. The adapter and the real supervisor remain authoritative and may still
 * reject a command that this policy allows.
 *
 * | Command        | Telemetry needed                         | Blocked while pending            |
 * |----------------|------------------------------------------|----------------------------------|
 * | Inject fault   | LIVE                                     | reset, recovery, clear, same fault |
 * | Clear faults   | LIVE                                     | any command                      |
 * | Recover        | LIVE and current reported SAFE STOP      | any command                      |
 * | Reset scenario | link open and a session authorized (any health except disconnected/unavailable) | any command |
 *
 * Reset is a mock scenario control: it is allowed with stale, invalid or no
 * data so an operator can restart a silent mock. Historical (non-live) state
 * never authorizes Recover.
 */
import type { ConnectionStatus, DashboardCommand, SupervisorState } from '@/domain/telemetry';
import type { TelemetryHealth } from './dashboardReducer';

export interface PolicyInputs {
  health: TelemetryHealth;
  status: ConnectionStatus;
  open: boolean;
  /** A producer session is authorized on the open connection (DR14.16). */
  sessionAuthorized: boolean;
  /** Supervisor state from a current (live) frame, or null when not live. */
  currentState: SupervisorState | null;
  pendingKeys: readonly string[];
}

export type Availability = { allowed: true } | { allowed: false; reason: string };

const LIFECYCLE_KEYS = ['RESET_SCENARIO', 'REQUEST_RECOVERY', 'CLEAR_FAULTS'];

function key(cmd: DashboardCommand): string {
  return cmd.type === 'INJECT_FAULT' ? `${cmd.type}:${cmd.fault}` : cmd.type;
}

const NOT_LIVE = 'telemetry is not live, so the current supervisor state is unknown';

export function commandAvailability(cmd: DashboardCommand, p: PolicyInputs): Availability {
  if (p.status === 'error') return { allowed: false, reason: 'telemetry source unavailable' };
  if (!p.open) return { allowed: false, reason: 'telemetry not connected' };
  // Every command needs a context: binding, open connection and authorized session (I13).
  if (!p.sessionAuthorized) return { allowed: false, reason: 'no authorized telemetry session' };
  if (p.pendingKeys.includes(key(cmd))) return { allowed: false, reason: 'the same command is still in progress' };
  switch (cmd.type) {
    case 'INJECT_FAULT':
      if (p.pendingKeys.some((k) => LIFECYCLE_KEYS.includes(k))) return { allowed: false, reason: 'a reset, recovery or clear is in progress' };
      if (p.health !== 'live') return { allowed: false, reason: NOT_LIVE };
      return { allowed: true };
    case 'CLEAR_FAULTS':
      if (p.pendingKeys.length > 0) return { allowed: false, reason: 'another command is in progress' };
      if (p.health !== 'live') return { allowed: false, reason: NOT_LIVE };
      return { allowed: true };
    case 'REQUEST_RECOVERY':
      if (p.pendingKeys.length > 0) return { allowed: false, reason: 'another command is in progress' };
      if (p.health !== 'live' || p.currentState === null) return { allowed: false, reason: `Recover needs live telemetry: ${NOT_LIVE}` };
      if (p.currentState !== 'SAFE_STOP') return { allowed: false, reason: 'Recover is available in SAFE STOP' };
      return { allowed: true };
    case 'RESET_SCENARIO':
      if (p.pendingKeys.length > 0) return { allowed: false, reason: 'another command is in progress' };
      return { allowed: true };
  }
}

/** Availability of the fault group as a whole (ignores which fault is pending). */
export function faultGroupAvailability(p: PolicyInputs): Availability {
  return commandAvailability({ type: 'INJECT_FAULT', fault: 'CPU_OVERLOAD' }, { ...p, pendingKeys: p.pendingKeys.filter((k) => !k.startsWith('INJECT_FAULT:')) });
}
