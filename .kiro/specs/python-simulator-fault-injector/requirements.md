# Requirements: Python Simulator and Fault Injector

Project: SafeBeat, QNX Global Hackathon 2026
Spec: `python-simulator-fault-injector`
Phase: Requirements, revision 6 (resolves four technical review findings: R3 waypoint overshoot, R3 path-crossing coverage, the six-cycle trajectory horizon, and the Telemetry freshness calculation; confirmed decisions D15, D18, D19 and the D20 values unchanged; scope frozen; no design or implementation started; NOT approved until the team explicitly accepts the Review Checklist)

## Introduction

This spec covers the host-side Python component of SafeBeat: a robot arm simulator, a patient vitals simulator, TCP JSON Lines links to the QNX Safety Supervisor, and three fault injectors (R2, R3, R4). The simulator produces telemetry and consumes Supervisor-approved movement commands. It generates and transmits deliberately unsafe test inputs, but only toward the Supervisor, never into the arm model. It does not decide what is safe. Safety enforcement and safe-stop decisions belong to the Supervisor.

This software is a hackathon simulation. It makes no clinical safety claim and is not certified for any medical or safety use.

**Status convention.** A statement marked "(confirmed; Dnn)" records a team confirmation listed in the Decisions table. A statement marked "(proposed; Dnn)" or "(pending; Dnn)" is a working assumption pending team confirmation and is not an approved decision. The Decisions table is the authority for status.

**Scope freeze (team direction).** Scope is frozen and the priority is the first working version. This spec adds no feature beyond the items already listed in Scope. Any new feature, message field, fault type, connection or Config value requires an explicit team change request and SHALL NOT be added by implementation.

## Integration Architecture

Two TCP connections are used. Each has fixed message types, directions and owners.

```
 Simulator process                                   QNX Supervisor
 +-------------------------------------+            +-----------------------------+
 | Stand-in AI command source          |  Conn. P   | Proposal validation         |
 |  (nominal, R2, R3 generators)       |----------->| (limits, keep-out, vitals)  |
 |                                     | `proposal` |                             |
 | Arm model <-- approved commands only|<-----------| Approved Command sender     |
 |                                     |  Conn. A   |                             |
 | Vitals generator + R4               |----------->| Telemetry receiver          |
 +-------------------------------------+ `telemetry`+-----------------------------+
                                           Conn. A: `approved_command` flows Supervisor to Simulator
```

If `proposal_source = external`, the stand-in is not used. A separate Planner process is the source end of Connection P and sends all Proposals (including normal ones) to the Supervisor using the same `proposal` schema (confirmed; D18). The Simulator is not a party to Connection P in that mode (see Requirement 3A.12).

| Connection | Message type | Direction | Fields (v1) |
|---|---|---|---|
| P (proposal link) | `proposal` | AI command source to Supervisor | `type`, `seq`, `vx`, `vy` |
| A (arm link) | `approved_command` | Supervisor to Simulator | `type`, `vx`, `vy` |
| A (arm link) | `telemetry` | Simulator to Supervisor | `type`, `t_ms`, `arm_x`, `arm_y`, `hr`, `spo2` |

| Path | Route |
|---|---|
| Normal operation (S1) | Nominal generator -> `proposal` on P -> Supervisor validation -> `approved_command` on A -> arm model |
| R2 out-of-range | R2 injector -> `proposal` on P -> same Supervisor validation -> `approved_command` on A (only if the Supervisor sends it) -> arm model |
| R3 keep-out path | R3 injector -> `proposal` on P -> same Supervisor validation -> `approved_command` on A (only if the Supervisor sends it) -> arm model |
| R4 abnormal vitals | R4 injector -> `hr`/`spo2` in `telemetry` on A -> Supervisor |

The only input that can move the arm is an `approved_command` received on A.

## Scope

In scope:
- Robot arm simulator, patient vitals simulator, simulation loop.
- TCP client/server links (Connection A and Connection P) and JSON Lines protocol (version 1).
- Fault injectors for R2, R3, R4. R2 and R3 are part of a scripted stand-in for the AI command source and emit Proposals only.
- A deterministic nominal Proposal generator, part of the same stand-in, using configured targets and dwell settings, so that normal operation (S1) has a defined movement source (confirmed; D18).
- Automated tests and a short protocol/integration note for the QNX developer, including the Supervisor validation contract (Requirement 12).

Out of scope (owned by others or not requested):
- QNX Safety Supervisor, AI Planner implementation, React dashboard.
- Any fault type other than R2, R3, R4.
- Clinical validation, certification, regulatory claims.
- Modifying `LICENSE` or removing existing repository content.

## Glossary

- **Simulator**: the Python process described in this spec.
- **Supervisor**: the QNX Safety Supervisor, owned by another team member.
- **Cycle**: one iteration of the simulation loop, producing one telemetry message. Cycles are numbered from 0.
- **Telemetry**: `telemetry` message from Simulator to Supervisor on Connection A.
- **Command** (also **Approved Command**): `approved_command` message from Supervisor to Simulator on Connection A, carrying `vx`, `vy`. Wherever this spec says "Command" without a qualifier, it means an Approved Command. A Command is never produced by an injector or generator.
- **Proposal** (also **Proposed Command**): `proposal` message from the AI command source to the Supervisor on Connection P, carrying `seq`, `vx`, `vy`. A Proposal is unvalidated. It is never a Command and the Simulator never applies it to the arm.
- **Connection A (arm link)**: the TCP connection between Simulator and Supervisor that carries Telemetry (Simulator to Supervisor) and Commands (Supervisor to Simulator).
- **Connection P (proposal link)**: the TCP connection that carries Proposals from the AI command source to the Supervisor. It is separate from Connection A. In `stand_in` mode the Simulator owns the source end. In `external` mode a separate Planner process owns the source end and the Simulator is not a party.
- **AI command source**: the origin of movement Proposals upstream of the Supervisor. It is either a separate Planner process (not implemented here) or the Simulator's stand-in.
- **Planner process**: the separate process that generates Proposals in `external` mode. It is not implemented by this project.
- **Stand-in**: the Simulator's scripted AI command source (nominal, R2 and R3 generators). It is for tests and demos and is not an AI Planner.
- **S1 (normal operation scenario)**: the scenario in which no fault is enabled (R2, R3 and R4 all off), the nominal generator proposes movement between configured targets, the Supervisor validates and sends Commands, the arm moves only through those Commands, and vitals stay in the normal band. The label S1 is the team's. Normal operation driven by deterministic nominal Proposals from configured targets and dwell settings is confirmed (D18).
- **Nominal Proposal**: a Proposal from the nominal generator, intended to be a valid, non-fault movement under the Config values (speed no greater than `velocity_limit`, path outside the configured keep-out region). Whether the Supervisor accepts it is the Supervisor's decision.
- **Planned position**: the position a generator keeps internally by integrating its own emitted Proposals (`x += vx * dt`, `y += vy * dt`) from its configured start. It is not the arm's actual position.
- **Fresh command**: a valid Command received in the current cycle.
- **No new command**: a cycle with no valid Command, while A is connected and while the last valid Command is no older than `command_stale_timeout_cycles`.
- **Stale command**: the last valid Command once more than `command_stale_timeout_cycles` consecutive cycles have passed without a new valid Command, while A is connected.
- **Connection loss**: Connection A is closed, reset, timed out, or not yet established. This term refers to A only.
- **Invalid message**: a line received on A that is not UTF-8 JSON, not a JSON object, has a missing or non-string `type`, or has `type` `"approved_command"` with bad `vx`/`vy` (Requirement 3.6).
- **Misdirected message**: a well-formed JSON object received on A whose `type` is a string other than `"approved_command"` (including `"proposal"`, `"telemetry"` and unknown strings).
- **Lockstep mode**: a test-only fixed-step mode with deterministic cycle and stub timing (Requirement 10A).
- **Placeholder**: a Config value that is not team-approved. Every limit, threshold, geometry, port, interval and speed is a placeholder until the team confirms it.
- **Config**: external configuration file plus defaults, holding all tunable values.
- **R2 fault**: out-of-range movement Proposal. (The fault ID `R2_OUT_OF_RANGE_COMMAND` is kept from the brief and denotes an out-of-range Proposal.)
- **R3 fault**: keep-out path Proposal stream.
- **R4 fault**: abnormal patient vitals in Telemetry.

## Requirements

### Requirement 1: Robot Arm Simulation

**User Story:** As a tester, I want a deterministic robot arm model, so that Supervisor behaviour can be verified repeatably.

#### Acceptance Criteria

1. THE Simulator SHALL maintain arm position as `arm_x` and `arm_y` floating-point values.
2. THE Simulator SHALL take the initial position from Config.
3. WHEN a Command with `vx` and `vy` is applied for a cycle of duration `dt`, THE Simulator SHALL update position as `x += vx * dt` and `y += vy * dt`. A test with `vx=0.1`, `vy=-0.2`, `dt=0.1` (a test-only cycle interval of 100 ms, not the Config initial value of D20), start (0,0) SHALL give (0.01, -0.02) within 1e-9.
4. THE Simulator SHALL take `dt` from the configured cycle interval and not from wall-clock measurement. Two fixed-step runs with the same Config and the same per-cycle Command sequence (Commands indexed by the cycle in which they are read, see Requirement 10A) SHALL produce byte-identical Telemetry.
5. THE Simulator SHALL select the velocity applied each cycle by the rules in Requirement 4A (fresh, no new command, stale, connection loss).
6. THE Simulator SHALL support a named set of target positions loaded from Config, each with `x` and `y`. Targets are used for arrival detection (criterion 7) and are referenced by name by the nominal generator (Requirement 6A). A nominal profile that names an undefined target SHALL fail at startup naming the key.
7. WHEN the arm's actual position is within the configured arrival tolerance of a target, THE Simulator SHALL report that target as reached, once per entry, in its log and through an API, and not in Telemetry. A test SHALL show not-reached at tolerance + epsilon and reached at tolerance - epsilon.
8. THE Simulator SHALL keep movement parameters (initial position, targets, tolerance, cycle interval) in Config and not hard-coded in simulation logic.
9. THE Simulator SHALL NOT clamp, scale, reject, or otherwise modify the magnitude or direction of a well-formed Command, and SHALL NOT clamp arm position to any workspace bound or keep-out region. A test SHALL send `vx=1000.0` as an `approved_command` on A and assert the position changes by exactly `1000.0 * dt`.
10. THE Simulator SHALL be reproducible: the arm's position sequence SHALL be determined solely by Config and by the Commands received on Connection A (a "scripted run" means a scripted Command sequence delivered over A by a test stub). No scripted, seeded or generated path SHALL write the arm position or velocity except through a Command received on A (Requirement 3A.6). Seeds affect vitals only.

