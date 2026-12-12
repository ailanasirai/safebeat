# SafeBeat Python Simulator: Integration and Protocol Note

This note is for the team members integrating the QNX Safety Supervisor, the AI Planner and the dashboard with the host-side Python Simulator and Fault Injector (`simulator/`). It describes the code as it exists on this branch.

> Placeholder values, not team-approved, not clinical or safety limits. This is a hackathon simulation. It makes no clinical safety claim and is not certified for any medical or safety use.

**Status.** Requirements Revision 6 (`.kiro/specs/python-simulator-fault-injector/requirements.md`) is **not approved**. The Supervisor developer's acknowledgement of Requirements 12.5 and 12.6 is **outstanding**. Decisions D6, D15, D18, D19 and the D20 values are team-confirmed. D5 (latest Command wins) is confirmed by Aila and implemented, but the formal requirements update is still pending: Revision 6 still lists D5 as PENDING (see [Several Commands in one cycle](#several-commands-in-one-cycle-d5-confirmed-by-aila)). The pending decisions listed in [Pending decisions](#pending-decisions) are not implemented and must not be assumed.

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
| Control period | 10 ms | `loop.cycle_interval_ms` in the config mapping (no default); `dt = cycle_interval_ms / 1000` | Sends one fresh approved Command every 10 ms cycle (confirmed); must know `dt` to check trajectories |
| Telemetry freshness limit | 50 ms | Not used by the Simulator | Supervisor enforces it (Requirement 12.5) |
| `command_stale_timeout_cycles` | 5 | `velocity.command_stale_timeout_cycles` in the config mapping (no default). A Command is applied only in the cycle it is read. Without a newer one it is missing at ages 1 to 5 and stale from age 6; either way the arm is held still (D6). This value only classifies missed cycles for logging and counting; it is not a Command lifetime | Not a Supervisor timing value: the Supervisor sends a fresh Command every cycle |
| Trajectory validation horizon | 6 cycles | Not used by the Simulator | Supervisor-side validation horizon (Requirement 12.6): how far ahead it checks a candidate Command's trajectory. It is **not** a Command lifetime |

The Simulator's `t_ms` is cycle based: it advances by exactly `cycle_interval_ms` per cycle, in fixed-step and in real-time mode alike. How `t_ms` should relate to wall-clock time in real-time mode is not specified. When the approved Command is missing or stale the arm is held still (D6, see [Missing or stale Commands](#missing-or-stale-commands-d6-team-confirmed)).

## Supervisor contract (Requirement 12, D19 team-confirmed)

These are the Supervisor's responsibilities. **This repository contains no Supervisor code, and none of these has been verified here.** The Simulator's tests use a stub Supervisor that only copies or drops Proposals; it is not validation.

- Validate every Proposal through one validation path, whether it came from the nominal generator, R2, R3 or the external Planner.
- Validate against the arm's **latest actual position** (`arm_x`, `arm_y`) from the most recent Telemetry, not against any planned position.
- Check the **whole swept trajectory** of a candidate Command against the keep-out geometry over the 6-cycle trajectory validation horizon. The horizon is how far ahead the Supervisor checks; the Simulator still applies each approved Command for one cycle only.
- Enforce the **Telemetry freshness** limit using the Supervisor's own monotonic receive clock, not by comparing `t_ms` with its clock. Do not approve movement on absent, stale, repeated or regressing Telemetry.
- Account for **command staleness** by sending **one fresh approved Command every 10 ms cycle** (confirmed). The Simulator applies each approved Command for one cycle only and holds the arm still in every cycle without a fresh one (D6), so silence on Connection A stops the arm in the next cycle.
- Send only validated Commands on Connection A. To stop the arm, send an approved safe-stop Command, `{"type":"approved_command","vx":0.0,"vy":0.0}` (confirmed); the Simulator applies it as a normal Command.

The detail of 12.5 and 12.6 awaits the Supervisor developer's acknowledgement.

## Running the Simulator

There is no command-line interface and no config-file loader yet (D7 is pending). The entry point is the Python function `run_from_config` in `simulator/app.py`:

