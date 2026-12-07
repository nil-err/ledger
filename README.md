# Ledger

Personal and household multi-tenant ledger, reimbursement, fixed asset, and consumable management system built for AI Agents (stateless Streamable HTTP MCP) with a minimal Web console.

## Status

Early specification & architecture review phase — domain model, ADRs, and technical architecture blueprint are under review ahead of phased vertical-slice implementation.

## Core Capabilities

- **Multi-Tenant Space Isolation**: Automatic **Personal Space** per user with on-demand shared **Household Space** workspaces, invite-only onboarding, third-party OAuth login (GitHub / Google), OAuth 2.1 (PKCE S256 + RFC 8707 resource binding + DCR persisted in D1), and revocable Personal Access Tokens (PAT).
- **Daily Ledger & Reconciliation**: Two-layer account model (**Payment Channel** vs. **Funding Account**), multi-order combined checkout reconciliation with idempotent commands, **Order Item**-level single source of truth, multi-currency integer-ratio conversion with explicit FX gain/loss, per-space timezone dates, item-level refunds, and non-expense internal transfers.
- **Reimbursements & Decoupled Attachments**: Partial reimbursement splits & partial payouts across **Order Item** lines, deterministic cross-claim post-refund over-reimbursement adjustment (`over_reimbursed → settled`), and direct-to-R2 short-lived Presigned URL receipt/invoice upload & download.
- **Fixed Assets & Consumables**: Durable goods warranty tracking, amortized daily holding cost, and resale/retirement/return tracking excluded from daily expenses; replenishable consumables unopened stock, open/finish lifecycle logs, and projected depletion dates.
- **Agent-First + Minimal Web Console**: 14 high-cohesion Streamable HTTP MCP tools paired with a lightweight 5-page Workers Static Assets Web console, local historical CSV import with conflict-aware draft rollback, full JSON+CSV export, and D1/R2 backup & restore drill templates.

## Architecture Overview

- **Runtime**: Cloudflare Workers + TypeScript + Hono
- **Storage**: Cloudflare D1 (SQLite `STRICT`, including OAuth 2.1 / PAT / session state) + Cloudflare R2 (direct presigned attachment storage) + Workers Static Assets
- **Monetary Precision**: Integer minor units (`*_cents`) with exact integer-ratio FX math, per-space locked base currency, and per-space IANA timezone

## Documentation Index

- [GLOSSARY.md](./GLOSSARY.md) — Canonical domain vocabulary (single bounded context, implementation-agnostic)
- [docs/architecture.md](./docs/architecture.md) — Full technical blueprint: auth flows, D1 schema, atomic concurrency contract, state machines, deep modules, test seams, MCP tools, Web console, and 4-phase vertical-slice roadmap
- [docs/adr/0001-space-first-multitenancy-and-d1-auth.md](./docs/adr/0001-space-first-multitenancy-and-d1-auth.md) — Space-first multi-tenancy and D1-only auth state
- [docs/adr/0002-order-items-as-single-accounting-source.md](./docs/adr/0002-order-items-as-single-accounting-source.md) — **Order Item** as the single accounting and reporting source of truth
- [docs/adr/0003-decoupled-r2-presigned-attachments.md](./docs/adr/0003-decoupled-r2-presigned-attachments.md) — Decoupled direct-to-R2 presigned attachment transfer
- [AGENTS.md](./AGENTS.md) — Agent collaboration conventions, privacy redlines, and engineering skill links (`docs/agents/`)

## Privacy Notice

This is a public repository. Never commit real bills, CSV/Excel exports, account or card numbers (including last-4 digits), real deployment domains, real Wrangler/Cloudflare resource IDs, secrets, or personal data. Keep real runtime configuration in gitignored local files (`.dev.vars`, `wrangler.jsonc`, `.env`) derived from committed `*.example.*` templates.

## License

Licensed under the [MIT License](./LICENSE).