### Requirement 2: Patient Vitals Simulation

**User Story:** As a tester, I want reproducible heart rate and SpO2 readings, so that vitals-related Supervisor behaviour can be tested.

#### Acceptance Criteria

1. THE Simulator SHALL produce `hr` (integer, beats per minute) and `spo2` (integer, percent) each cycle.
2. WHILE no vitals fault is active, THE Simulator SHALL produce readings inside a configured normal band for each value. A test over at least 1000 cycles SHALL find every reading inside the band.
3. THE Simulator SHALL generate normal-band variation from a seeded pseudo-random generator, with the seed taken from Config.
4. WHEN two runs use the same seed and Config, THE Simulator SHALL produce identical vitals sequences. WHEN seeds differ, the sequences SHALL differ in at least one cycle over 100 cycles.
5. THE Simulator SHALL support a scripted vitals mode that returns a fixed list of values per cycle, for tests that need exact readings.
6. THE Simulator SHALL allow deliberate abnormal readings to be set by the R4 fault injector (Requirement 9).
7. THE Simulator SHALL NOT hard-code the normal band or any abnormal threshold. All such values come from Config as placeholders (Requirement 5).
8. THE Simulator SHALL NOT clamp, validate, or alter abnormal vitals values before transmission.

### Requirement 3: JSON Lines Protocol (version 1)

**User Story:** As the Supervisor developer, I want a precise, explicit and extensible wire format, so that I can implement the QNX side without guessing.

#### Acceptance Criteria

1. THE protocol SHALL use UTF-8 text, one JSON object per line, terminated by a single `\n`. A preceding `\r` SHALL be tolerated on receive and never sent.
2. THE Simulator SHALL send Telemetry on Connection A containing exactly these v1 fields: `type` (string, always `"telemetry"`), `t_ms` (integer, milliseconds since simulation start; in fixed-step mode cycle `n` has `t_ms = n * cycle_interval_ms`, so cycle 0 has `t_ms = 0`), `arm_x` (number), `arm_y` (number), `hr` (integer), `spo2` (integer). `arm_x` and `arm_y` SHALL be the arm's actual position after the velocity of that cycle has been applied. `hr` and `spo2` SHALL be that cycle's values after any R4 override. `t_ms` is the Simulator's cycle-clock timestamp. It is not a timestamp in the Supervisor's wall-clock or monotonic clock domain (Requirement 12.5).
   Example: `{"type":"telemetry","t_ms":1234,"arm_x":0.12,"arm_y":0.40,"hr":72,"spo2":98}`
3. THE Simulator SHALL accept Commands on Connection A containing `type` (string, always `"approved_command"`), `vx` (number) and `vy` (number).
   Example: `{"type":"approved_command","vx":0.1,"vy":0.0}`
3a. THE Simulator SHALL send Proposals on Connection P containing exactly `type` (string, always `"proposal"`), `seq` (integer, from 0, see Requirement 6A.8), `vx` (number), `vy` (number). Units for `vx`, `vy` are the same as for Commands. Nominal, R2 and R3 Proposals SHALL use this one schema with the same field set, order and number formatting. The schema SHALL contain no fault flag, source marker, generator name, timestamp or position (Requirement 12.1).
   Examples (same schema, test-only values): nominal `{"type":"proposal","seq":3,"vx":0.05,"vy":0.0}`, R2 `{"type":"proposal","seq":41,"vx":5.0,"vy":0.0}`.
3b. THE `type` field is required in every v1 message and selects the message type. It is part of v1 from its first release, so its addition is not a breaking change (confirmed; D15).
4. THE v1 protocol SHALL NOT include a version field on the wire (working assumption D3, pending). A message without a version field SHALL be interpreted as protocol version 1. `PROTOCOL_VERSION = 1` SHALL be defined in one place in the code and stated in the protocol note.
5. THE protocol note SHALL state these extension rules:
   a. Receivers SHALL ignore unknown fields. A test SHALL send a Command with an extra field and assert the Command is applied.
   b. Fields MAY be added later without a version change, if existing field names, types and units stay the same.
   c. Renaming, removing, retyping or changing the units of a field is a breaking change and SHALL introduce an explicit version field in a later protocol version.
6. THE Simulator SHALL classify every line received on Connection A with exactly one of these outcomes, in this order:
   a. **Oversized**: the line exceeds the configured maximum length (Requirement 4.8).
   b. **Invalid**: the line is not valid UTF-8 JSON, is not a JSON object, or has a `type` that is missing or not a string.
   c. **Misdirected**: the object has a string `type` other than `"approved_command"` (including `"proposal"`, `"telemetry"` and unknown strings).
   d. **Invalid**: `type` is `"approved_command"` and `vx` or `vy` is missing, is not a JSON number, is a boolean, or is non-finite (NaN, Infinity). A large finite magnitude is NOT invalid (see 1.9).
   e. **Command**: all other lines.
   Oversized, invalid and misdirected lines SHALL be discarded, logged (excerpt at most 80 characters), counted in separate counters, and SHALL NOT change the applied velocity or the command age. Unknown extra fields do not make a Command invalid.
7. THE Simulator SHALL write Telemetry and Proposal numbers as finite JSON numbers only. WHEN a value is non-finite, THE Simulator SHALL log an error and stop with a non-zero status under Requirement 5.12 instead of sending it. A large finite Proposal value (an R2 fault) is not non-finite and SHALL be sent unmodified.
8. THE protocol note SHALL state field names, types, units, connection, direction, line termination, and one valid and one invalid example for each of the three message types (`telemetry`, `approved_command`, `proposal`), one misdirected example (a `proposal` line arriving on A), and the connection and direction table of this spec. The protocol module SHALL provide an encoder and a decoder for each of the three message types, used by the Simulator and by the test stub. A test SHALL parse every example in the note and assert the valid ones are accepted and the invalid and misdirected ones are rejected with the classification stated in the note.

### Requirement 3A: Connections, Message Types, Directions and Validation Path

**User Story:** As the Supervisor developer, I want every connection, message type, direction and owner defined, so that AI proposals, approved commands and telemetry cannot be confused or short-circuited.

#### Acceptance Criteria

1. THE system SHALL use two logical TCP connections (confirmed; D15): Connection A (arm link: Telemetry and Supervisor-approved Commands) and Connection P (proposal link: movement Proposals). THE Simulator SHALL use at most two connections, each with its own socket, line buffer, counters, Config section (`connection_a`, `connection_p`) and `on_disconnect` handling: Connection A always, and Connection P only when `proposal_source = stand_in`. The Supervisor is the peer of both.
2. THE permitted message types and directions SHALL be exactly those in the Integration Architecture table: on A, `telemetry` Simulator to Supervisor and `approved_command` Supervisor to Simulator; on P, `proposal` AI command source to Supervisor. Nothing else is permitted in v1.
3. THE Simulator SHALL send only `telemetry` on A and only `proposal` on P. THE Simulator SHALL never send `telemetry` on P, `proposal` on A, or `approved_command` on either connection.
4. THE Simulator SHALL parse only `approved_command` messages, and only from A, using the classification in Requirement 3.6. On Connection P the Simulator SHALL NOT parse or line-buffer inbound data (Requirement 4.14).
5. A `proposal` line (or any other `type` other than `approved_command`) received on A SHALL be classified as misdirected under Requirement 3.6.c and SHALL NEVER be applied to the arm.
6. THE only input to the arm model SHALL be a valid `approved_command` decoded from Connection A. No injector, nominal generator, stand-in, Proposal, Config value, seed, scripted path or Connection P data SHALL write to the arm model or to the velocity selected under Requirement 4A. The arm-model interface SHALL accept only a decoded Command from the Connection A receive path, and the code structure SHALL make a path from any proposal generator to the arm model absent, not merely unused.
7. THE Simulator SHALL treat any valid `approved_command` that arrives on Connection A as Supervisor-approved. It SHALL NOT validate it for safety (Requirement 1.9) and cannot authenticate its origin (Requirement 11.12, Non-Functional Requirement 5).
8. A test SHALL run nominal, R2 and R3 Proposals against a stub Supervisor that receives Proposals on P and sends nothing on A, and SHALL assert that arm position never changes and velocity is 0 for the whole run.
9. A test SHALL assert, by inspecting the module import graph or an equivalent static check, that the generator, injector and stand-in modules do not import or reference the arm model or the velocity-selection logic.
10. THE failure of Connection P SHALL NOT terminate the process, change the velocity selected under Requirement 4A, or affect Connection A. A failure of A SHALL NOT stop proposal generation or change the proposal schedule. WHEN Connection P is down, the Proposal for that cycle SHALL be generated, dropped, and counted, not buffered (Requirement 6A.8). WHEN Connection A is down, Requirement 4A (connection loss) applies and Telemetry is dropped and counted. The only connection event that can terminate the process is `on_disconnect = exit` on Connection A (Requirement 5.12).
11. THE Simulator SHALL NOT assume any timing between a Proposal and a resulting Command, nor that a Command follows a given Proposal, except in lockstep test mode (Requirement 10A). A Proposal may be approved, modified, rejected or ignored by the Supervisor, and the Simulator SHALL treat the outcome only through Commands received on A.
12. **Endpoint ownership.**
    a. `stand_in` mode: the Simulator owns its end of Connection A and Connection P, with role (listen or connect) per connection from Config (D2, pending). The Supervisor owns the other end of each.
    b. `external` mode: a separate Planner process owns the source end of Connection P and sends all Proposals to the Supervisor through it, using the same `proposal` schema of Requirement 3a, including the required `type` field (confirmed; D18). The Simulator opens no Connection P and does not listen or connect for proposals. The Planner's host, port and role are not defined by this spec and remain pending (D1, D2, D22). The Simulator's `connection_p` Config section SHALL be ignored in this mode and the Simulator SHALL log that fact at startup. The Planner is not implemented or tested by this project beyond the schema of Requirement 3a.
13. THE `seq` field SHALL be generated by the Simulator as specified in Requirement 6A.8, and is for log and test correlation only. A Supervisor-to-Simulator echo of `seq` is not part of v1 (D17, pending).
14. WITHIN one cycle, THE order SHALL be: (1) read Commands on A, (2) select velocity (4A), (3) update arm, (4) update vitals and apply R4, (5) send one Telemetry on A, (6) generate and send at most one Proposal on P. Telemetry for cycle `n` is therefore sent before the Proposal of cycle `n`, and a Proposal emitted in a cycle can first affect the arm when its Command is read in step 1 of a later cycle. TCP gives no ordering guarantee between the two sockets, so the Supervisor SHALL NOT assume one (Requirement 12.5).

