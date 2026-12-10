---
inclusion: fileMatch
fileMatchPattern: "dashboard/**"
---

# SafeBeat Dashboard: Structure Steering

The dashboard is a self-contained module in `dashboard/` of the shared repository. It has its own package.json, configs, ignore rules and tests. Teammates own the repository root and the other folders, so do not change them.

```
safebeat/                      (shared repository; root owned by the team)
├─ README.md  LICENSE          (team files, do not edit from dashboard work)
├─ .kiro/
│  ├─ steering/dashboard-{product,tech,structure}.md   (scoped to dashboard/**)
│  └─ specs/safebeat-dashboard/{requirements,design,tasks,reconciliation}.md
└─ dashboard/
   ├─ package.json  package-lock.json  .npmrc  .gitignore  .env.example
   ├─ tsconfig*.json  vite.config.ts  tailwind.config.ts  postcss.config.js
   ├─ eslint.config.js  index.html  README.md
   ├─ docs/        acceptance-checklist.md, screenshots/ (later: integration-contract.md)
   ├─ scripts/     browser-acceptance.mjs (dev-only, headless Chrome)
   ├─ src/
   │  ├─ main.tsx  App.tsx  index.css
   │  ├─ domain/       telemetry, guards, constants, geometry, metrics, vitals, format
   │  ├─ simulation/   prng, scenarioPlayer (scripted S1 to S4), armPath
   │  ├─ transport/    TelemetryAdapter, AdapterBase, Mock and Qnx (stub) adapters, config
   │  ├─ state/        appendBounded, dashboardReducer, TelemetryProvider, hooks
   │  └─ ui/           Dashboard, layout/, panels/, primitives/, theme
   └─ tests/
      ├─ unit/         mirrors src/
      ├─ component/    panel tests
      ├─ scenarios/    end-to-end tests with the mock adapter and fake timers
      └─ architecture/ layer-boundary checks
```

## Rules
- File names: components use `PascalCase.tsx`; everything else uses `camelCase.ts`.
- Imports follow the layering in `dashboard-tech.md`. ESLint (`no-restricted-imports`) and `tests/architecture` enforce it.
- Use the path alias `@/` for `src/`.
- Tests live under `dashboard/tests/` and are named `<subject>.test.ts(x)`.
- Dashboard docs go in `dashboard/docs/`. Specs and steering stay in `.kiro/` with the `dashboard`/`safebeat-dashboard` prefix.
- Never publish private team planning material.
- Do not create files outside `dashboard/` and the prefixed `.kiro/` files without approval.