```python
run_from_config(
    mapping,                 # an already-parsed config mapping
    *,
    max_cycles=None,         # stop after this many cycles
    duration_s=None,         # stop once this many seconds have passed (checked after each cycle)
    freshness_policy=None,   # omitted: the D6 hold-still policy (HoldStillPolicy)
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
| `ArbitrationPendingError` (D21), or `PolicyPendingError` from a caller-injected policy | Not converted: the exception propagates after the connections are closed |

## Integration assumptions and limitations

- **Trusted network, single peer.** Connections A and P are unauthenticated and unencrypted TCP, for a trusted, isolated network only. A Simulator end in the `listen` role accepts exactly one peer per connection and closes any extra peer. On A the Simulator treats any valid `approved_command` from its peer as Supervisor-approved, so the peer of A must be the Supervisor. Binding a listener to a non-loopback address logs a warning.
- **Connection loss.** Loss of A is handled by its `on_disconnect` policy (`reconnect`, or `exit` which ends the run). Loss of P never ends the run. Nothing is buffered while a link is down: Telemetry and Proposals for those cycles are dropped and counted.
- **Blocking connect.** A `connect`-role attempt can block a cycle for up to the configured send timeout, which is far longer than a 10 ms control period.
- **Before the Supervisor connects** the arm is held still, and each such cycle is logged as a missing Command (D6).

## Missing or stale Commands (D6, team-confirmed)

Implemented by `simulator/velocity.py::HoldStillPolicy`, the default in `build_simulation` and `run_from_config`.

- In every cycle without a fresh approved Command the arm is held still: `vx = 0`, `vy = 0`. An old Command is never repeated or reused.
- The Command is **missing** when its age is at most `command_stale_timeout_cycles` (5, configurable), or when Connection A is down, and **stale** when its age exceeds it.
- Each such cycle logs one warning on the `simulator.velocity` logger, `approved Command missing: ...` or `approved Command stale: ...`, with the state, age and timeout.
- A deliberate safe-stop Command (`vx = 0`, `vy = 0`) is a fresh Command, not a missing one: it is applied and not counted.

**Missing-Command event counter.** `VelocitySelector.event_counts` returns a copy of a dictionary keyed by `CommandState`, with one count per logged event:

| Key | Counts cycles in which |
|---|---|
| `CommandState.NO_NEW_COMMAND` | no fresh approved Command arrived and the last one is at most `command_stale_timeout_cycles` old (missing) |
| `CommandState.STALE` | no fresh approved Command arrived and the last one is older than that (stale) |
| `CommandState.CONNECTION_LOST` | Connection A was down (missing) |

How to read it for integration results:

- When building the run with `build_simulation(config)` and `SimulationDriver.from_simulation(simulation, pacer=...)`, read `simulation.selector.event_counts` after `run()` returns.
- `run_from_config` returns only the exit status and does not expose the counter. With it, count the `simulator.velocity` warning lines instead; each line is one counted event.

## Several Commands in one cycle (D5, confirmed by Aila)

Network timing can deliver more than one `approved_command` before the Simulator's next cycle reads Connection A. The latest one wins.

**Status.** Aila (Supervisor owner) confirmed this behaviour after several Commands arrived in one cycle during her integration runs, and the Simulator implements it. End-to-end QNX integration is not verified by this repository's tests. The requirements specification has not been updated: Revision 6 still marks D5 as PENDING, with latest-Command-wins as its working assumption (Requirement 4A.6), and Revision 6 itself is not approved.

- All lines read from Connection A in a cycle are processed in arrival order before the velocity is selected. The last valid `approved_command` among them is applied in that cycle.
- The earlier Commands of that cycle are superseded: never applied, not kept, and counted in `VelocitySelector.commands_superseded` (read `simulation.selector.commands_superseded` after `run()` returns). Every valid `approved_command` line, superseded or not, is still counted in `LoopCounters.commands_accepted`.
- The applied Command lasts for that one cycle only. If the next cycle has no fresh Command, D6 holds the arm still; a superseded or earlier Command is never reused.
- Invalid and misdirected lines in the same read are discarded as before and never replace a valid Command.

## Pending decisions

These are unresolved. The Simulator implements none of them and has no defaults for them.

| ID | Pending decision | Current Simulator behaviour |
|---|---|---|
| D1 | Port numbers for A and P | Must be supplied in the mapping |
| D2 | Which side listens on each connection | Must be supplied in the mapping |
| D7 | Config file format | No file loading; `run_from_config` takes a parsed mapping |
| D8 | Team velocity limit and how R2 derives from it | R2 takes explicit `vx`, `vy`; no velocity limit in the Simulator |
| D21 | Priority between generators and overlapping R2/R3 windows | Two or more generators raise `ArbitrationPendingError` unless the caller injects a rule |
| D25 | Nominal startup consistency checks and final-step details | Startup checks not implemented |
