# SafeBeat Python Simulator: Integration and Protocol Note

This note is for the team members integrating the QNX Safety Supervisor, the AI Planner and the dashboard with the host-side Python Simulator and Fault Injector (`simulator/`). It describes the code as it exists on this branch.

> Placeholder values, not team-approved, not clinical or safety limits. This is a hackathon simulation. It makes no clinical safety claim and is not certified for any medical or safety use.

**Status.** Requirements Revision 6 (`.kiro/specs/python-simulator-fault-injector/requirements.md`) is **not approved**. The Supervisor developer's acknowledgement of Requirements 12.5 and 12.6 is **outstanding**. Decisions D15, D18, D19 and the D20 values are team-confirmed. The pending decisions listed in [Pending decisions](#pending-decisions) are not implemented and must not be assumed.

## Connection topology (D15, team-confirmed)

| Connection | Message type | Direction | Purpose |
|---|---|---|---|
| A (arm link) | `telemetry` | Simulator to Supervisor | Actual arm position and patient vitals, one line per cycle |
| A (arm link) | `approved_command` | Supervisor to Simulator | Supervisor-approved movement. The only input that can move the simulated arm |
| P (proposal link) | `proposal` | AI command source to Supervisor | Movement Proposals for the Supervisor to validate |

- Every message has a `type` field. A message without a valid `type` is rejected.
- A **Proposal** is unvalidated. It is never an actuator Command, and the Simulator never applies one to the arm.
- An **approved Command** is an `approved_command` line received on Connection A. Only a valid one moves the arm (`x += vx * dt`, `y += vy * dt`). The Simulator does not clamp or check it: safety enforcement belongs to the Supervisor.
- The Simulator sends only `telemetry` on A and only `proposal` on P. It never sends `approved_command`.

## Message protocol (version 1)

`PROTOCOL_VERSION = 1` (`simulator/protocol.py`). There is no version field on the wire. Messages are JSON Lines: UTF-8, one JSON object per line, each line ending in a single `\n`. A `\r` before the `\n` is tolerated on receive and never sent. TCP may split or join lines in any way; the Simulator buffers partial lines and processes several lines from one read in order (`simulator/framing.py::LineFramer`).

The examples below are the exact output of the encoders in `simulator/protocol.py` (test-only values).

**`telemetry`** (Connection A, Simulator to Supervisor) — `encode_telemetry`:

```json
{"type":"telemetry","t_ms":1234,"arm_x":0.12,"arm_y":0.4,"hr":72,"spo2":98}
```

| Field | Type | Meaning |
|---|---|---|
| `t_ms` | integer | Simulator cycle clock: cycle number × `cycle_interval_ms`, starting at 0. Not a Supervisor clock timestamp |
| `arm_x`, `arm_y` | number | Actual arm position after this cycle's movement |
| `hr` | integer | Heart rate, beats per minute, after any R4 override |
| `spo2` | integer | Oxygen saturation, percent, after any R4 override |

**`approved_command`** (Connection A, Supervisor to Simulator) — `encode_approved_command`:

```json
{"type":"approved_command","vx":0.1,"vy":0.0}
```

`vx`, `vy`: finite numbers. Large finite values are applied as received.

**`proposal`** (Connection P, AI command source to Supervisor) — `encode_proposal`:

```json
{"type":"proposal","seq":7,"vx":5.0,"vy":0.0}
```

`seq`: integer from 0, one counter per run, increased for every Proposal generated, including Proposals dropped while P is down, so a gap means dropped Proposals. `vx`, `vy`: finite numbers in the same units as Commands. Nominal, R2 and R3 Proposals use this one schema; there is no fault flag or source marker.

**What the Simulator does with each line received on Connection A** (`protocol.py::classify_line_on_connection_a`):

| Line | Result |
|---|---|
| Valid `approved_command` | Applied as the cycle's Command |
| JSON object with another `type` (for example a `proposal`) | Misdirected: discarded, counted, never moves the arm |
| Not JSON, not an object, missing or non-string `type`, or bad `vx`/`vy` (missing, non-number, boolean, NaN, Infinity) | Invalid: discarded, counted |
| Longer than the configured maximum line length | Oversized: discarded, counted, resynchronised at the next `\n` |