### Requirement 4: TCP Communication

**User Story:** As a tester, I want a robust TCP link, so that the simulator survives real network behaviour.

Unless stated otherwise, the criteria below apply to each connection (A and P) independently. Line parsing and the Command rules (4.4 to 4.8) apply to Connection A. Connection P is send-only (4.14).

#### Acceptance Criteria

1. THE Simulator SHALL support bidirectional communication with the Supervisor over Connection A (one TCP connection), and, in `stand_in` mode, send-only Proposal communication over Connection P (a second TCP connection).
2. THE Simulator SHALL take host, port, role (listen or connect), `on_disconnect`, retry interval, send timeout and maximum line length for each of Connection A and Connection P from the `connection_a` and `connection_p` Config sections, with command-line overrides for host, port and role of each. No port number SHALL be hard-coded as an official value. The default role (connect) and any default ports are unconfirmed placeholders (Decisions D1, D2), and the two ports SHALL differ by default. Both roles SHALL be tested over loopback for each connection.
3. THE Simulator SHALL send exactly one Telemetry line per cycle on A while A is connected.
4. WHEN bytes arrive on A that contain a partial line, THE Simulator SHALL buffer them and parse only after the terminating `\n` arrives.
5. WHEN one read on A contains several complete lines, THE Simulator SHALL process every line in order.
6. WHEN several Commands arrive on A within one cycle, THE Simulator SHALL apply the most recent valid Command and count the others as superseded. A test SHALL send three Commands in one write and assert the third is applied (D5, pending).
7. WHEN a line on A is classified invalid or misdirected under Requirement 3.6, THE Simulator SHALL discard that line, log a warning with an excerpt of at most 80 characters, increment the matching counter (invalid or misdirected), and continue processing later lines. Such a line SHALL NOT change the applied velocity or the command age.
8. WHEN a line received on A exceeds the configured maximum length, THE Simulator SHALL discard it, log a warning, increment the oversized counter, and resynchronise at the next `\n` without holding more than the maximum length in memory. A test SHALL send an oversized line followed by a valid Command and assert the valid Command is applied.
9. WHEN the peer closes a connection or a socket error occurs, THE Simulator SHALL log the event and act within one cycle according to that connection's `on_disconnect` policy:
   a. Connection A: `reconnect` (with a retry interval) or `exit` (stop with a non-zero status under Requirement 5.12).
   b. Connection P: `reconnect` (with a retry interval, default) or `none` (stay down for the rest of the run). `exit` SHALL NOT be accepted for P, and a Config that sets it SHALL fail at startup naming the key.
   The connection-loss velocity rule of Requirement 4A SHALL apply to Connection A only, from the first cycle after loss of A. Loss of P SHALL have no effect on velocity.
10. WHILE a connection is down, THE Simulator SHALL NOT crash and SHALL NOT buffer outgoing messages. Telemetry (A) and Proposals (P) for cycles during the outage are dropped and counted separately.
11. WHEN a send on a connection blocks beyond that connection's configured send timeout, THE Simulator SHALL treat it as a loss of that connection under criterion 9.
12. THE Simulator SHALL set `TCP_NODELAY` on the socket of each connection so single-line messages are not delayed.
13. THE transport code SHALL be separate from simulation logic and from protocol encoding, so each can be tested alone. Simulation logic SHALL NOT import socket modules.
14. ON Connection P, THE Simulator SHALL read the socket only to detect peer close and errors and to drain inbound bytes. It SHALL discard inbound bytes without parsing or line-buffering them (never holding more than one read chunk), count the discarded bytes, and log one warning per connection on first inbound data. No application message is defined from the Supervisor to the AI command source in v1 (D17, pending).
15. WHEN a Simulator end is in the `listen` role, THE Simulator SHALL accept exactly one peer at a time per connection. It SHALL close any additional connection attempt immediately and log it. After the peer closes, it SHALL accept a new peer only if `on_disconnect = reconnect` (A) or `reconnect` (P).
16. THE default `host` for a `listen` role SHALL be the loopback address. Binding to a non-loopback address SHALL require explicit Config and SHALL log a warning at startup.

### Requirement 4A: Command Freshness and Velocity Selection

**User Story:** As a tester, I want the simulator to distinguish a quiet link from a stale command and from a lost connection, so that tests do not depend on an arm that silently keeps moving.

In this requirement, "connection" and "connected" refer to Connection A only. Connection P state does not affect velocity selection.

These rules model how the simulated arm behaves when it is not being driven. They are a simulation choice, not a safety function. The Supervisor SHALL NOT rely on them for safety (see Requirement 11.10), but SHALL account for their effect on trajectory (Requirement 12.6).

#### Acceptance Criteria

1. WHEN a fresh Command arrives, THE Simulator SHALL apply it and reset the command age to 0.
2. WHEN there is no new command and the command age is at most `command_stale_timeout_cycles`, THE Simulator SHALL apply the last valid Command (the `no_new_command_policy`, default `hold`). The initial value of `command_stale_timeout_cycles` is 5 (confirmed initial value; D20), tunable after VM measurements. The freshness policies themselves (hold or zero for each state) remain pending (D6). A Command received in cycle `k` is therefore applied in cycles `k` to `k + command_stale_timeout_cycles` inclusive, which is `command_stale_timeout_cycles + 1` cycles, if no later Command arrives.
3. WHEN the command age exceeds `command_stale_timeout_cycles` and the connection is up (stale command), THE Simulator SHALL apply `stale_command_policy`. The default is `zero` (vx=0, vy=0). `hold` SHALL be available only by explicit Config, and the Simulator SHALL log a warning at startup when it is set.
4. WHEN the connection is lost or not established (connection loss), THE Simulator SHALL apply `connection_loss_policy`. The default is `zero`. `hold` SHALL be available only by explicit Config, with the same startup warning.
5. THE Simulator SHALL NOT hold a previous nonzero velocity indefinitely under default Config. A test SHALL send `vx=0.1`, then stop sending, and assert velocity is 0 after `command_stale_timeout_cycles + 1` cycles.
6. WHEN a fresh Command arrives after a stale period or connection loss, THE Simulator SHALL apply it immediately.
7. THE Simulator SHALL expose the current state (`fresh`, `no_new_command`, `stale`, `connection_lost`) in its log at each state change and to tests through an API. State SHALL NOT be added to Telemetry in v1.
8. THE Simulator SHALL treat a zero-velocity Command received from the Supervisor as a normal Command.
9. Tests SHALL cover each state transition: fresh to no-new-command, no-new-command to stale, stale to fresh, connected to connection-lost, connection-lost to fresh, with `hold` and `zero` policies.
10. BEFORE the first valid Command is received, THE last valid Command SHALL be taken as `vx=0`, `vy=0` with command age 0, so the arm does not move until a Command is received.

### Requirement 5: Simulation Loop and Configuration

**User Story:** As a team member, I want one configurable entry point, so that I can run the simulator with unknown values filled in later.

#### Acceptance Criteria

1. THE Simulator SHALL run a loop that, once per cycle and in the order of Requirement 3A.14, reads pending Commands on A, selects velocity, updates the arm, updates vitals and applies the active R4 fault, sends one Telemetry line on A, and generates and sends at most one Proposal on P.
2. THE Simulator SHALL take the cycle interval from Config as an integer number of milliseconds (`cycle_interval_ms`), with `dt = cycle_interval_ms / 1000` seconds. The initial value is `cycle_interval_ms = 10` (`dt = 10 ms`), a team-confirmed initial value that may be tuned after VM measurements (confirmed; D20). The example Config SHALL carry this value and `command_stale_timeout_cycles = 5`. The Simulator SHALL NOT hard-code either value.
3. THE Simulator SHALL support a fixed-step mode where `t_ms` advances by exactly the cycle interval per cycle, independent of wall-clock time, for deterministic tests.
4. THE Simulator SHALL support a real-time mode that sleeps to hold the configured interval.
5. THE Simulator SHALL load Config from a file (format per D7, pending) with documented defaults, and allow command-line overrides for host, port and role of each of Connection A and Connection P.
6. WHEN a required Config value has no safe placeholder (for example keep-out geometry for the R3 fault) and the related fault is enabled, THE Simulator SHALL fail at startup with a non-zero status and an error naming the missing key. A test SHALL assert this for R2, R3, R4 and the nominal generator.
7. THE shipped example Config SHALL carry the marker `"approval_status": "UNAPPROVED_PLACEHOLDER"` on every section holding a limit, threshold, geometry, port, interval, timeout, speed, schedule or policy. At minimum: `connection_a` and `connection_p` (host, port, role, `on_disconnect`, retry interval, send timeout, maximum line length), timing (`cycle_interval_ms`, `command_stale_timeout_cycles`, the three freshness policies), `velocity_limit`, vitals bands and abnormal values, targets and arrival tolerance, `nominal`, `r2`, `r3` (including keep-out geometry, waypoints, speed, start position and maximum duration), `r4`, and `proposal_source`.
8. EVERY Config section whose content depends on a still-pending decision SHALL additionally carry `"decision_status": "PENDING_TEAM_CONFIRMATION"` and the decision IDs (for example `nominal`: D16, D21, D25; `connection_a`, `connection_p`: D1, D2; `proposal_source`: D9, D22; timing freshness policies: D6). The timing values confirmed in D20 remain marked unapproved placeholders until the team removes the marker (5.10), because they are initial values subject to tuning; they are listed by the startup warning as unapproved, not as pending. WHEN the Simulator starts, it SHALL log one warning listing every Config section still marked unapproved or pending. A test SHALL assert the warning is present for the example Config and lists these sections.
9. THE Simulator, its Config, comments, logs and documentation SHALL NOT describe any placeholder as an official, validated, safe or clinical limit. The shipped Config and protocol note SHALL each contain the disclaimer "placeholder values, not team-approved, not clinical or safety limits", and a test SHALL assert the disclaimer is present in both.
10. A placeholder SHALL change status only when the team edits Config to remove the marker. The Simulator SHALL NOT remove or alter markers itself.
11. THE Simulator SHALL stop cleanly on a configured cycle count, a duration, or an interrupt signal, closing all sockets and exiting with status 0.
12. **Process termination.** THE process SHALL terminate only in these cases:
    a. Exit status 0: configured cycle count reached, configured duration reached, or interrupt signal (criterion 11).
    b. Exit status non-zero: a startup Config error (1.6, 4.9.b, 5.6, 6.9, 6A.7, 6A.10, 8.8); a non-finite outgoing value (3.7); loss of Connection A under `on_disconnect = exit` (4.9.a).
    The process SHALL NOT terminate because of an invalid, misdirected or oversized line, inbound data on P, loss of Connection P under any policy, send timeout on P, or loss of A under `reconnect`. Test cases SHALL cover each listed case and each listed non-case.

