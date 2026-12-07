# Ledger

Personal & household multi-tenant ledger, reimbursement, fixed asset, and consumable tracker built for AI Agents (Streamable HTTP MCP) with a lightweight web console.

## Status

Early design & specification phase.

## Planned Capabilities

- **Daily Ledger**: Two-layer account model (payment channel vs. funding source), multi-order combined payment reconciliation, refund tracking, and internal transfers.
- **Reimbursement & Invoices**: Partial reimbursement splits, post-refund over-reimbursement adjustment, and receipt/invoice attachments.
- **Fixed Assets & Consumables**: Durable goods warranty & amortized daily holding cost; consumable open/finish lifecycle and stock tracking.
- **Multi-Tenant Spaces**: Independent personal spaces with optional shared household spaces.
- **Agent-First Interface**: Stateless Streamable HTTP MCP server + minimal Web UI for review, filtering, and tagging.

## Privacy Notice

This is a public repository. Never commit real bills, account numbers, real deployment domains, real Wrangler resource IDs, secrets, or personal data. Use local ignored config files (`.dev.vars`, `wrangler.jsonc`, `.env`) based on committed `*.example.*` templates.

## License

TBD.
