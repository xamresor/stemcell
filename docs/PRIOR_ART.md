# Who got here first

**The central idea is not ours.** "Progressive Crystallization" (arXiv 2607.07052, Arun Malik,
8 July 2026) published the same loop three weeks before we claimed it in public: measure a step's
stability, shadow it, promote it to code, guard it, demote it on regression.

Their numbers are better than ours because they are from production:

| | them | us |
|---|---|---|
| deterministic share | 0% → 45% | not measured at scale |
| cost | −70% | one forge run at $2.66 |
| promotion threshold | ≥10 runs, ≥90% same sequence | ≥3 runs, clean shadow window |
| demotion | on acceptance regression | same |

The harness layer is commoditising in parallel — multi-agent orchestration, scaffolding, managed
agent platforms. Nothing there is a moat either.

**What is actually ours**, and it is narrower than it looked in July:

- **One box.** No control plane, nobody logs into ours, data never leaves the client's machine.
- **A signed artifact that lands in minutes**, health-gated, with rollback — and a pin that catches an
  edit made afterwards.
- **Evidence-wins as structure**, not as policy: the only code path returning success is the one where
  the artifact is on disk.
- **A corpus at a client nobody else serves.**

Say this out loud in any public writing. Claiming the loop is new is now checkable and false.
