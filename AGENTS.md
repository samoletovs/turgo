# Turgo — Copilot Coding Agent Instructions

Feedback triage uses `gpt-6-luna` on the existing personal-agents Azure account,
with reasoning disabled and a 300-token output ceiling. Marketplace models and
their provider routing are unchanged by this retirement migration.

> Read by GitHub Copilot coding agent when auto-implementing issues.

## Diagram maintenance

Update the [solution flow](README.md#solution-flow) in the same PR when a depicted
trigger, decision, handoff, store or outcome changes. Check its source links and
preview the diagram. An internal refactor that changes neither needs no redraw.

## Project

Turgo — agent-first classifieds platform. Next.js 16 + React 19 + TypeScript + Prisma + tRPC + PostgreSQL + Redis + Azure AI Search.

## Build & verify

```bash
npm ci
npm run db:generate # Required on a fresh checkout, before checks below
npm run typecheck  # MUST pass
npm run build      # MUST pass
npm test           # MUST pass
npm run lint       # MUST pass
```

Always generate the Prisma client and run all four checks before creating a PR.
`npm ci` alone does not generate the schema-specific Prisma types and runtime
exports. CI and the Dockerfile explicitly run generation; local and health-check
runs must do the same. `db:generate` does not connect to or migrate a database.
For production builds without local database configuration, use the dummy
`DATABASE_URL` from `.github/workflows/deploy.yml`, never production credentials.

> This project builds with **npm** (`package-lock.json`). CI and the Dockerfile both
> run `npm ci`. Do not use pnpm or yarn — a second lockfile drifts from the one that
> ships and reintroduces advisories that `package-lock.json` has already patched.

The scoped `prisma` → `mysql2` override patches the CLI's transitive MySQL driver
while Turgo continues to use PostgreSQL. Remove it only when Prisma's resolved
dependency is itself patched (currently `mysql2 >= 3.23.1`).

The `effect` and `ws` overrides do the same for two pinned transitive versions.
`@prisma/config` pins `effect` 3.20.0, which is affected by GHSA-7589-6fvf-x4pw.
`engine.io-client` and `socket.io-adapter` 2.5.8 pin `ws` at `~8.21.0`, which is
affected by GHSA-37g9-w4hg-h9qr.
Remove each override only after the upstream package resolves `effect >= 3.22.1`
or `ws >= 8.23.0` without it.

## Project structure

```text
src/
├── app/[locale]/     # Next.js App Router pages
├── components/       # React components (ui/, listings/, agents/, messaging/, etc.)
├── server/
│   ├── trpc/routers/ # tRPC API routers
│   ├── services/     # Business logic (agent-*, ai-*, stripe, search, etc.)
│   └── db/           # Prisma client
├── lib/              # Utilities, constants, validators (Zod)
├── hooks/            # Custom React hooks
├── stores/           # Zustand stores
├── types/            # Shared TypeScript types
├── messages/         # i18n JSON files (en, lv, ru, lt, et)
└── prisma/           # Schema + migrations + seed
```

## Key conventions

- TypeScript strict — no `any`
- All tRPC inputs validated with Zod
- AI service: `services/ai.ts` routes to dev/free/premium provider
- Agent services follow state machine pattern in `services/agent-orchestrator.ts`
- Use shadcn/ui components from `components/ui/`
- i18n: all user-facing text via `next-intl` — never hardcode strings
- Payments: Stripe subscriptions gated by tier (Free/Pro/Business)
- Images: Sharp for processing, Azure Blob for storage
- All monetary values in EUR cents (integer)
- Mobile-first responsive design
- Search reads use `services/search-read.ts` and request-driven reconciliation in
  `services/search-sync.ts`; do not return raw index documents or bypass the
  authoritative public-record checks. Operator backfill uses
  `node .\scripts\bootstrap-search.mjs --sync` with inherited credentials.
- Before reading another user's agent, offer or message by ID, check ownership
  (`{ id, userId: ctx.session.user.id }`) or conversation participation, and answer
  `NOT_FOUND` otherwise. Send selling-agent data to anyone but the seller only through
  `toPublicSellingAgent` in `services/selling-agent-view.ts`.
- Send listing rows to anyone but the seller only through the allowlists in
  `services/listing-view.ts`, and show a listing that is not `ACTIVE` or `SOLD` only to
  its seller (`visibleListingWhere`). `Offer` allows one row per listing, buyer and
  status, so change offer statuses only through `services/agent-selling.ts`.

## When implementing an issue

1. Read issue description and labels
2. Check existing patterns in the most similar file
3. Minimal, focused changes — don't refactor unrelated code
4. Run `npm run validate && npm test && npm run build` before committing
5. Create PR targeting `main`