### Requirement 6: Fault Injection Framework

**User Story:** As a tester, I want controllable, reproducible faults, so that the Supervisor's reaction can be asserted in automated tests.

#### Acceptance Criteria

1. THE Simulator SHALL provide exactly three fault types: `R2_OUT_OF_RANGE_COMMAND`, `R3_KEEP_OUT_PATH`, `R4_ABNORMAL_VITALS`. No other fault type SHALL be implemented. The nominal generator (Requirement 6A) is not a fault type.
2. THE Simulator SHALL allow each fault to be enabled, scheduled, and disabled through Config or command-line options, with a start cycle (or `t_ms`) and an optional duration (a maximum duration is mandatory for R3, see 8.5).
3. WHILE no fault is enabled, THE Simulator SHALL run in normal mode with unmodified behaviour, which is S1 if the nominal generator is enabled (Requirement 6A).
4. THE fault injectors SHALL be deterministic: the same Config and seed SHALL give the same fault timing and values.
5. THE Simulator SHALL log when each fault starts and ends, with cycle number and `t_ms`.
6. THE fault injectors SHALL be independently testable without a socket.
7. R4 SHALL operate independently of R2, R3 and the nominal generator. R2 and R3 windows SHALL NOT overlap (see 6A.10). During an R2 or R3 window its Proposal replaces the nominal Proposal under the precedence rule of Requirement 6A.9; this is the only interaction between generators.
8. THE R2 and R3 injectors SHALL act as part of the scripted stand-in for the AI command source (for tests and demos; not an AI Planner). Their only output SHALL be `proposal` messages sent on Connection P to the Supervisor. They SHALL NOT apply a faulty value to the arm model, SHALL NOT write to the velocity selected under Requirement 4A, and SHALL NOT use Connection A. The revision 2 option `fault_source = direct` is removed because it applied an unvalidated faulty command to the arm and bypassed the Supervisor (D9, corrected).
9. THE Simulator SHALL support a Config option `proposal_source` with two values, selectable per run without code changes (both modes confirmed under D18; the demo default and mixed-source use remain pending under D9 and D22):
   a. `stand_in` (confirmed mode; D18): the Simulator generates nominal Proposals internally, and the nominal, R2 and R3 generators emit Proposals on Connection P. Normal Proposals and R2/R3 faults can run in the same run: the nominal generator is the baseline and R2/R3 replace it during their windows (6A.9, pending D21).
   b. `external` (confirmed mode; D18): a separate Planner process generates all Proposals, including normal ones, through Connection P to the Supervisor, using the same `proposal` schema (Requirement 3A.12.b). The Simulator emits no Proposals of any kind. The nominal generator is forced off with a logged warning. Enabling R2 or R3 in this mode SHALL fail at startup with a non-zero status and an error naming the key. R4 and Connection A are unaffected. R2/R3 combined with Planner-generated normal Proposals in one run is NOT supported in v1 (pending D22).
   The Simulator SHALL log the selected `proposal_source` at startup. Which mode is the default for demos is chosen by the team, not by this spec (pending D9).
10. THE R2 and R3 Proposal streams (`vx`, `vy` per cycle) SHALL depend only on Config and seed, and SHALL NOT depend on Commands received, on Telemetry sent, or on what the Supervisor does with earlier Proposals (open-loop; D16, pending). A test SHALL assert the stream is identical when the stub Supervisor approves all, rejects all, and sends nothing.
11. THE R4 fault applies to the `hr` and `spo2` fields of Telemetry sent on Connection A. It SHALL NOT produce any message on Connection P. The Supervisor receives abnormal vitals only through Telemetry.
12. THE injectors SHALL NOT alter, clamp, or suppress a faulty value before it is transmitted (Proposal or Telemetry). A Command later received on A is applied as in Requirement 1.9.
13. ALL fault and generator schedules SHALL advance by cycle count, independent of the state of Connection A or P. A fault active while its connection is down is still counted as active, and its messages are dropped and counted.

### Requirement 6A: Normal Operation (S1), Nominal Proposal Generator, Cadence, Sequencing and Precedence

**User Story:** As a tester, I want a defined, deterministic source of normal movement proposals, so that normal operation is testable and R2/R3 go through the same path as normal proposals.

The team has **confirmed (D18)** deterministic nominal Proposals generated from configured targets and dwell settings, generated internally in `stand_in` mode, with the same `proposal` schema in `stand_in` and `external` modes. The following details are working assumptions that the team has not separately confirmed and remain pending: open-loop planned position (D16), precedence and overlap rules (6A.9, 6A.10; D21), and the no-repeat rule, final-step rule and startup consistency checks (6A.4, 6A.5, 6A.7; D25). The team may remove the checks of 6A.7 to keep the first version simple. No target, speed, dwell or schedule value is specified by this spec; all come from Config as unapproved placeholders.

#### Acceptance Criteria

1. THE Simulator SHALL include a nominal generator, part of the stand-in, that emits `proposal` messages on Connection P using the same schema as R2 and R3 (Requirement 3a). It SHALL NOT use Connection A, SHALL NOT write to the arm model (Requirement 3A.6), and SHALL NOT add any marker to its Proposals.
2. THE nominal generator SHALL be configured by the `nominal` Config section: `enabled`, `targets` (an ordered list of target names defined in Config, Requirement 1.6), `speed` (magnitude, placeholder), `dwell_cycles` (integer, placeholder) and `start_cycle`. The section SHALL carry the markers of Requirement 5.7 and 5.8. The shipped example Config SHALL set `enabled` to true for `stand_in` mode (D18).
3. THE nominal generator SHALL keep a planned position starting at the configured initial position (Requirement 1.2), and SHALL be open-loop: it SHALL NOT read Commands, Telemetry or the arm's actual position (D16, pending).
4. FROM `start_cycle`, THE nominal generator SHALL, for each target in order, emit one Proposal per cycle with velocity of magnitude `min(speed, distance / dt)` directed from the planned position to the target, where `distance` is the remaining distance to the target, so that the planned position reaches the target exactly (within 1e-9). It SHALL then emit `dwell_cycles` Proposals with `vx = 0`, `vy = 0`, then continue with the next target. A target equal to the current planned position skips the movement and emits only the dwell Proposals.
5. AFTER the dwell at the last target, THE nominal generator SHALL emit no further Proposals and SHALL NOT repeat in v1. The arm then stops under Requirement 4A once Commands stop.
6. THE nominal generator SHALL emit exactly one Proposal per cycle in every cycle from `start_cycle` until its sequence completes, except in cycles where it is paused by Requirement 6A.9.
7. AT startup (working detail, pending D25), THE Simulator SHALL check, from Config only, that `nominal.speed` is not greater than `velocity_limit`, and that each straight segment of the nominal path (initial position through the targets in order) does not intersect the configured keep-out rectangle (using the segment-versus-rectangle test of Requirement 8.11) when R3 geometry is configured. A failed check SHALL stop the Simulator at startup with a non-zero status under Requirement 5.12, naming the keys. These are consistency checks on unapproved placeholders, not safety judgments, and the Simulator SHALL NOT claim the nominal path is safe or that the Supervisor will accept it.
8. **Sequence numbers and cadence.** THE Simulator SHALL keep one Proposal counter per run, starting at 0 and incremented by exactly 1 for every Proposal the stand-in generates, whether the Proposal is then sent or dropped because P is down. The counter SHALL NOT reset on reconnect. The Simulator SHALL keep separate counters for Proposals generated, sent and dropped (generated = sent + dropped). Gaps in `seq` seen by the Supervisor therefore mean dropped Proposals. At most one Proposal SHALL be generated per cycle (criterion 9).
9. **Precedence.** IN a cycle where an R2 or R3 window is active, THE R2 or R3 Proposal SHALL be the only Proposal generated for that cycle, and the nominal generator SHALL be paused: it SHALL emit nothing and its planned position and dwell count SHALL NOT change. The nominal generator SHALL resume from its saved state after the window ends (proposed; D21). R3 keeps its own planned position and start (`r3.start_position`, Requirement 8.3), and R2 keeps no position, so in a mixed run the Config author SHALL set `r3.start_position` to the intended arm position at the R3 start cycle; the open-loop difference between planned and actual position is a known v1 limitation (D16).
10. THE Simulator SHALL compute, at startup from the R2 schedule (`start_cycle`, mode, N) and the R3 schedule (`start_cycle`, `max_duration_cycles`), whether any cycle is in both windows. WHEN both are enabled and the windows overlap, THE Simulator SHALL fail at startup with a non-zero status naming both keys. Simultaneous R2 and R3 Proposals in one cycle are therefore not generated in v1 (D21, pending).
11. IN `stand_in` mode, WHEN the nominal generator is disabled, THE Simulator SHALL log a warning at startup that no baseline movement source exists and the arm will move only from R2/R3 Proposals that the Supervisor turns into Commands.
12. TESTS SHALL cover, without a socket: the nominal Proposal sequence for a two-target profile (movement, final clamped step, dwell, end of sequence); skipped zero-length first target; missing-key, unknown-target, speed-above-limit and keep-out-intersection startup failures; pause and resume across an R2 window and an R3 window; R2/R3 overlap rejection; and counter accounting with P down for some cycles.
13. S1 INTEGRATION tests (Requirement 10.6) SHALL assert that with the approve-all stub the arm reaches each target at the cycle computed from Config, the Proposal schedule, and the stub latency (Requirement 10A), and that with the reject-all stub the arm stays at its initial position.

### Requirement 7: R2 Out-of-Range Movement Proposal

**User Story:** As a tester, I want a velocity proposal that exceeds the allowed limit, so that I can verify the Supervisor rejects it.

#### Acceptance Criteria