Unknown extra fields in a valid `approved_command` are ignored. On Connection P the Simulator never parses inbound data: it drains, counts and discards it.

## Operating modes (D18, team-confirmed)

| `proposal_source` | Who sends Proposals | Simulator behaviour |
|---|---|---|
| `stand_in` | The Simulator's own scripted stand-in (nominal, R2, R3 generators) | Opens Connection P and sends Proposals on it |
| `external` | A separate Planner process, through its own Connection P to the Supervisor | Opens no Connection P and sends no Proposals. A `connection_p` config section is validated, then ignored with a logged warning. An enabled nominal section is forced off with a logged warning. R2 and R3 sections are rejected |

Both modes use the same `proposal` schema above. In both modes the arm moves only on approved Commands from Connection A.

## Scenario behaviour

| Scenario | Implementation | What reaches the Supervisor |
|---|---|---|
| S1 normal operation | `proposals.py::NominalGenerator` | One Proposal per cycle toward each configured target in order, at the configured speed; the final step lands exactly on the target; then `dwell_cycles` zero-velocity Proposals; after the last target's dwell, no further Proposals and no repeat |
| R2 out-of-range | `proposals.py::R2Generator` | The configured `vx`, `vy` as Proposals for the configured window (one cycle or several), sent unmodified |
| R3 keep-out path | `proposals.py::R3Generator` | Proposals along the configured waypoints at no more than the configured speed, landing exactly on each waypoint, ending at the last waypoint or the maximum duration. Its planned position is separate from the arm's actual position and does not read Telemetry |
| R4 abnormal vitals | `vitals.py::R4Fault` | Overridden `hr` and/or `spo2` in Telemetry (step or linear ramp) for the configured window. Never a Proposal or Command, never moves the arm |

The Simulator never clamps, rejects or modifies an unsafe Proposal or vitals value. Whether to block it is the Supervisor's decision.

**Outside this Simulator's responsibility:** S2 (CPU flood), S3 (AI delay) and S4 (AI killed). These belong to the QNX, Supervisor and AI Planner side.

## Timing values (D20, team-confirmed initial values)

These are initial values, tunable after VM measurement.

| Value | Initial value | Simulator side | Supervisor side |
|---|---|---|---|
| Control period | 10 ms | `loop.cycle_interval_ms` in the config mapping (no default); `dt = cycle_interval_ms / 1000` | Must know `dt` to check trajectories |
| Telemetry freshness limit | 50 ms | Not used by the Simulator | Supervisor enforces it (Requirement 12.5) |
| `command_stale_timeout_cycles` | 5 | `velocity.command_stale_timeout_cycles` in the config mapping (no default). A Command read in cycle `k` counts as fresh or no-new-command through cycle `k + 5` | Supervisor accounts for how long a Command stays applied |
| Trajectory validation horizon | 6 cycles | Not used by the Simulator | Supervisor enforces it (Requirement 12.6) |

The Simulator's `t_ms` is cycle based: it advances by exactly `cycle_interval_ms` per cycle, in fixed-step and in real-time mode alike. How `t_ms` should relate to wall-clock time in real-time mode is not specified. What the velocity is after a Command goes stale is **not decided** (D6, see below).

## Supervisor contract (Requirement 12, D19 team-confirmed)

These are the Supervisor's responsibilities. **This repository contains no Supervisor code, and none of these has been verified here.** The Simulator's tests use a stub Supervisor that only copies or drops Proposals; it is not validation.

- Validate every Proposal through one validation path, whether it came from the nominal generator, R2, R3 or the external Planner.
- Validate against the arm's **latest actual position** (`arm_x`, `arm_y`) from the most recent Telemetry, not against any planned position.
- Check the **whole swept trajectory** of each cycle a Command may stay applied against the keep-out geometry, within the trajectory validation horizon.
- Enforce the **Telemetry freshness** limit using the Supervisor's own monotonic receive clock, not by comparing `t_ms` with its clock. Do not approve movement on absent, stale, repeated or regressing Telemetry.
- Account for **command staleness**: a Command stays applied by the Simulator until replaced or until it goes stale. Silence on Connection A does not stop the arm immediately.
- Send only validated Commands on Connection A, plus its own safe-stop Command if needed.

The detail of 12.5 and 12.6 awaits the Supervisor developer's acknowledgement.

