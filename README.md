# Odyssey — configurable ordering backend + AI operations assistant

TypeScript · pnpm · Hono on Cloudflare Workers (`wrangler dev`) · PostgreSQL · Drizzle ORM + drizzle-zod · OpenAPI (`@hono/zod-openapi`) · Orval-generated client · Vercel AI SDK (provider-agnostic) · Vitest.

Design decisions, assumptions, limitations and time spent: **[ENGINEERING.md](./ENGINEERING.md)**.

## Layout

```
apps/api            Hono app, domain rules, services, agent, migrations, tests
  src/domain        pure business rules (hours, eligibility/pricing, lifecycle, settings validation)
  src/services      DB-backed operations used by BOTH the HTTP routes and the agent tools
  src/agent         tools, proposal/confirmation, assistant loop, model provider
  src/http          OpenAPI routes and schemas (derived from Drizzle via drizzle-zod)
  drizzle/          generated SQL migrations
  test/             PostgreSQL integration tests + deterministic agent tests
apps/web            minimal operator panel (Vite, vanilla TS) using the Orval client
contracts/          openapi.json — the generated contract the client is built from
docs/traces/        real-model traces produced by `pnpm agent:demo`
```

## Setup

Requirements: Node 20+, pnpm 9+, Docker (for PostgreSQL 16). The database is exposed on **port 5433** so it does not clash with a PostgreSQL you may already run on 5432.

```bash
pnpm install
cp apps/api/.dev.vars.example apps/api/.dev.vars   # add an LLM key only if you want the assistant
pnpm bootstrap    # starts Postgres (docker compose), migrates, seeds, generates contract + client
```

`pnpm db:setup` alone re-applies migrations and resets the dev database to the deterministic seed at any time. It refuses non-local database URLs.

Already have PostgreSQL? Skip Docker: create databases `odyssey` and `odyssey_test`, set `DATABASE_URL` (and `TEST_DATABASE_URL` for tests), then run `pnpm db:setup && pnpm generate`.

## Run

```bash
pnpm dev          # API on http://localhost:8787 (wrangler/workerd), panel on http://localhost:5173
```

Demo bearer tokens (mapped server-side; no login flow):

| Token | Restaurant | Notable configuration |
| --- | --- | --- |
| `demo-bistro-token` | Bistro Lumière (Europe/Paris) | pickup + delivery, €15 delivery minimum, €2.50 fee, 20 min prep, manual accept, closed Mondays |
| `demo-ramen-token` | Night Owl Ramen (America/New_York) | pickup only, €10 pickup minimum, auto-accept, 15 min prep, windows cross midnight (17:00–02:00) |

Seed data includes historical orders in every lifecycle state, an unavailable item per restaurant, a historical order priced before a menu price change, and stored notes containing prompt-injection text.

## Test

```bash
pnpm test
```

Runs against a **separate** database (`TEST_DATABASE_URL`, default `postgres://postgres:postgres@localhost:5433/odyssey_test`), rebuilt from migrations at the start of every run and re-seeded before every test. No model credentials needed: agent tests use a scripted model (`MockLanguageModelV2`) and assert persisted state and invariants, not wording.

| Required scenario | Where |
| --- | --- |
| Ordering disabled / closed / unavailable item / minimum unmet + agent diagnosis | `ordering.test.ts › eligibility rejections`, `agent.test.ts › diagnosis` |
| Menu/settings change after quote → review required | `ordering.test.ts › submission revalidates current rules` |
| Retried submission → one order; changed payload → conflict (incl. concurrent retries) | `ordering.test.ts › idempotent submission` |
| Other restaurant: no read/mutation, incl. through agent tools | `ordering.test.ts › restaurant isolation`, `agent.test.ts › restaurant isolation` |
| Ambiguous / unconfirmed → no mutation; confirmed applies only stated changes | `agent.test.ts › mutations require operator confirmation` |
| Tool failure → honest report, bounded | `agent.test.ts › failures are reported honestly` |
| Advanced challenge: concurrent updates | `concurrency.test.ts` |

## Real-model demo / evaluation

```bash
# in apps/api/.dev.vars:
#   LLM_PROVIDER=google|openai|anthropic
#   LLM_MODEL=<optional model id>
#   GOOGLE_GENERATIVE_AI_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY
pnpm agent:demo
```

Runs five scenarios (diagnosis, confirmed mutation, clarification, tool failure, prompt injection) on a freshly seeded dev database with a fixed simulated clock, simulates the operator's Confirm click where relevant, prints state-based checks, and writes sanitized traces to `docs/traces/`. Tested model: see ENGINEERING.md (gemini-3.5-flash-lite by default).

| Variable | Used by | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | worker, setup, demo | dev database |
| `TEST_DATABASE_URL` | tests | isolated test database |
| `LLM_PROVIDER`, `LLM_MODEL` | worker, demo | model selection |
| `GOOGLE_GENERATIVE_AI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | worker, demo | provider credentials (never committed) |

## API examples

Full contract: `contracts/openapi.json` (also served at `GET /openapi.json`).

```bash
T="Authorization: Bearer demo-bistro-token"; J="Content-Type: application/json"; API=http://localhost:8787

curl -s $API/diagnosis -H "$T"                                   # live blockers per fulfillment type
curl -s -X POST $API/quotes -H "$T" -H "$J" -d '{"customerId":"11111111-0000-4000-8000-000000000201",
  "fulfillmentType":"delivery","deliveryAddress":"1 rue de Rivoli",
  "lines":[{"menuItemId":"11111111-0000-4000-8000-000000000102","quantity":1}]}'
curl -s -X POST $API/orders -H "$T" -H "$J" -H "Idempotency-Key: 7d1c...any-uuid" -d '{"quoteId":"<quote id>"}'
#   repeat the same call → 200 {"replayed":true} with the same order; different body + same key → 409
curl -s -X POST $API/orders/<id>/actions -H "$T" -H "$J" -d '{"action":"accept","expectedVersion":1}'
curl -s -X PATCH $API/settings -H "$T" -H "$J" -d '{"expectedVersion":1,"changes":{"deliveryFeeCents":350}}'
curl -s -X PATCH $API/menu/11111111-0000-4000-8000-000000000101 -H "$T" -H "$J" -d '{"priceCents":1300}'
curl -s -X POST $API/assistant/chat -H "$T" -H "$J" -d '{"messages":[{"role":"user","content":"Why can'\''t customers order delivery?"}]}'
curl -s -X POST $API/assistant/operations/<operationId>/confirm -H "$T"
```

Errors always use `{ "error": { "code", "message", "details" } }` with stable codes (`ORDER_INELIGIBLE` with a `blockers` list, `QUOTE_CHANGED`, `IDEMPOTENCY_KEY_REUSED`, `VERSION_CONFLICT`, `INVALID_TRANSITION`, `INVALID_SETTINGS`, …).