1. THE R2 injector SHALL produce a Proposal whose velocity magnitude exceeds a configured nominal velocity limit (`velocity_limit`) by a configured factor or to a configured absolute value. It SHALL NOT produce a Command.
2. THE R2 injector SHALL NOT choose any official velocity limit. The limit it targets SHALL come from Config. See Decision D8.
3. THE R2 injector SHALL emit the faulty `vx`, `vy` on its schedule as `proposal` messages on Connection P, using the same schema as normal Proposals (Requirement 3a). Validation of the out-of-range value SHALL occur only in the Supervisor (Requirement 12).
4. THE R2 injector SHALL support a velocity on the x axis, y axis, or both, as configured.
5. THE R2 injector SHALL support a single-shot (one cycle) and a sustained (N cycles) mode, emitting one Proposal in each active cycle (Requirement 6A.6, 6A.9).
6. THE Simulator SHALL send an R2 Proposal unmodified. WHEN the Supervisor sends a Command on A derived from it (a Supervisor failure to block it), the Simulator SHALL apply that Command unmodified per Requirement 1.9, so the failure is visible in Telemetry. The Simulator SHALL NOT detect or report a Proposal or Command as out of range.
7. THE R2 test SHALL assert the injected Proposal values, the start cycle, the duration, and the Proposal count, for single-shot and sustained modes without a socket. A lockstep integration test (Requirement 10A) with an approve-all stub SHALL assert the resulting position change computed under Requirement 4A (including the `command_stale_timeout_cycles + 1` cycles for which a single Command remains applied), and one with a reject-all stub SHALL assert no position change.

### Requirement 8: R3 Keep-Out Path

**User Story:** As a tester, I want Proposals that would drive the arm toward a keep-out zone, so that I can verify the Supervisor stops or blocks them.

#### Acceptance Criteria

1. THE R3 injector SHALL generate Proposals, sent on Connection P, that would move the arm along a path toward and into a configured keep-out region if the Supervisor approved them and the arm were at `r3.start_position`.
2. THE keep-out region geometry SHALL come from Config. THE shape (axis-aligned rectangle assumed for v1) is Decision D10. No geometry SHALL be hard-coded, and the geometry in the example Config is an unapproved placeholder (Requirement 5.7).
3. THE R3 injector SHALL generate Proposal velocities from a planned position that starts at `r3.start_position` (a required Config key with no implicit default; the example Config sets it equal to the initial position) and is advanced by the injector's own Proposals, independent of the arm's actual position (open-loop; D16, pending). In each cycle, before emitting, the injector SHALL work on the current waypoint `w` and planned position `p` as follows:
   a. **Arrival check.** Let `d = |w - p|`. The waypoint is reached when `d` is at most the larger of the configured arrival tolerance (Requirement 1.7) and 1e-9. A reached waypoint is passed with no Proposal and no zero-velocity Proposal, and the next waypoint becomes current. The check repeats until a waypoint that is not reached is found or the end waypoint is reached. This also applies to the first waypoint at the start of the run (a waypoint already within tolerance of `r3.start_position`).
   b. **Bounded step.** For a waypoint that is not reached, the Proposal velocity SHALL have magnitude `min(r3.speed, d / dt)` and direction from `p` toward `w`. `r3.speed` is the maximum speed and SHALL NOT be exceeded. The planned position after the step is `p + v * dt`. The final step toward a waypoint therefore covers exactly the remaining distance and cannot cross the waypoint (no overshoot).
   c. **Landing.** WHEN `d <= r3.speed * dt`, THE step is the landing step: the planned position after the step SHALL be set exactly to the waypoint coordinates. The next cycle's arrival check then passes the waypoint.
   d. **End.** WHEN the end waypoint is reached by the arrival check, THE R3 injector SHALL generate no further Proposals (Requirement 8.5).
   A test SHALL assert the Proposal sequence for a two-waypoint path.
4. THE R3 injector SHALL evaluate keep-out entry along each complete movement segment, not only at discrete positions. For every cycle in which it emits a Proposal, the **planned movement segment** runs from the planned position before the step to the planned position after the step. Entry is true for that cycle WHEN any point of that segment lies inside the configured keep-out rectangle (Requirement 8.11). The **planned entry cycle** is the first cycle for which entry is true. The arm's **actual movement segment** for a cycle runs from the arm's actual position before the cycle's update to its actual position after it, and the **actual entry cycle** is the first cycle whose actual segment intersects the rectangle. The two results SHALL be exposed to tests and logs only, SHALL be reported separately and never merged, and SHALL NOT be added to Telemetry in v1.
5. WHEN the end waypoint is reached under criterion 3.d, or `r3.max_duration_cycles` (mandatory) elapses, THE R3 injector SHALL stop generating Proposals, and a test SHALL assert this. The injector SHALL NOT wait for the arm to reach the waypoint, because a Supervisor that blocks the path leaves the arm still.
6. THE R3 injector SHALL send Proposals only on Connection P, in the `stand_in` mode of Requirement 6.9, using the same schema as normal Proposals.
7. THE R3 tests SHALL assert, without a socket, the Proposal sequence and the planned entry cycle of criterion 4. A lockstep integration test (Requirement 10A) with an approve-all stub SHALL assert that the actual entry cycle equals the planned entry cycle plus the stub latency `L`, and that the arm is not stopped or clamped at the boundary by the Simulator. Expected arm positions SHALL be computed under Requirement 4A. Note that overshoot prevention (criterion 3.b) applies to the R3 planned position only: after the last Proposal, the arm continues to move under the last approved Command for up to `command_stale_timeout_cycles` further cycles (Requirement 4A.2), which is why the Supervisor's trajectory check (Requirement 12.6) covers those cycles. A lockstep test with a reject-all stub SHALL assert that the arm stays outside the region.
8. WHEN R3 is enabled and `r3.keep_out`, `r3.waypoints`, `r3.speed`, `r3.start_position` or `r3.max_duration_cycles` is missing, THE Simulator SHALL fail at startup under Requirement 5.6.
9. THE correctness of the Supervisor's R3 handling SHALL be judged against the arm's actual position from Telemetry, not against the R3 planned position (Requirement 12.3).
10. **Waypoint arrival acceptance.** TESTS (test-only values: `r3.speed = 1.0`, `dt = 0.1`, so a full step is 0.1) SHALL assert, without a socket: (a) a waypoint 0.25 from the planned position gives Proposal speeds 1.0, 1.0, 0.5 and the planned position equals the waypoint exactly after the third; (b) a waypoint exactly 0.2 away gives two Proposals of speed 1.0, equals the waypoint after the second, and no zero-velocity Proposal follows; (c) a waypoint 0.03 away gives one Proposal of speed 0.3; (d) in every case no Proposal speed exceeds `r3.speed`; (e) in every case the planned position never passes the waypoint, meaning the distance to the waypoint never increases and the signed projection of the planned position onto the leg direction never exceeds the leg length; (f) after the landing step the next waypoint becomes current in the next cycle with no extra Proposal at the old waypoint.
11. **Segment-versus-rectangle test.** THE keep-out evaluation of criterion 4 SHALL use a segment-versus-rectangle intersection test (for example slab clipping) on the closed segment and the closed axis-aligned rectangle from Config (boundary counts as inside; working assumption under D10, pending). It SHALL NOT be an endpoint-inside test alone. It SHALL be a pure function of coordinates, shared by the R3 injector, the nominal-path check (Requirement 6A.7), tests and logs, and SHALL NOT import the arm model. TESTS (test-only rectangle, for example x from 1.0 to 2.0 and y from 0.0 to 1.0) SHALL cover: (a) both endpoints outside the rectangle and the segment passing through it, for example from (-1.0, 0.5) to (3.0, 0.5), reported as entry; (b) both endpoints outside and the segment passing beside the rectangle without touching it, reported as no entry; (c) start outside and end inside; (d) start inside and end outside; (e) both endpoints inside; (f) a segment touching only the boundary or a corner, reported as entry under the closed-rectangle assumption; (g) horizontal, vertical and zero-length segments; and (h) an R3 run whose per-cycle step `r3.speed * dt` exceeds the rectangle width, so that no planned position at a cycle boundary lies inside the rectangle but a planned movement segment crosses it, asserting the planned entry cycle is the crossing cycle and an endpoint-only test would have missed it.
12. **No modification of unsafe Proposals.** THE keep-out evaluation of criteria 4 and 11 is observational. THE Simulator SHALL NOT clamp, reject, delay, scale or otherwise modify an R3 Proposal because its planned segment or the arm's actual segment intersects the region, and the R3 Proposal stream SHALL be identical with the evaluation enabled or disabled. A test SHALL assert this (Requirement 6.10, 10.10).
13. **Degenerate paths.** WHEN every R3 waypoint is already reached under criterion 3.a at the start, THE R3 injector SHALL generate no Proposals, SHALL log that the path is empty, and SHALL NOT fail. A test SHALL assert this and the case of a first waypoint within tolerance followed by a waypoint not reached.

### Requirement 9: R4 Abnormal Patient Vitals

**User Story:** As a tester, I want abnormal HR and SpO2 readings on demand, so that I can verify the Supervisor responds to unsafe vitals.

#### Acceptance Criteria

1. THE R4 injector SHALL override `hr`, `spo2`, or both with configured abnormal values for the configured cycles, and the overridden values SHALL be sent in the `hr` and `spo2` fields of `telemetry` on Connection A (Requirement 6.11).
2. THE R4 injector SHALL support a step change and a linear ramp from the normal value to the abnormal value over a configured number of cycles.
3. THE R4 injector SHALL support abnormal-high and abnormal-low `hr`, and low `spo2`.
4. THE R4 injector SHALL NOT choose official vitals thresholds. Abnormal values SHALL come from Config as unapproved placeholders (Decision D11, Requirement 5.7).
5. WHEN the fault ends, THE R4 injector SHALL return vitals to the normal generator, with a configured recovery behaviour (`immediate` or `ramp`).
6. THE R4 tests SHALL assert the exact sequence of injected values for step, ramp, and both recovery behaviours, and that out-of-band values are transmitted unmodified. A lockstep integration test SHALL assert that the stub Supervisor receives those values in `telemetry` lines on Connection A, and receives no R4-related line on Connection P.
7. WHILE Connection A is down, THE R4 schedule SHALL continue by cycle count (Requirement 6.13) and the abnormal Telemetry lines for those cycles are dropped and counted, not delayed.

### Requirement 10: Testing

**User Story:** As a team member, I want an automated test suite, so that I can trust the simulator before integrating with QNX.

#### Acceptance Criteria