## Running the Simulator

There is no command-line interface and no config-file loader yet (D7 is pending). The entry point is the Python function `run_from_config` in `simulator/app.py`:

```python
run_from_config(
    mapping,                 # an already-parsed config mapping
    *,
    max_cycles=None,         # stop after this many cycles
    duration_s=None,         # stop once this many seconds have passed (checked after each cycle)
    freshness_policy=None,   # a FreshnessPolicy instance (D6 pending; see below)
    arbiter_factory=None,    # chooses between several generators (D21 pending)
    overrides=None,          # {"connection_a": {...}, "connection_p": {...}} with host, port, role only
    pacer=None,              # a RealTimePacer for real-time mode; omitted means fixed-step
    clock=time.monotonic,    # clock used for duration_s
) -> int
```

- `mapping` is validated by `simulator/config.py::load_config`. Every host, port, role, timeout, policy, speed, timing, vitals band, fault value and geometry must be supplied; there are no defaults, and unknown keys are rejected. The sections are `proposal_source`, `loop`, `velocity`, `arm`, `vitals`, `connection_a`, optional `connection_p`, `nominal`, `r2`, `r3`, `r4` and `disclaimer`; the full layout is in the `config.py` module docstring.
- `overrides` changes only the host, port and role keys given. It never creates a section, so it cannot enable Connection P in external mode.
- With neither `max_cycles` nor `duration_s`, the run lasts until interrupted.

**Startup.** The mapping is validated first. Only if it is valid are the startup warnings logged: the sections still marked unapproved or pending (5.8), the nominal generator being disabled in stand-in mode (6A.11), and any ignored external-mode section or override. The connections then open in the configured roles. Each cycle the driver services Connection P, then runs one cycle in this order: read approved Commands on A, select the velocity, move the arm, advance vitals, send one Telemetry line on A, send at most one Proposal on P.

**Shutdown and exit status.** Both connections are closed on every exit path.

| Outcome | Return value |
|---|---|
| Cycle limit, duration reached, or interrupt | `0` |
| Config error, non-finite outgoing value, or loss of Connection A with `on_disconnect = "exit"` | `1` (the spec requires only "non-zero") |
| `PolicyPendingError` (D6), `ArbitrationPendingError` (D21), `MultipleCommandsError` (D5) | Not converted: the exception propagates after the connections are closed |

## Integration assumptions and limitations

- **Trusted network, single peer.** Connections A and P are unauthenticated and unencrypted TCP, for a trusted, isolated network only. A Simulator end in the `listen` role accepts exactly one peer per connection and closes any extra peer. On A the Simulator treats any valid `approved_command` from its peer as Supervisor-approved, so the peer of A must be the Supervisor. Binding a listener to a non-loopback address logs a warning.
- **Connection loss.** Loss of A is handled by its `on_disconnect` policy (`reconnect`, or `exit` which ends the run). Loss of P never ends the run. Nothing is buffered while a link is down: Telemetry and Proposals for those cycles are dropped and counted.
- **Blocking connect.** A `connect`-role attempt can block a cycle for up to the configured send timeout, which is far longer than a 10 ms control period.
- **No unattended run yet.** Without a freshness policy, the first cycle that has no fresh Command raises `PolicyPendingError` (D6). The arm starts with no Command, so this is normally the first cycle.

## Pending decisions

These are unresolved. The Simulator implements none of them and has no defaults for them.

| ID | Pending decision | Current Simulator behaviour |
|---|---|---|
| D1 | Port numbers for A and P | Must be supplied in the mapping |
| D2 | Which side listens on each connection | Must be supplied in the mapping |
| D5 | Several Commands in one cycle | Raises `MultipleCommandsError` |
| D6 | Velocity when no fresh Command, stale Command or lost connection (hold or zero) | Raises `PolicyPendingError` unless the caller injects a policy |
| D7 | Config file format | No file loading; `run_from_config` takes a parsed mapping |
| D8 | Team velocity limit and how R2 derives from it | R2 takes explicit `vx`, `vy`; no velocity limit in the Simulator |
| D21 | Priority between generators and overlapping R2/R3 windows | Two or more generators raise `ArbitrationPendingError` unless the caller injects a rule |
| D25 | Nominal startup consistency checks and final-step details | Startup checks not implemented |
