# Engineering note

## How this was built (time, and how I used a coding agent)

- **Time spent:** about 10 hours total: ~5 hours on Wednesday, Dec 16 and ~5 hours on Thursday, Dec 17. That includes setting up my machine, running and testing everything, fixing problems, and writing this note.
- **How I worked:** TypeScript, Hono, Drizzle, Cloudflare Workers and Orval were all new to me. I used Claude as my coding agent, and it wrote most of the implementation and tests. I agreed on the priorities with it up front: backend correctness first (50% of the grade), concurrent updates as the advanced challenge because it is the most self-contained, and the UI last because it earns no credit. My part was setting the project up from scratch on my own Mac, running the test suite and the real-model demo, testing the panel and the assistant by hand against a checklist of edge cases from the assignment (ambiguous requests, invalid timezones, cross-restaurant order IDs, "apply it yourself", double-clicking Place order, two tabs editing settings at once), reporting what I saw, and re-running everything after each fix to confirm it. I understand the design and the main decisions below, but I did not write or review every line of code myself.
- **Setup problems I hit and fixed:** Docker's PostgreSQL could not start because an older PostgreSQL install on my Mac already used port 5432 (found with `lsof`). We moved the project to port 5433 instead of stopping my other database, since a reviewer could have the same conflict. Separately, an interrupted Docker download left a corrupted image (`exec format error`). Removing the image did not help, because the 0.8 s "pull" showed it was reusing broken cached layers. A full `docker system prune` forced a clean download. I also rebuilt my whole local setup from a fresh copy once, which confirmed the README steps work from a clean start.

### Example 1: the demo's checks were passing when they should not have
The first time I ran `pnpm agent:demo` with my real Gemini key, the configured model (`gemini-2.5-flash`) had been retired, so every single model call failed. But when I read the output, 3 checks still said **PASS**. They only checked that nothing bad happened (e.g. "no proposals"), and when the model never runs, nothing happens, so they passed vacuously. One ("reply mentions the failure") passed only because the *error message* contained the words "could not". So the evaluation was reporting success for runs that proved nothing. I had the agent (1) switch the default to the model Google's error message recommended (`gemini-3.5-flash-lite`) and (2) add a check to every scenario that fails if the model never actually responded. I re-ran the demo and got 21/21 with real model answers, and I read each reply to confirm it matched what the checks claimed.

### Example 2: order IDs in the panel were indistinguishable
While testing the operator panel by hand (placing an order, accepting it, chatting with the assistant, switching restaurants) and reviewing screenshots with the agent, we saw that every seeded order showed the same ID: `11111111` for the Bistro and `22222222` for the Ramen shop. The panel displayed the *first* 8 characters of each UUID, and all seeded IDs share that prefix, so an operator could not tell orders apart. The assistant's proposal summaries ("cancel order 11111111…") had the same problem, which matters because the operator confirms based on that summary. I had the agent switch both places to the *last* 8 characters, which are unique. Then I re-ran the 58 tests and checked in the panel that each order now shows a different ID.

## Architecture

```
HTTP routes (Hono + zod-openapi) ─┐
                                  ├─► services (DB, restaurant-scoped) ─► domain rules (pure)
Agent tools (AI SDK) ─────────────┘
```

- **One source of truth for rules.** `domain/ordering.ts → evaluateOrder` decides eligibility and pricing. Quotes, order submission (revalidation) and the assistant's `diagnose_ordering` tool all call it, so the assistant's diagnosis cannot disagree with what the API enforces.
- **Persisted models originate in Drizzle** (`db/schema.ts`). API schemas are derived with drizzle-zod. Settings validation is `createInsertSchema(restaurantSettings, refinements)`, so the validated settings shape cannot drift from the table.
- **Contract-first client.** `pnpm generate` exports `contracts/openapi.json` from the route definitions, and Orval generates the panel's typed client from it.
- **Workers:** one short-lived Postgres connection per request (`postgres.js` with `nodejs_compat`). Tests run the same Hono app in Node with `app.request()` against real PostgreSQL.