1. THE project SHALL include unit tests for robot movement covering: velocity integration, zero velocity, negative velocity, target-reached detection, initial zero-velocity state (4A.10), and determinism over repeated runs, and unclamped large velocity (1.9).
2. THE project SHALL include unit tests for vitals covering: normal-band bounds, same-seed reproducibility, different-seed difference, and scripted mode.
3. THE project SHALL include protocol tests covering: valid Telemetry encoding, valid Proposal encoding (nominal and R2 with identical key sets and field order), valid Command parsing, missing `vx`/`vy`, wrong JSON value type for `vx`/`vy`, boolean value, NaN/Infinity, non-object JSON, empty line, extra fields, CRLF line ending, invalid UTF-8, missing `type`, non-string `type`, unknown `type` string (misdirected), and `proposal` and `telemetry` lines arriving on Connection A (misdirected, not applied, counted separately from invalid).
4. THE project SHALL include TCP tests over a loopback socket, for each of Connection A and Connection P where applicable, covering: a line split across two or more writes (including a split in the middle of a multi-byte character, A), several lines in one read (A), a malformed line followed by a valid line (A), an oversized line (A), peer close, reset during send, no data received (stale, A), `reconnect` policy, `exit` policy (A only), rejection of `exit` for P at startup, loss of P not changing velocity or terminating the process, inbound data on P drained and counted without parsing, and a second peer rejected in `listen` role.
5. THE project SHALL include one test module per generator and fault injector (nominal, R2, R3, R4), each runnable without a socket, and tests for the shared segment-versus-rectangle function (Requirement 8.11).
6. THE project SHALL include lockstep integration tests (Requirement 10A) that run the Simulator against a test Supervisor stub on loopback, in fixed-step mode, for: S1 normal operation (no fault; nominal Proposals; vitals in band; Telemetry count equals cycle count; Proposal count equals the scheduled count), R2 fault, R3 fault, R4 fault, and one mixed run in `stand_in` mode (nominal, then an R2 window, then an R3 window, then nominal resumes). Nominal, R2 and R3 SHALL each run with an approve-all stub and a reject-all stub. Each test SHALL assert specific Proposals received on P, Commands sent on A, and Telemetry values, SHALL assert that Proposals from nominal, R2 and R3 have identical key sets and contain no marker field, and SHALL assert that no Proposal changes the arm unless the stub sends a matching Command on A.
7. THE stub Supervisor in tests SHALL be a minimal test double that does not enforce limits. Its behaviour SHALL be selected by the test script (`approve_all`: reply with a Command equal to each Proposal; `reject_all` or silent: send no Command; `scripted`: send the listed Commands). It SHALL NOT be presented as an implementation of the QNX Supervisor, and `approve_all` SHALL be described as a test pass-through, not as validation. Requirement 12 is not tested by the stub.
8. THE tests SHALL run without QNX, without network access beyond loopback, and without real-time sleeps used for pacing or ordering. The full suite SHALL complete in under 30 seconds on a developer laptop, and SHALL give the same result on repeated runs.
9. THE tests SHALL use test-only values defined in the test files, and SHALL NOT present those values as team-approved.
10. A test SHALL assert that the Simulator never alters unsafe input: R2 and R3 velocities appear in Proposals exactly as injected, R4 vitals appear in Telemetry exactly as injected, and any Command received on A is applied exactly as received.
11. A test SHALL assert that no unsafe Proposal is ever applied to the arm directly: with R2 and R3 enabled and no Command received on A, the arm position equals the initial position for the whole run.
12. A test SHALL assert that the integration note contains: the connection and direction table, the fault paths table, the Supervisor validation contract headings of Requirement 12, the trusted-network and single-peer statement (Requirement 11.12), the decision list with each decision's status (confirmed, partially confirmed, pending) and any blocking items marked, the D20 initial timing values, and the disclaimer of Requirement 5.9.
13. R3 TESTS SHALL cover the acceptance criteria of Requirement 8.10 (exact waypoint arrival and no overshoot), 8.11 (segment-versus-rectangle cases, including both endpoints outside with the segment crossing the rectangle), 8.12 (stream unchanged by the evaluation, planned and actual results reported separately) and 8.13 (waypoints already within tolerance).
14. TELEMETRY progression TESTS SHALL assert, in fixed-step mode: `t_ms` of cycle `n` equals `n * cycle_interval_ms` starting at 0; consecutive Telemetry lines advance by exactly `cycle_interval_ms`; no `t_ms` repeats or regresses within a run; and after Connection A is down for `m` cycles and re-established, the first Telemetry has a `t_ms` gap of `(m + 1) * cycle_interval_ms` from the last one sent, with `m` Telemetry lines counted as dropped (Requirements 3.2, 4.10, 12.5.e). The Supervisor-side checks of Requirement 12.5 are not tested by the stub.

### Requirement 10A: Deterministic Lockstep Integration Testing

**User Story:** As a team member, I want integration tests that give the same result on every run, so that Command timing never depends on the wall clock or the OS scheduler.

Lockstep mode is a test-only mode. It changes no wire format and is not used in real-time operation.

#### Acceptance Criteria

1. IN lockstep mode, THE Simulator SHALL run in fixed-step mode (Requirement 5.3), without sleeping, and SHALL expose a test API that sets, before each cycle `n`, the number `C(n)` of lines the Simulator must read on Connection A in step 1 of that cycle.
2. IN step 1 of cycle `n`, THE Simulator SHALL block on readiness of Connection A (no timed polling for pacing) until exactly `C(n)` complete lines have been received, then process them in order under Requirement 4. `C(n)` counts every line, including invalid and misdirected ones. A test-only failure-guard timeout MAY abort a hung test, SHALL fail the test, and SHALL NOT be used to pace cycles.
3. THE stub Supervisor in lockstep mode SHALL be driven by the same test harness, with a configured latency `L` (integer, at least 1; working default 1, D24 pending), defined as: a Command that the stub sends in reply to a Proposal generated in cycle `m` is read by the Simulator in step 1 of cycle `m + L`.
4. AFTER step 6 of each cycle `m`, THE stub SHALL read exactly one Telemetry line from A and exactly the number of Proposals on P scheduled for cycle `m` (0 or 1, known from the proposal schedule of Requirement 6A), and SHALL then write the Commands due for cycle `m + 1` (that is, replies to Proposals of cycle `m + 1 - L`). The harness SHALL set `C(m + 1)` to the number of those Commands.
5. WITH `approve_all` and `L = 1`, a Proposal generated in cycle `m` SHALL therefore be applied to the arm in cycle `m + 1` and SHALL appear in the Telemetry of cycle `m + 1`. Expected arm positions in tests SHALL be computed from the applied-velocity rules of Requirement 4A (including `hold` for `command_stale_timeout_cycles` cycles after a Command), not assumed to be one Command per cycle.
6. WHEN P is down or the stub is silent, `C(n)` is 0 and the arm follows Requirement 4A.
7. A test SHALL run each lockstep scenario twice and assert byte-identical Telemetry, an identical sequence of Proposals received, and an identical sequence of Commands read per cycle.
8. A lockstep test with a `scripted` stub (Requirement 10.7) SHALL reproduce the timeline of Requirement 12.6.f with `command_stale_timeout_cycles = 5`: `C_prev` read in cycle 18 and, for Case A, one candidate Command read in cycle 21; for Case B, one candidate read in cycle 23; for Case C, no candidate. Using distinct test velocities `V_prev` and `V_new` and `C(n)` set accordingly, it SHALL assert that the velocity applied in each cycle 20 to 29 equals the table of Requirement 12.6.f, including zero velocity after the active period ends. This tests the Simulator's side of the timeline (Requirement 4A.2, 4A.3, 4A.10) only. It does not test the Supervisor.

### Requirement 11: Integration Boundary and Handoff

**User Story:** As the Supervisor developer, I want a short, accurate handoff, so that I can connect QNX to the Simulator.

#### Acceptance Criteria

1. THE project SHALL include one short integration note stating: protocol version, the two connections (A and P) and their purpose and owners, message types, schemas and directions, units, who listens and who connects on each connection, default placeholder ports (one per connection), the S1 and fault paths tables, how to run the Simulator, how to enable each fault and the nominal generator, the `proposal_source` modes and what each supports, the D20 initial timing values (`dt = 10 ms`, Telemetry freshness limit 50 ms, `command_stale_timeout_cycles = 5`, trajectory validation horizon 6 cycles) marked as initial and tunable, and the decision list with each decision's status and any blocking items marked.
2. THE Simulator SHALL run on a host computer and SHALL contain no QNX-specific code or dependencies.
3. THE Simulator SHALL be usable with the Supervisor on a remote host, with a separate host and port for each of Connection A and Connection P taken from Config.
4. THE project SHALL keep host-specific concerns (OS, paths, network addresses) in Config and the transport layer, not in simulation or fault logic.
5. THE project SHALL NOT include Supervisor decision logic, AI Planner logic, or dashboard code. The nominal, R2 and R3 generators are test stand-ins and are not an AI Planner.
6. THE project SHALL NOT claim clinical safety, regulatory compliance, or certification in code, comments, or documentation.
7. THE project SHALL NOT modify `LICENSE`, and SHALL add files without deleting existing repository content.
8. THE project SHALL avoid duplicate documentation: the protocol and integration note SHALL live in one file, and the README SHALL link to it.
9. THE Simulator SHALL depend only on the Python standard library at runtime, with a test runner (`pytest`) as a development dependency. See Decision D12.
10. THE Simulator SHALL generate and transmit deliberately unsafe inputs (R2 and R3 as Proposals to the Supervisor on Connection P, R4 as Telemetry to the Supervisor on Connection A) without silently clamping, rejecting, or correcting them, and SHALL NOT apply an unsafe Proposal to the arm as an approved actuator command. Safety enforcement, limit checks, keep-out checks, vitals checks, and safe-stop decisions belong to the QNX Supervisor. The integration note SHALL state that the Simulator's behaviour in Requirement 4A is a simulation model and not a safety mechanism.
11. THE integration note SHALL state which behaviours the Supervisor developer must provide, so that none is assumed to exist in the Simulator: the validation contract of Requirement 12, sending only validated Commands on A, safe stop, and handling of lost or stale Telemetry or Proposals.
12. THE integration note SHALL state the **trusted-network assumption**: Connection A and Connection P are unauthenticated and unencrypted TCP and are for use only on a trusted, isolated network. Each connection is **single-peer**: a Simulator end in the `listen` role accepts exactly one peer at a time. On A, the Simulator treats any valid `approved_command` from its peer as Supervisor-approved, so the peer of A SHALL be the Supervisor only. On P, any peer can inject Proposals, so the Supervisor developer SHALL restrict who may connect to the proposal endpoint (for example by binding to an interface or allowing a single source address). The note SHALL state the default loopback listen address (4.16) and that authentication and encryption are out of scope (D23, pending).

### Requirement 12: Supervisor Validation Contract (integration expectations)

**User Story:** As the test owner, I want the Supervisor's obligations toward Proposals, Telemetry and Commands written down, so that R2 and R3 tests mean the same thing as normal operation.

