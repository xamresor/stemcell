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

**Two more, found on 2026-12-17, and one idea taken from the first.**

- [`trevhud/rote`](https://github.com/trevhud/rote) (Apache-2.0) compiles an agent skill into a pipeline
  ahead of time: rules decide the structure, a model writes the code once, and the result is compared with
  the original run **field by field**, letting wording differ. We took two things from it in 3.24.0: the
  field-by-field comparison (`cell/src/compare.ts`; our shadow compared by hash and a model step with free
  text could never match), and writing the code path BEFORE a window of stable runs. What it does not do and
  we do: keep the model as the truth on live traffic while the draft is measured, and fall back on drift —
  its compiled skill has no automatic fallback to the model.
- [`baryonlabs/workcompiler`](https://github.com/baryonlabs/workcompiler) promotes and demotes a step to a
  local model behind a quality gate. A middle rung between the big model and plain code; we do not have it.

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
