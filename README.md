# Ledger

A personal and household ledger on Cloudflare Workers and D1 with a Web console, local statement CLI and MCP access. Attachments use private R2 storage. Standalone Node.js hosting is experimental.

## Try a synthetic ledger offline

Use a clean Git checkout or freshly extracted source archive, Node.js 24.2+ and pnpm 12.26.0 with a populated package store.

```sh
export COREPACK_ENABLE_NETWORK=0 CLOUDFLARE_CF_FETCH_ENABLED=false WRANGLER_SEND_METRICS=false
pnpm install --offline --frozen-lockfile
pnpm demo
```

The demo builds the Web console and uses in-process API requests to walk through a 120-cent expense, draft approval, monthly reconciliation and recovery from a stopped local database.

[安装、升级、恢复与排错](docs/first-run.md) · [首发说明](docs/first-release.md) · [CLI](cli/README.md) · [月度对账](docs/monthly.md) · [待核与单日授权](docs/review-center.md)

## Status

The Web console supports administrator setup, invite-only sign-up, GitHub or Google sign-in, and Personal and Household Space settings.

## Web console setup

1. Use the sanitized Wrangler and secret templates to configure the Worker. Set `PUBLIC_ORIGIN` to the exact browser origin, with no trailing slash, for example `https://ledger.example.com`.
2. Apply the D1 migrations to the intended environment. For a local check, run `pnpm exec wrangler d1 migrations apply DB --local --config wrangler.test.jsonc`.
3. Enable one or both providers with `OAUTH_GITHUB_ENABLED=true` or `OAUTH_GOOGLE_ENABLED=true`. Configure the matching `*_OAUTH_CLIENT_ID` and `*_OAUTH_CLIENT_SECRET`. Register the exact callback URL with each provider, for example `https://ledger.example.com/oauth/external/github/callback` or `https://ledger.example.com/oauth/external/google/callback`.
4. Set a random `BOOTSTRAP_SECRET` in the Worker environment. Open the console, enter the secret, and complete provider sign-in to create the administrator. Remove the bootstrap secret after setup.
5. In **注册邀请码**, generate a code for registration. Household Space Owners can also issue codes from their space settings. Share the code displayed at creation. New users enter it when signing in, and registered users can redeem a Household Space code from their settings.

## Core Capabilities

- **Multi-Tenant Space Isolation**: Automatic **Personal Space** per user with on-demand shared **Household Space** workspaces, invite-only onboarding, third-party OAuth login (GitHub / Google), OAuth 2.1 (PKCE S256 + RFC 8707 resource binding + DCR persisted in D1), and revocable Personal Access Tokens (PAT).
- **Daily Ledger & Reconciliation**: Two-layer account model (**Payment Channel** vs. **Funding Account**), multi-order combined checkout reconciliation with idempotent commands, **Order Item**-level single source of truth, multi-currency integer-ratio conversion with explicit FX gain/loss, per-space timezone dates, item-level refunds, and non-expense internal transfers.
- **Reimbursements & Decoupled Attachments**: Partial reimbursement splits & partial payouts across **Order Item** lines, deterministic cross-claim post-refund over-reimbursement adjustment (`over_reimbursed → settled`), and direct-to-R2 short-lived Presigned URL receipt/invoice upload & download.
- **Statement import and monthly review**: Preview statements locally, upload approved drafts, resolve pending transactions and compare monthly totals with wallet and bank evidence.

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