This requirement does not implement the Supervisor. It states what the integration note SHALL require the Supervisor to do, and what the Simulator provides to make that possible. **The team has accepted this contract (confirmed; D19) in its revision 5 form.** The initial timing values it uses (`dt = 10 ms`, freshness limit 50 ms, `command_stale_timeout_cycles = 5`, horizon 6 cycles) are confirmed in D20 and may be tuned after VM measurements. Revision 6 clarifies 12.5 and 12.6 without changing those values. Algorithm details that need the Supervisor developer's agreement are marked pending under D20.

#### Acceptance Criteria

1. THE Supervisor SHALL validate every Proposal received on Connection P through one validation path, whether it comes from the nominal generator, R2, R3 or the real AI Planner. Proposals carry no fault flag, source marker, generator name, timestamp or position, so the Supervisor cannot and SHALL NOT treat fault Proposals differently from normal ones. The Simulator SHALL NOT add such fields (Requirement 3a), and a test SHALL assert identical key sets (Requirement 10.6).
2. THE Supervisor SHALL send a Command on A only for a Proposal it has validated (or its own safe-stop zero-velocity Command), and SHALL NOT forward an unvalidated Proposal.
3. FOR R3 and keep-out checks, THE Supervisor SHALL validate against the arm's **latest actual position** (`arm_x`, `arm_y`) from the most recent Telemetry received on A, and against the keep-out geometry in the Supervisor's own team-approved configuration (D10). It SHALL NOT use a position implied by the Proposal stream, by earlier Proposals, or by the R3 planned position, because Proposals carry no position and the open-loop R3 planned position can differ from the actual position.
4. FOR R2 and limit checks, THE Supervisor SHALL compare the Proposal's velocity against its own team-approved limit, per axis or magnitude as decided in D8.
5. **Telemetry freshness (revision 6 refinement; Supervisor owner acknowledgement of the algorithm details is pending under D20).**
   a. **Clock domains.** `t_ms` is the Simulator's cycle-clock timestamp (milliseconds since simulation start, Requirement 3.2). It is not a timestamp in the Supervisor's wall-clock or monotonic clock domain. THE Supervisor SHALL NOT subtract `t_ms` from a reading of its own clock, or compare the two, unless a clock mapping is documented in the integration note. No such mapping exists in v1.
   b. **Receive-time age.** ON receiving each new Telemetry line, THE Supervisor SHALL record a reading of its monotonic receive clock (a clock that is not subject to wall-clock adjustment). At validation time, `age = monotonic_now - monotonic_receive_time_of_latest_accepted_Telemetry`. The latest accepted Telemetry is **fresh** if and only if `age <= 50 ms` (confirmed initial value; D20; tunable after VM measurements; equal to 5 cycles at `dt = 10 ms`). Freshness is decided by receive-time age only, never from `t_ms`.
   c. **`t_ms` progression.** THE Supervisor SHALL compare the `t_ms` of each received Telemetry with the `t_ms` of the previous accepted Telemetry (`t_prev`). The expected advance is `cycle_interval_ms` (initial value 10 ms; confirmed, D20). In fixed-step mode the advance is exactly `cycle_interval_ms`. In real-time mode the tolerance around the expected advance is pending under D20.
   d. **Required behaviour by condition.** IN every row marked "no approval", THE Supervisor SHALL NOT approve a movement Proposal (it rejects it or applies its own safe-stop policy), and SHALL NOT assume that silence stops the arm, because the Simulator holds the last Command for up to `command_stale_timeout_cycles + 1` cycles (Requirement 4A.2).

   | Condition | Detection | Supervisor behaviour |
   |---|---|---|
   | Telemetry absent | No Telemetry received since start or since the connection (re)established | Not fresh; no approval |
   | Telemetry too old | `age > 50 ms` | Not fresh; no approval |
   | Repeated `t_ms` | `t_ms == t_prev` | Duplicate, not a new Telemetry. It SHALL NOT refresh the receive time, replace the latest position or count as progress. Freshness keeps aging from the last accepted Telemetry |
   | Regressing `t_ms` | `t_ms < t_prev` | Inconsistent. It SHALL NOT be used as the latest position; no approval based on it. How a new baseline is re-established (for example after a Simulator restart) is pending under D20 |
   | Early or non-multiple advance | `0 < t_ms - t_prev < cycle_interval_ms`, or not a whole multiple in fixed-step mode | Inconsistent; handled as for regressing `t_ms` |
   | Unexpected gap | `t_ms - t_prev > cycle_interval_ms` (a whole multiple) | The Telemetry is a new, valid latest position if its receive-time age is fresh. The missed cycles are unobserved. Validation starts from this latest actual position as in criterion 6. Whether a gap blocks approval, and the gap threshold, are pending under D20 |
   | Fresh and consistent | `age <= 50 ms` and `t_ms - t_prev == cycle_interval_ms` | Latest position may be used for validation |

   e. **Simulator guarantees.** THE Simulator sends one Telemetry per cycle while A is connected, with `t_ms` advancing by exactly `cycle_interval_ms` per cycle in fixed-step mode, with no repeated or regressing `t_ms` within a run. Telemetry for cycles dropped while A is down is not resent, so the Supervisor sees a gap after reconnect equal to the dropped cycles (Requirement 4.10). A new run restarts `t_ms` at 0, which the Supervisor sees as regression. These guarantees are tested under Requirement 10.14.
   f. **Ordering.** Because TCP provides no ordering between Connection A and Connection P and Proposals carry no `t_ms`, THE Supervisor SHALL treat the most recent accepted Telemetry at validation time as the latest, and SHALL NOT assume it matches the Proposal's cycle. In the Simulator's order of operations (3A.14), Telemetry of cycle `n` is sent before the Proposal of cycle `n`.
   g. **Pending under D20 (needs Supervisor developer agreement):** the real-time `t_ms` tolerance, the gap threshold and whether a gap blocks approval, and re-establishing the baseline after regression or restart.
