# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root: defines the single bounded context vocabulary for `nil-err/ledger`.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill creates or updates them lazily when terms or decisions actually get resolved.

## File structure

Single-context repo:

```
/
├── GLOSSARY.md
├── docs/
│   ├── adr/
│   │   ├── 0001-space-first-multitenancy-and-d1-auth.md
│   │   ├── 0002-order-items-as-single-accounting-source.md
│   │   ├── 0003-decoupled-r2-presigned-attachments.md
│   │   ├── 0004-multi-source-statements-and-payment-legs.md
│   │   └── 0005-incomes-beneficiaries-and-unmatched-refunds.md
│   └── architecture.md
└── src/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0001 (Space-first multitenancy and D1 auth), but worth reopening because…_
