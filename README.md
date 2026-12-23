# Mirro

A realtime collaborative whiteboard with an AI facilitator. Many people edit one infinite canvas at once, edits made offline merge when you reconnect, and an AI worker clusters notes, draws diagrams, summarises the board and critiques designs. Everything the AI does lands as a normal edit that anyone can undo.

- **Live:** https://mirro-dusky.vercel.app (runs on Vercel with Neon Postgres)
- **How it works and why:** [ARCHITECTURE.md](ARCHITECTURE.md)

## Test logins

Created by `npm run seed`. Password for all four: `mirro-demo-2026`

| Email | Role |
|---|---|
| owner@demo.mirro.app | owner |
| editor@demo.mirro.app | editor |
| commenter@demo.mirro.app | commenter |
| viewer@demo.mirro.app | viewer |

To open a board as someone from `POST /api/eval/session`, go to `/board/{board_id}?token={their token}`. The token signs in that tab only, so several people can be open side by side.

## Run it

You need Node 24 or later. Nothing else: development starts its own Postgres.

```bash
npm install
npm run dev        # http://localhost:5173, with hot reload
BASE_URL=http://127.0.0.1:8080 npm run seed   # in a second terminal: demo accounts and a board
```

For the real AI, put `ANTHROPIC_API_KEY=...` in `.env`. Without it the facilitator uses basic rules (shared words, a generic diagram) and labels its results that way.

### Production

With Docker, each service in its own container, plus Postgres and Redis:

```bash
cp .env.example .env     # then edit it, see below
docker compose up -d --build
DOMAIN=board.example.com docker compose --profile tls up -d   # adds HTTPS
```

In `.env`, set `JWT_SECRET`, `INTERNAL_SECRET` and `ANTHROPIC_API_KEY`, and `POSTGRES_PASSWORD`. Compose sets `DATABASE_URL` and `REDIS_URL` itself.

### Vercel

`npm run build:vercel` packs all services into one function and the web app into static files; `vercel.json` points to it.

```bash
npx vercel link
npx vercel integration add neon -e production --meta region=sin1     # Postgres; sets DATABASE_URL
npx vercel env add JWT_SECRET production        # also INTERNAL_SECRET, EVAL_HOOKS=1, ANTHROPIC_API_KEY
npx vercel --prod
```

Migrations run during the build. [ARCHITECTURE.md](ARCHITECTURE.md#on-vercel) explains what is different there.

### One container

On a host that runs a single container, use the same image as is: its default command starts every service as separate processes. Set the variables in [.env.example](.env.example).

## Test it

```bash
npm test                  # unit, plus the whole system: api, 2 sync instances, worker, Postgres
npm run build && npm run test:e2e    # real browsers, including six editing at once
npm run test:vercel                  # the system tests on two copies of the Vercel bundle
npm run ai:check                     # asks the real model for all four AI results; needs ANTHROPIC_API_KEY
npm run load -- https://your-deployment 20   # 20 live editors plus REST writers, then compares every copy
```

On Windows a browser test may be marked flaky: headless Chromium sometimes never sends a new tab's first request, so tests retry in a new browser.

CI runs the suites twice, over Postgres and over Redis fan-out, and load-tests the Docker setup.

Measured on a 12-core Windows laptop, headless Chromium without a GPU:

| Check | Result |
|---|---|
| 25 editors and 25 REST writers on 2 instances, 875 edits | none lost, all copies identical, 1.6 s |
| 2,000-object board, fresh browser, from request sent to everything drawn | median 0.53 s over 34 loads, worst 1.2 s |
| Panning 2,000 objects, median time per frame | 18 ms with all in view, 17 ms zoomed in |
| Sync instance killed during editing | nothing lost, the other instance took over |
| Live site: 20 editors and 20 REST writers, 700 edits | none lost, all copies identical, 3.5 to 4.4 s |
| Live site: 2,000-object board, good connection | drawn about 1 s after the request; slower on a slow connection |

## Feature status

| | Feature | Status |
|---|---|---|
| M1 | Accounts, workspaces, boards, four roles enforced on REST and websocket, share links | Done |
| M2 | Pan, zoom, shapes, notes, text, connectors, frames, select, move, resize, undo and redo per person | Done, with snapping guides, group resize, align and distribute, pinch zoom, minimap |
| M3 | CRDT sync, cursors and names, offline edits merge, also after a reload | Done. Click someone's face to follow their screen |
| M4 | Snapshots and compaction, version history with preview and restore | Done |
| M5 | Comment threads on objects, mentions, notifications | Done, in the app only (no email) |
| M6 | Cluster, text to diagram, summary with action items; async with progress, synced, undoable | Done |
| G1 | PNG, SVG and PDF export; retro and user journey templates | Done |
| G2 | Smooth panning at 2,000 objects | Done |
| Extra | Dot voting on notes; the AI summary leads with what got the most votes | Done |
| Bonus | Voice to sticky notes | Done, in browsers with speech recognition (Chrome, Edge, Safari) |
| Bonus | AI design critique as comments | Done |
| Bonus | Two sync instances with Redis pub/sub | Done; Postgres LISTEN/NOTIFY when there is no Redis |

Known limits: there is no password reset, and dragging many objects at once does not snap to objects outside the screen.

Shortcuts: V select, H pan, N note, R rectangle, O ellipse, T text, C connector, F frame, Space to pan, Alt while moving to turn off snapping.

## API used by the evaluation

`EVAL_HOOKS=1` turns on the first one. The rest are the normal API and always on.

| Request | Returns |
|---|---|
| `POST /api/eval/session` | `{board_id, owner_token, editor_token, commenter_token, viewer_token}` |
| `GET /api/boards/{id}/objects` | `{"objects": [{id, type, x, y, w, h, text, ...}]}` |
| `POST /api/boards/{id}/objects` with `{type, x, y, w, h, text}` | `201 {"id"}` |
| `PATCH /api/boards/{id}/objects/{object_id}` with any fields | the updated object |

Send `Authorization: Bearer <token>`. A write returns after it is committed to Postgres.

## AI usage log

| Date | Tool | Used for |
|---|---|---|
| 22 Dec 2026 | Claude Code (Claude Opus 5.6) | Architecture, implementation, tests and documentation of the first version, from the challenge brief |
| 22 Dec 2026 | Claude Code (Claude Opus 5.6) | Snapping, group resize, alignment, pinch zoom, minimap, follow, voting |
| 23 Dec 2026 | Claude Code (Claude Sonnet 5.6) | Live deployment checks: faster first load of big boards, AI jobs on Vercel, load test diagnostics |
| 22 Dec 2026 | Claude Code (Claude Opus 5.6) | Running on Vercel: one bundle, catching up from Postgres, idle tabs disconnect |
| 22 Dec 2026 | Claude Code (Claude Opus 5.6) | Review against the evaluation checklist: compression, faster REST writes, Redis outages, access re-checks, voice test, AI check script |
| 22 Dec 2026 | Claude Code (Claude Opus 5.6) | Visual redesign: sign-in, home page with board thumbnails, tool dock, note style, empty board |

The product itself calls Claude (`claude-opus-5-6` by default) from the AI worker.
