# CodeGuardian AI — Binary Bandits

Autonomous overnight repository maintenance · Night Shift Hackathon · Monish Gupta Vurimi

## Local use

Use Node 24. Start the reporting server separately on loopback port 3001, then from the repository root:

```powershell
cd frontend
npm.cmd ci
npm.cmd run dev
```

Open `http://localhost:5173` (the contract's allowed browser origin). Use `npm` instead of `npm.cmd` outside Windows. The default base is `http://localhost:3001/api`. To use another agreed loopback port, set `VITE_API_BASE_URL` in `frontend/.env.local` or in the shell before starting Vite or building. A loopback origin with or without `/api` is accepted. Restart after changes. Only the validated public base is defined for the browser. Never add secrets, SMTP settings, user info, or query strings to this value.

`http://localhost:5173/?demo=1` explicitly selects synthetic data in development. A persistent banner identifies the preview. Exit demo returns to the API. API runs marked `offline` also have a demonstration label; `live` denotes the workflow's input mode, not a heartbeat. Production builds exclude preview imports. Backend failure never selects fixtures.

## Read-only integration

`src/api/model.ts` validates the [reporting contract](../docs/api-contract.md). `src/api/client.ts` uses credential-free GETs, without redirects. No browser operation starts, resumes or modifies a run, triggers a repair or sends email.

- `/api/runs/latest` resolves the initial logical ID once. Navigation carries it as `?run=…`. The Latest run option explicitly resolves again. `/api/runs` provides historical selections, and `/api/health` checks process liveness only.
- `/api/runs/:runId` supplies the header. `/report`, `/agents`, `/tasks`, `/events`, `/recovery` and `/email-status` are child resources. The literal run ID `latest` uses `~latest` in paths. History and events follow cursors, reconcile by ID and restart once on a stale cursor.
- Refresh reads fresh evidence. Unfinished runs (`endedAt: null`) poll every 10 seconds while visible. Run changes cancel obsolete requests. A failed resource is marked unavailable, not filled with cached values. No runs and report not ready are separate states.
- Findings details and severity cover task-linked issues only. Full counts come from report totals. Proposals count current successful repair results. Verified work requires report evidence joined by task ID and retry index. Applied, committed and merged changes are not reported. Agent bars compare event counts, not durations.
- Recovery distinguishes host resume entries, waiting-to-running steps and verified retries. The API provides a current checkpoint, not a full checkpoint history or crash diagnosis. The workflow email receipt and SMTP acceptance record are independent. Neither proves inbox delivery.

## Verification

Run `npm.cmd run typecheck`, `npm.cmd run lint`, `npm.cmd test`, `npm.cmd run build` and `npm.cmd run test:e2e`. Playwright uses installed Chrome on Windows and Playwright Chromium elsewhere. Tests use synthetic fixtures, including intercepted GET responses, not real accounts or messages.

Live verification remains pending when the server is unavailable: check origin policy and health, latest and historical paging with real runs, active-to-final polling and report publication, and matching tasks, events, recovery and digest records for the same logical ID. No email submission is needed for these checks.
