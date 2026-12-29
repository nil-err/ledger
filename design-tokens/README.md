# Design Tokens (W3C DTCG 2025.10)

Offline-reproducible, zero-dependency design token source and generators for Ledger Web (`tokens.css`) and future Apple targets (`DesignTokens.swift` + `Colors.xcassets`).

## Files

- `VERSION`: Pinned version of the neutral token bundle (`1.0.0`).
- `LICENSE`: MIT license for the neutral token bundle.
- `tokens.json`: Versioned W3C DTCG 2025.10 source of truth (sRGB primitives, symmetric `light`/`dark` semantic surfaces/text/borders/statuses, brand scales, domain extensions, `radius`, and `space`).
- `scripts/generate-tokens.mjs`: Pure Node 24 ESM validator, generator, and `--check` drift detector (zero external npm dependencies).
- `scripts/check-wcag.mjs`: Pure Node 24 ESM WCAG 2.2 contrast gate (enforces ≥ `4.5:1` for text and ≥ `3.0:1` for necessary non-text UI boundaries and focus outlines, including alpha compositing).
- `scripts/design-tokens.test.mjs`: Built-in `node:test` verification suite.
- `generated/`: Checked-in generated artifacts for Ledger (`tokens.css`, `DesignTokens.swift`, and `Colors.xcassets/`).

## Commands

```bash
# Regenerate Ledger CSS, Swift, and Xcode ColorSets offline
pnpm tokens:generate

# Verify generated artifacts have zero drift against tokens.json
pnpm tokens:check

# Run WCAG 2.2 contrast gate
pnpm tokens:wcag

# Run design token unit tests
pnpm test:tokens
```

> Note: Wave 0 establishes the token source, generators, and CI gates without altering `web/styles.css`. Web runtime styling adoption is scheduled separately for Wave 1.