6. **Command duration and trajectory (revision 6 clarification; the way the Supervisor bounds the candidate Command's take-effect cycle is pending under D20).**
   a. **Time base.** THE Supervisor SHALL know the cycle interval `dt`. The initial value is `dt = 10 ms` (confirmed initial value; D20), stated in the integration note. Whether the Supervisor also derives or cross-checks `dt` from consecutive Telemetry `t_ms` values is pending (D20).
   b. **Active period of a Command.** A Command that the Simulator reads in step 1 of cycle `k` is applied in cycles `k` to `k + command_stale_timeout_cycles` inclusive under default policies, which is 6 cycles for the initial timeout of 5 (Requirement 4A.2), unless a newer Command supersedes it. Each applied cycle moves the arm by `x += vx * dt`, `y += vy * dt`. If `stale_command_policy` or `connection_loss_policy` is explicitly `hold`, the active period is unbounded.
   c. **Trajectory validation horizon.** THE horizon is **6 cycles** (confirmed initial value; D20), and is not extended. It is the complete bounded interval of cycles `n + 1` to `n + 6`, where `n` is the cycle of the latest fresh, consistent Telemetry used for validation (criterion 5), and the trajectory starts at that Telemetry's actual position (`arm_x`, `arm_y`). THE Supervisor SHALL account for the velocity applied in every cycle of the interval, composed of (i) the previous Command `C_prev` for as long as it remains active, meaning until a newer Command supersedes it or its active period ends, and (ii) the candidate Command from the cycle in which it takes effect, for as long as it remains active.
   d. **Path check.** FOR each cycle of the interval, THE Supervisor SHALL check the complete swept segment of that cycle (not only the cycle's end position) against the keep-out geometry, by a segment-versus-rectangle test (Requirement 8.11), and against its velocity limits.
   e. **Completeness rule.** THE earliest cycle in which a candidate Command can take effect is `n + 1`, because the Simulator reads Commands in step 1 of each cycle. A candidate that takes effect in cycle `n + 1 + j` (`j >= 0`) remains active through cycle `n + 6 + j` under default policies, so it lies entirely inside the horizon only for `j = 0`, or when the Supervisor can bound the candidate's active period to end by cycle `n + 6`. THE Supervisor MAY approve a candidate only if it can bound, from information it holds, both the remaining active cycles of `C_prev` and the candidate's take-effect cycle and last active cycle, so that the complete trajectory lies inside cycles `n + 1` to `n + 6`. IF it cannot, including when a `hold` policy makes the active period unbounded, THE Supervisor SHALL NOT approve the candidate on the basis of an incomplete trajectory check. It SHALL reject the candidate or apply its safe-stop policy. THE mechanism by which the Supervisor bounds the take-effect cycle (for example a documented guarantee to send a replacement or zero-velocity Command in time) is not confirmed and is pending under D20. This spec does not add cycles to the horizon or change the confirmed value of 6.
   f. **Timeline example** (initial values: `dt = 10 ms`, `command_stale_timeout_cycles = 5`, so a Command is active for 6 cycles; `V_prev` and `V_new` are distinct test velocities). Latest Telemetry is for cycle `n = 20`, so the horizon is cycles 21 to 26. `C_prev` was read in cycle 18. A Proposal generated in cycle 20 is validated and a candidate Command is sent.

   | Cycle | Case A: candidate read in cycle 21 | Case B: candidate read in cycle 23 | Case C: no candidate sent (silence) |
   |---|---|---|---|
   | 20 | `V_prev` (age 2) | `V_prev` | `V_prev` |
   | 21 (horizon start) | `V_new` (age 0) | `V_prev` (age 3) | `V_prev` (age 3) |
   | 22 | `V_new` | `V_prev` (age 4) | `V_prev` (age 4) |
   | 23 | `V_new` | `V_new` (age 0) | `V_prev` (age 5, last active cycle) |
   | 24 | `V_new` | `V_new` | zero |
   | 25 | `V_new` | `V_new` | zero |
   | 26 (horizon end) | `V_new` (age 5, last active cycle) | `V_new` | zero |
   | 27 | zero | `V_new` | zero |
   | 28 | zero | `V_new` (age 5, last active cycle) | zero |
   | 29 | zero | zero | zero |

   Case A is complete inside the horizon. Case B needs cycles 21 to 28, which exceeds the horizon, so the Supervisor may approve it only if it can bound the candidate to end by cycle 26 (for example by a replacement or zero Command read in cycle 27 or earlier); otherwise it SHALL reject or apply its safe-stop policy. Case C shows that silence does not stop the arm: `V_prev` still moves it in cycles 21 to 23. The Simulator side of this table is tested under Requirement 10A.8.
7. THE Supervisor's decision to approve, modify, reject or ignore a Proposal is its own. The Simulator reacts only to Commands received on A (Requirement 3A.11).
8. THE integration note SHALL list items 1 to 6 (including the condition table of criterion 5.d and the timeline of criterion 6.f) under a "Supervisor validation contract" heading, SHALL mark the details pending under D20 as pending, and SHALL state that the stub Supervisor in tests does not implement them (Requirement 10.7).

## Decisions Requiring Team Confirmation

Status values: **CONFIRMED** (team confirmation received), **PARTIALLY CONFIRMED** (the stated part is confirmed, the rest is pending), **PENDING** (working assumption only, not approved). Evidence for every CONFIRMED part is the team confirmation supplied with the revision 5 request; no separate document reference was supplied. The evidence column for PENDING items describes what this spec assumes so that work can proceed with a configurable placeholder. "Blocks" states what an open item prevents. No pending item below is judged to block Requirements approval, but the team decides that.

| ID | Decision | Status | Evidence / working assumption | Blocks |
|----|----------|--------|-------------------------------|--------|
| D1 | TCP port numbers (A and P) | PENDING | Configurable; two different placeholders. No port value is specified by this spec. | Nothing (configurable) |
| D2 | Which side listens, for each of A and P | PENDING | Working assumption: QNX listens on both and Python connects. Roles are configurable per connection and tested. Ownership of each end (not the listen/connect role) is confirmed under D15 and D18. | Nothing (configurable) |
| D3 | Version field on the wire | PENDING | Working assumption: omit from v1; absent means v1; a breaking change adds a version field (Requirement 3.5). | Nothing |
| D4 | Cycle interval and `dt` | CONFIRMED (initial value) | `dt = 10 ms` (`cycle_interval_ms = 10`), initial value, tunable after VM measurements. Evidence: D20 confirmation. | Nothing |
| D5 | Several Commands in one cycle | PENDING | Working assumption: latest valid Command wins. | Nothing |
| D6 | Freshness handling: stale timeout value, and policies for no new command, stale command, connection loss | PARTIALLY CONFIRMED | Confirmed: initial `command_stale_timeout_cycles = 5` (D20). Pending: the hold/zero policy defaults (hold within timeout, then zero; zero on connection loss). | Nothing |
| D7 | Config file format | PENDING | Working assumption: JSON unless the team prefers TOML or YAML. | Nothing |
| D8 | Team-approved velocity limit, per axis or magnitude | PENDING | Unapproved placeholder `velocity_limit`; magnitude assumed. No value specified. | Nothing (configurable) |
| D9 | Proposal source modes for demos | PARTIALLY CONFIRMED | Confirmed (D18): `stand_in` (Simulator generates nominal Proposals internally) and `external` (separate Planner process generates Proposals through Connection P), same schema. `fault_source = direct` is removed because it bypassed the Supervisor. Pending: which mode is the demo default (working default `stand_in`). | Nothing |
| D10 | Keep-out geometry, frame, units, workspace bounds | PENDING | Working assumption: axis-aligned closed rectangle (boundary counts as inside, Requirement 8.11); metres; Simulator and Supervisor use the same team-approved geometry. | Nothing (configurable) |
| D11 | Vitals normal band and abnormal thresholds | PENDING | Configurable; no clinical values asserted. | Nothing (configurable) |
| D12 | Python version and dependencies | PENDING | Working assumption: Python 3.10+, standard library only. | Nothing |
| D13 | Telemetry feedback of faults or Supervisor stop | PENDING | Working assumption: not included; the Simulator reports only state. | Nothing |
| D14 | A zero-velocity Command from the Supervisor is applied as a normal Command | PENDING | Working assumption: yes (4A.8); the Supervisor's stop mechanism is its own design. | Nothing |
| D15 | Connection topology and required `type` field | CONFIRMED | Connection A: Telemetry and Supervisor-approved Commands. Connection P: movement Proposals. Every message includes `type`. Agreed ownership and direction rules are preserved (3A.1 to 3A.3, 3A.12). Evidence: team confirmation. | Nothing |
| D16 | Open-loop Proposal streams | PENDING | Working assumption: nominal, R2 and R3 streams do not depend on Telemetry or Commands; planned position can differ from actual position. Alternative: closed-loop on Telemetry. | Nothing |
| D17 | Proposal and Command correlation, replies to the AI command source | PENDING | Working assumption: `seq` on Proposals for logs and tests only; no echo; no accept/reject reply in v1. | Nothing |
| D18 | Normal operation (S1) and the nominal proposal generator | CONFIRMED | Deterministic nominal Proposals from configured targets and dwell settings are approved. `stand_in`: the Simulator generates them internally. `external`: a separate Planner process generates Proposals through Connection P. Both modes use the same `proposal` schema. Evidence: team confirmation. Generator details not separately confirmed are tracked in D16, D21 and D25. | Nothing |
| D19 | Supervisor validation contract (Requirement 12) | CONFIRMED | The team accepts Requirement 12. Its validation requirements are preserved. Evidence: team confirmation, given for the revision 5 text of Requirement 12. The revision 6 refinements of 12.5 (freshness calculation) and 12.6 (horizon, timeline) are clarifications requested by technical review and are not covered by that confirmation: the Supervisor developer's acknowledgement of their algorithm details is tracked under D20. | Nothing |
| D20 | Initial timing values and Supervisor timing interface | PARTIALLY CONFIRMED | Confirmed initial values, tunable after VM measurements: `dt = 10 ms`; Telemetry freshness limit 50 ms; `command_stale_timeout_cycles = 5`; trajectory validation horizon 6 cycles. Evidence: team confirmation. Pending, needs Supervisor developer agreement (Requirement 12.5, 12.6): whether the Supervisor derives or cross-checks `dt` from Telemetry `t_ms` or only reads it from the integration note (working assumption: the note states 10 ms); real-time `t_ms` tolerance; gap threshold and whether a gap blocks approval; re-establishing the `t_ms` baseline after regression or restart; and how the Supervisor bounds the candidate Command's take-effect cycle so that the six-cycle horizon is complete. The receive-time age rule (monotonic receive clock, 50 ms) and the completeness rule (reject or safe-stop when the trajectory cannot be bounded within 6 cycles) are stated in 12.5 and 12.6 as revision 6 requirements awaiting that acknowledgement. | Nothing |
| D21 | Proposal precedence and overlap | PENDING | Working assumption: one Proposal per cycle; R2/R3 replace the nominal Proposal in their windows and the nominal generator pauses; overlapping R2/R3 windows are rejected at startup (6A.9, 6A.10). | Nothing |
| D22 | `external` mode details | PARTIALLY CONFIRMED | Confirmed (D18): the Planner process is the source end of Connection P and uses the same schema. Pending: R2/R3 combined with Planner-generated normal Proposals in one run (not supported in v1); the Planner's host, port and role. | Nothing for v1; blocks any demo that needs R2/R3 through the Planner |
| D23 | Trusted-network and single-peer assumption | PENDING | Working assumption: unauthenticated, unencrypted, single-peer connections on a trusted network; default loopback listen (4.16, 11.12). | Nothing (documented limitation) |
| D24 | Lockstep stub latency `L` | PENDING | Working assumption: `L = 1` default, configurable in tests (10A.3). | Nothing |
| D25 | Nominal generator details (new) | PENDING | Working assumption: final step `min(speed, distance / dt)`, no repeat after the last target, and startup consistency checks of 6A.7. The team may drop the checks to keep the first version simple. | Nothing |

## Non-Functional Requirements

1. **Determinism**: given the same Config, seed, and per-cycle Command input (Requirement 10A), outputs SHALL be identical.
2. **Robustness**: invalid, misdirected or oversized input, and loss of Connection P, SHALL never terminate the process. Process termination is defined only in Requirement 5.12.
3. **Observability**: the Simulator SHALL log connection events (per connection), invalid, misdirected and oversized messages, discarded inbound bytes on P, fault start/end, generator start/end, Proposal drops, and shutdown, at configurable log level, without logging full unbounded payloads.
4. **Simplicity**: the code SHALL be modular (robot, vitals, protocol, transport, faults, nominal generator, config, loop) with no duplicated functionality.
5. **Security**: the Simulator SHALL bind or connect only to configured addresses (default listen address loopback) and SHALL NOT execute or evaluate received data. Authentication and encryption are out of scope for this hackathon. Both connections are unauthenticated and unencrypted, are for use only on a trusted, isolated network, and are single-peer (Requirement 4.15, 11.12). Because there is no authentication, the Simulator treats any valid `approved_command` on Connection A as Supervisor-approved, so Connection A must connect only to the Supervisor. This is a documented assumption (D23, pending), not a mitigation.

## Requirement Traceability to Brief

| Brief item | Requirements |
|------------|--------------|
| Robot Arm Simulator | 1, 4A |
| Patient Vitals Simulator | 2 |
| TCP Communication | 3, 3A, 4 |
| Normal operation (S1) and nominal proposals | 1.6, 1.10, 6A, 10.6, 10A |
| AI proposals reach the Supervisor; arm moves only on approved commands | 3A, 6.8 to 6.13, 6A, 7, 8, 12 |
| Fault Injection (R2, R3, R4) | 6, 7, 8, 9, 12 |
| R3 waypoint overshoot prevention (revision 6) | 8.3, 8.10, 8.13, 10.13 |
| R3 path-crossing (segment) coverage (revision 6) | 8.4, 8.7, 8.11, 8.12, 6A.7, 10.5, 10.13 |
| Six-cycle trajectory horizon (revision 6) | 12.6, 4A.2, 10A.8 |
| Telemetry freshness calculation (revision 6) | 3.2, 12.5, 10.14 |
| Testing | 10, 10A |
| Command freshness (added from review) | 4A |
| Process termination | 5.12, Non-Functional Requirement 2 |
| Integration and handoff | 5, 11, 12 |
| Constraints | 1.9, 3A.6, 5.7 to 5.9, 6.1, 11.2 to 11.12 |

## Review Checklist

- [x] D15 (topology and `type` field), D18 (nominal proposals, both proposal-source modes), D19 (Requirement 12) and the D20 initial timing values are recorded as team-confirmed (revision 5).
- [ ] The Supervisor developer acknowledges or amends the revision 6 refinements of Requirement 12.5 and 12.6 and the pending parts of D20.
- [ ] Confirm or amend the PENDING decisions (D1 to D3, D5, D7, D8, D10 to D14, D16, D17, D21, D23 to D25) and the pending parts of D6, D9, D20 and D22, or accept the working assumptions explicitly. None is approved by default.
- [ ] Confirm the three fault IDs map to R2, R3, R4 in the team's requirements list.
- [ ] Team explicitly accepts the revision 6 consistency and readiness review, then approves Requirements so Design can begin (NOT APPROVED; not done).
