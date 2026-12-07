# Ledger

Personal and household multi-tenant ledger, reimbursement, fixed asset, and consumable management system built for AI Agents (stateless Streamable HTTP MCP) with a minimal Web console.

## Status

Architecture blueprint, domain model, and engineering conventions are finalized; ready for specification & phased vertical-slice implementation.

## Core Capabilities

- **Multi-Tenant Space Isolation**: Automatic **Personal Space** per user with on-demand shared **Household Spaces**, invite-only onboarding, third-party OAuth login (GitHub / Google), OAuth 2.1 (PKCE S256 + DCR persisted in D1), and revocable Personal Access Tokens (PAT).
- **Daily Ledger & Reconciliation**: Two-layer account model (**Payment Channel** vs. **Funding Account**), multi-order combined checkout reconciliation with idempotent upsert, **Order Item**-level single source of truth, multi-currency base conversion, per-space timezone dates, item-level refunds, and non-expense internal transfers.
- **Reimbursements & Decoupled Attachments**: Partial reimbursement splits across **Order Items**, post-refund over-reimbursement adjustment workflow (`over_reimbursed → settled`), and direct-to-R2 short-lived Presigned URL receipt/invoice upload & download.
- **Fixed Assets & Consumables**: Durable goods warranty tracking, amortized daily holding cost, and resale/retirement tracking excluded from daily expenses; replenishable consumables stock, open/finish lifecycle logs, and projected depletion dates.
- **Agent-First + Minimal Web Console**: 14 high-cohesion Streamable HTTP MCP tools paired with a lightweight 5-page Workers Static Assets Web console, local historical CSV import with atomic batch rollback, full JSON+CSV export, and D1 SQL backup templates.

## Architecture Overview

- **Runtime**: Cloudflare Workers + TypeScript + Hono
- **Storage**: Cloudflare D1 (SQLite, including OAuth 2.1 / PAT / session state) + Cloudflare R2 (direct presigned attachment storage) + Workers Static Assets
- **Monetary Precision**: Integer minor units (`*_cents`) everywhere, with per-space base currency and timezone

## Documentation Index

- [GLOSSARY.md](./GLOSSARY.md) — Canonical domain vocabulary (single bounded context, implementation-agnostic)
- [docs/architecture.md](./docs/architecture.md) — Full technical blueprint: auth flows, D1 schema, state machines, deep modules, test seams, MCP tools, Web console, and 4-phase roadmap
- [docs/adr/0001-space-first-multitenancy-and-d1-auth.md](./docs/adr/0001-space-first-multitenancy-and-d1-auth.md) — Space-first multi-tenancy and D1-only auth state
- [docs/adr/0002-order-items-as-single-accounting-source.md](./docs/adr/0002-order-items-as-single-accounting-source.md) — `order_items` as the single accounting and reporting source of truth
- [docs/adr/0003-decoupled-r2-presigned-attachments.md](./docs/adr/0003-decoupled-r2-presigned-attachments.md) — Decoupled direct-to-R2 presigned attachment transfer
- [AGENTS.md](./AGENTS.md) — Agent collaboration conventions, privacy redlines, and engineering skill links (`docs/agents/`)

## Privacy Notice

This is a public repository. Never commit real bills, CSV/Excel exports, account or card numbers (including last-4 digits), real deployment domains, real Wrangler/Cloudflare resource IDs, secrets, or personal data. Keep real runtime configuration in gitignored local files (`.dev.vars`, `wrangler.jsonc`, `.env`) derived from committed `*.example.*` templates.

## License

Licensed under the [MIT License](./LICENSE).
