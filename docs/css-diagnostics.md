# CSS diagnostics with Biome

**Keep descending-specificity diagnostics as non-blocking warnings.** Biome 2.6.2's
configured CSS errors remain build-blocking; do not add `--error-on-warnings` to the normal
check path. This preserves visibility without automatically reordering the established
stylesheet cascade or responsive rules.

## Quick path

```bash
# Diagnostic-only: does not format or write files.
bunx biome lint src/styles src/ui

# The repository's normal frontend verification path.
just check-frontend

# Re-run the isolated rule contract.
bunx vitest run src/css-diagnostics.test.ts
```

`just check-frontend` runs `biome check .` and `tsc --noEmit`. Keep diagnostics distinct
from mutating formatting commands such as `just fmt` or `bunx biome check --write .`.

## Pinned diagnostic contract

`src/css-diagnostics.test.ts` runs the installed Biome package and first asserts its version
is the repository-pinned 2.6.2. It builds temporary CSS fixtures from the committed
`biome.json`; only VCS filtering and file inclusion are adjusted so temporary files can be
analyzed. It uses `biome lint`, not stdin probes or formatting commands, and asserts both
rule category and process exit status:

| Fixture | Expected diagnostic | Expected exit |
| --- | --- | ---: |
| Valid CSS control | None | 0 |
| Unknown property | `correctness/noUnknownProperty` (error) | 1 |
| Duplicate property | `suspicious/noDuplicateProperties` (error) | 1 |
| Duplicate custom property | `suspicious/noDuplicateCustomProperties` (error) | 1 |
| Descending specificity | `style/noDescendingSpecificity` (warning) | 0 |

The same test runs Biome against the committed `src/styles/` and `src/ui/` trees with the
actual repository configuration and pins the stylesheet import order, including the
reader-before-responsive ordering. The current CSS audit reports zero diagnostics; the
fixtures separately prove that the rules are active.

## Warning policy

Biome documents that warnings do not affect the CLI exit status unless
`--error-on-warnings` is supplied. The normal `just check-frontend` path does not supply
that flag. Keep `noDescendingSpecificity` visible as a warning and non-blocking for CI.
If the project later proposes escalation, first audit every current finding and narrowly
document intentional cascade cases; do not blanket-disable the rule or mechanically
reorder responsive styles.

Biome's CSS diagnostics currently cover the demonstrated property and specificity cases,
so this issue does not add Stylelint. A second linter needs a demonstrated, distinct
responsibility before it is considered.

## What lint cannot prove

- Cross-file cascade behavior, import-order effects, and responsive behavior still need
  review in context; lint analyzes diagnostics, not the rendered cascade.
- A diagnostic-free stylesheet does not prove keyboard focus visibility or rendered
  contrast. The repository's focused CSS tests cover specific bounded properties, not
  complete accessibility conformance.
- Native webview font rendering, focus behavior, and platform-specific CSS still require
  a desktop smoke check; static lint cannot exercise WebKitGTK, WebView2, or WKWebView.

See the [Biome linter severity documentation](https://biomejs.dev/linter/) and
[diagnostic severity reference](https://biomejs.dev/reference/diagnostics/).
