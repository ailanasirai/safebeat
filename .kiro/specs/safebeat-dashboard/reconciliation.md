# P00 Reconciliation Record

Source: the team's project documentation v1.0 (internal, not published) plus the P00 review.

| # | Change | Reason |
|---|---|---|
| 1 | Requirement IDs renamed R* to DR* | Project documentation uses R1 to R5 for safety-contract rules |
| 2 | Supervisor state model aligned to documentation figure 2 | R1 late command gives DEGRADED, R5 AI lost gives SAFE STOP, RECOVER restarts and re-validates |
| 3 | CPU overload does not reach SAFE STOP in the mock | Review decision. Shows the supervisor stays alive under AI overload |
| 4 | Single "latency" replaced by distinct metrics | Review decision. Loop period, execution duration, AI response latency, jitter, deadline misses |
| 5 | Two graphs: loop period (10 ms ref) and AI response latency (50 ms ref) | Different metrics need different references |
| 6 | Naive killed AI also stops the naive control loop | Design A is one process |
| 7 | Telemetry geometry changed to 2D `arm_x`, `arm_y` | Matches the team simulator's sensor frame. Elbow is cosmetic |
| 8 | Timing targets (10, 50, 100 ms) carried in each frame | Initial targets, tunable, never guarantees |
| 9 | Comparison panel moved ahead of robot view | First four priorities are mandatory |
| 10 | Recover enabled only in SAFE STOP | DEGRADED returns to NORMAL when AI validated again |
| 11 | Reset confirmation is inline, not `<dialog>` | Testable, simpler |
| 12 | Injected clock replaced by Vitest fake timers; ring buffer by pure `appendBounded` | Less code, same determinism and bounds |
| 13 | Added DR12.7: no raw TCP in browser, bridge required | Review decision |
| 14 | Footer carries limitations from documentation section 10 | Responsible claims |
| 15 | S5 and S6 (unsafe command, vitals anomaly) excluded from first version | "Should have" in documentation |

Unchanged and approved: self-contained `dashboard/`, React plus Vite plus TypeScript, scripted deterministic mock, `TelemetryAdapter`, runtime validation, reducer state, bounded buffers, 20 Hz UI cap, persistent MOCK banner, no unnecessary dependencies, no supervisor implementation.

## Shared repository integration

| Change | Reason |
|---|---|
| Steering renamed to `dashboard-*.md`, scoped with `inclusion: fileMatch` on `dashboard/**` | The guidance must not apply to teammates' parts of the repository |
| Ignore rules moved from the root into `dashboard/.gitignore` | Keeps the module self-contained and avoids root-level conflicts |
| Private planning document, internal schedule and teammate names removed from published files | The repository is public |