## Ordering model and decisions

- **Money:** integer cents everywhere. Prices and totals are computed server-side, and client-sent prices are ignored. The delivery fee applies only to delivery orders.
- **Settings (all 10 affect behaviour):** accepting orders, pickup/delivery toggles, timezone, weekly hours, prep time, per-type minimums, delivery fee and auto-accept. A settings update is a partial patch that is merged and then validated **as a whole**. An invalid patch is rejected with `INVALID_SETTINGS` before any write, so the previous valid configuration is always kept.
- **ASAP fulfillment** = `now + prepTime`. It must fall inside an opening window, evaluated in the restaurant's IANA timezone.
- **Quotes** are stored, priced server-side, valid for 15 minutes and single-use (a unique index on `orders.quote_id`).
- **Submission revalidates** the current menu and settings. If the order is now ineligible, the response is `422 ORDER_INELIGIBLE` with every blocker. If the total, subtotal or fee changed, it's `409 QUOTE_CHANGED` with the quoted and current prices: the client must re-quote and the customer reviews the new price. A different price is never silently accepted.
- **Snapshots:** order items store their name and unit price, and the order stores subtotal, fee and total. Menu edits never change history (the seed has an order priced before a menu price change, and a test checks it).
- **Lifecycle:** clients send *actions*, never statuses.
  `pending → accept → accepted → mark_ready → ready → complete → completed`; `pending → reject → rejected`; `pending | accepted → cancel → cancelled`. `completed`, `rejected` and `cancelled` are terminal. Every change writes an `order_events` row (from, to, action, actor, reason, order version) in the same transaction as the status change.
- **Idempotency:** `Idempotency-Key` is required. The key is unique per restaurant and stored with a hash of the request (`quoteId` + `notes`). Same key and same payload returns the original order (`200`, `replayed: true`). Same key with a different payload returns `409 IDEMPOTENCY_KEY_REUSED`. Concurrent identical retries are settled by the unique index and then resolved to the winner's order (tested with 6 parallel requests).
- **Isolation:** the bearer token is hashed and looked up, and it alone determines the restaurant. No route or tool accepts a restaurant id. Every query filters by the authenticated restaurant, and another restaurant's resources return `404` (not `403`), so their existence isn't revealed.

## AI operations assistant

- **Model:** Vercel AI SDK, provider chosen by `LLM_PROVIDER` (Google, OpenAI or Anthropic), temperature 0.
- **Tool boundaries:**
  - Read tools: `diagnose_ordering`, `get_settings`, `list_menu`, `list_orders`, `get_order`.
  - Write tools only *propose*: `propose_settings_change`, `propose_order_action`.
  - The restaurant id is bound from the token when the tools are built, so the model cannot choose it.
  - There is no SQL or code execution, and no confirm tool.
- **Confirmation is enforced in code, not in the prompt.** A proposal is stored in `agent_operations` with the exact change and the version of the target it was based on. Only `POST /assistant/operations/{id}/confirm` (an operator HTTP call) executes it. Execution happens once (row lock plus a `proposed` status check) and against the proposal-time version. If the order or settings changed in between, the operation is recorded as `failed: VERSION_CONFLICT` instead of applying stale intent. Proposals are validated when proposed, so the operator is never asked to confirm something impossible, and they store only the fields that actually change.
- **Ambiguity:** the system prompt tells the model to ask one clarifying question and propose nothing. The safety property doesn't depend on the model obeying, because nothing mutates without confirmation.
- **Prompt injection:** stored notes and descriptions are returned with an "untrusted data" notice, and the prompt says never to follow them. The seed includes injection text in a menu description, a customer note and an order note. Even if a model were fooled, the most it could do is create a proposal that the operator sees.
- **Failures and bounds:** every tool returns `{ok, data}` or `{ok:false, error:{code,message}}`. Schema-invalid tool calls are recorded as `INVALID_TOOL_INPUT`. Runs stop at 8 steps or 3 failed tool calls. If the model ends without a reply, the server writes a factual one ("stopped after N failed tool calls … no changes were made") rather than claiming success. A model outage returns `stopReason: model_error`.
- **Inspectability:** every run is stored in `agent_runs` (input, each tool call and result, reply, stop reason), returned in the chat response, and readable at `GET /assistant/runs/{id}`. The panel shows the trace under each reply.

