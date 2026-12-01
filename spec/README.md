# Formal model of the async engine

`CellsAsync.tla` is a TLA+ model of the async part of the update engine on the
`turbo` branch (`library/classes.js`). The TLC model checker explores every
interleaving of source writes, async runs starting, resolving and settling, and
`get()` calls on small graphs, and checks three properties in every reachable
state:

- **DepthRule**: every cell is deeper than every cell it reads. The scheduler
  and the `peek()` fast path both rely on this.
- **NoPrematureGet**: `get()` on an async cell never resolves while the cell is
  pending or an async cell upstream of it is still computing. This is the
  guarantee `main` gives.
- **SettledValuesCorrect**: once nothing is computing, every async cell holds
  the value its current dependencies imply (no lost updates).

Run `./check.sh` (Java 11+; it downloads TLC the first time). `./check.sh --deep`
adds larger bounds and takes a few minutes.

## What it found

1. **Stale depth after a run settles (turbo only).** A settling run sets its
   depth from depths recorded when it read its dependencies. If a dependency got
   deeper in the meantime, the cell ends up no deeper than its dependency, and
   the `peek()` fast path then resolves `get()` while that dependency is still
   computing. Fix 1: compute the depth from the live dependency links.
2. **Lost update when a run is superseded before it settles (main and turbo).**
   `get()` hands out the value of a run that has resolved but not yet settled. If
   the cell re-runs before that run's settle handler executes, the handler is
   skipped, so the value never becomes `lastStableValue`. The next run compares
   against the stale value, reports "unchanged", and the reader is never re-run.
   Fix 2: `get()`/`peek()` also wait while the cell itself is in flight.

Each fix alone still fails a property (see `check.sh`); with both, all three hold.
Both bugs reproduce in the real code. Both fixes are applied in
`library/classes.js`, and `tests/async-model-regressions.test.js` covers them.
The variants with a fix turned off model the code before that fix.

## Configurations

| Config | Fixes | Expected |
|---|---|---|
| `MCSmall_bug_get` | none | violates NoPrematureGet |
| `MCSmall_bug_depth` | none | violates DepthRule |
| `MCSmall_fix1only` | 1 | violates SettledValuesCorrect |
| `MCDiamond_fix2only` | 2 | violates DepthRule |
| `MCSmall_fix`, `MCDiamond_fix` | 1 and 2 | pass |
| `*_fix_deep` | 1 and 2 | pass (larger bounds) |

`MCSmall` is the smallest graph that shows bug 1: a sync chain, an async cell
that switches between a shallow and a deep dependency, and an async cell that
reads it. `MCDiamond` has four async cells in a diamond. The deep diamond run
covers about 1.2 million distinct states.

## Limits

This verifies the design, not the JavaScript. The model abstracts values to
bits, does all of an async run's reads when it starts, leaves out listeners,
errors, disposal and sync cells that read async cells, and checks bounded
graphs and numbers of writes. A property holding here means no counterexample
exists within those bounds. When `classes.js` changes in these areas, update
the model to match and re-run `check.sh`.