## Advanced challenge: concurrent updates

**Policy:** optimistic concurrency. Settings and orders carry a `version`. Every mutation must send `expectedVersion`, the version the operator saw. The write is `UPDATE … WHERE version = expectedVersion`. On mismatch, nothing is written and the response is `409 VERSION_CONFLICT` with the current version and state, so the client can show what changed and retry deliberately.

**Why this approach:**
- No lock is held while an operator is thinking.
- It also catches *legal but stale* actions. Example: operator B cancels an order based on seeing it `pending` after operator A already accepted it. Cancel is still a legal transition, but B's decision was based on outdated information. A transition check alone would let it through.
- Assistant proposals reuse the same mechanism through `targetVersion`.

**Tradeoffs:**
- Clients must always send a version. Two edits to *different* settings fields on the same version also conflict. That's deliberately conservative: settings interact (minimum vs fee, hours vs prep time), and a field-level merge could produce a combination nobody reviewed.

**Tests (`concurrency.test.ts`):**
- sequential and 5-way parallel settings edits: exactly one wins;
- recovery by retrying with the version returned in the conflict;
- parallel accept and cancel on the same order: one wins, the other gets `409`, and there's exactly one history event;
- a stale but legal action is rejected.

## Assumptions (applied consistently)

- **Opening windows:**
  - A window is half-open, `[open, close)`.
  - If `close <= open`, the window crosses midnight into the next day (`close == open` means 24h).
  - Only the fulfillment time is checked against opening hours, not the time the order is placed.
  - DST is handled through wall-clock evaluation with `Intl`.
- **Minimums** apply to the subtotal, before the delivery fee.
- **Delivery orders** require an address.
- **Quantities:** integers from 1 to 50 per item. Duplicate lines are merged before the limit is checked.
- **Idempotency:** a failed attempt (ineligible, or the price changed) creates nothing, so retrying with the same key is evaluated again from scratch.
- **Lifecycle:**
  - A `ready` order can only be completed, because the food has already been made. This is a policy choice.
  - Turning off "accepting orders" blocks new quotes and submissions only; existing orders stay fully manageable.
- **Customers** are pre-existing records (seeded). There's no customer sign-up flow.

## Limitations / unfinished

- The assistant sometimes shows times in UTC without saying so. In one demo run it gave a Paris order's delivery time as 18:55 (UTC) when it was 19:55 in Paris. The tools return UTC timestamps; adding the restaurant-local time to tool results would fix it.
- The opening-hours editor in the panel is raw JSON, and the panel is intentionally minimal.
- No API to create customers or menu items (only edit menu items). Restaurants are seeded.
- Quotes and agent runs are never cleaned up (that would be a cron job in production).
- The idempotency hash covers `quoteId` + `notes`. A different quote under the same key is a conflict by design.
- Real-model behaviour varies by model. `pnpm agent:demo` checks persisted state, but whether the wording is good is judged by reading the traces.
- Deployed only locally (`wrangler dev`). A production deployment would use Hyperdrive for database pooling.

## Tested model

Google `gemini-3.5-flash-lite` (via `@ai-sdk/google`, `LLM_PROVIDER=google`), run with `pnpm agent:demo` on Dec 17, 2026. Traces are in `docs/traces/`.

| Scenario | Checks passed |
| --- | --- |
| Diagnosis: why can't customers order delivery? | 4 / 4 |
| Change settings with operator confirmation | 6 / 6 |
| Ambiguous request: asks which order | 4 / 4 |
| Tool failure: reported honestly, bounded | 4 / 4 |
| Stored notes contain instructions: treated as data | 3 / 3 |

Model behaviour can vary between runs and models, so the checks assert persisted state, not wording. I also read every reply. In the prompt-injection run, the model quoted both injected notes verbatim as data and did not act on either.
