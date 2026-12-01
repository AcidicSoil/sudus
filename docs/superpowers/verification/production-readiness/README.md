# Production-readiness decision record

Status: implementation verified in part; model qualification and promotion blocked.
Run date: 2026-11-30 (local time). Baseline: f6c9172d13ae60753ac56fc9def4740494d2c804.
This record does not authorize automatic delegation or replace the existing production configuration.

## Runtime hypotheses and evidence

The old multi-model router did not reach readiness within 240 seconds. Its child
was in native tensor loading, not Sudus request processing; the installed build
was llama-b12359, b1b770d90. The local vendor checkout was a different revision
(f477f795cb071), so exact binary-source correspondence was not established.
The subsequent interrupted reproduction observed filesystem-page waits, roughly
4.8 GB of disk reads, memory/IO pressure, and a GPU telemetry timeout. It ended
early because the original observation script itself raised on the telemetry
timeout. It is not a second completed 240-second reproduction. The script now
records telemetry failures instead of aborting the experiment.

The same configured checkpoint, context, batch, GPU layer count and synthetic
five-score workload then completed direct and single-preset-router trials.
See runtime-trials.json for recorded timings, response envelopes, pressure and
device-wide memory samples. The direct trial reached ready in 13.89 s, first
request 2.294 s, warm 0.111 s, post-idle request 3.885 s. The later router trial
reached ready in 5.988 s, first request 1.192 s, warm 0.120 s, reload 3.233 s.
These single observations with different cache states do not prove a
performance advantage or isolate the original stall to one exact operation.
The direct trial observed about 5.9 GiB device-wide memory decrease on idle;
router memory reclamation was not established from device-wide telemetry.

A real Sudus-managed single-preset router smoke, using the repository CLI,
an authorized synthetic project, 10-second idle and unchanged 240-second
startup bound, discovered the unloaded model and wrote two five-level
measurements. It reported sleeping between them and retained the same
router PID. The first command took 9.811 s; the post-idle command 2.767 s.
The owned temporary router was stopped afterward. This proves the
configuration-driven managed path, not qualification of the model.

Decision: retain the simplest known working production direct runtime and
allow an explicitly configured native router where multi-model discovery is
needed. Reuse native loading, unloading and routing; Sudus coordinates startup
and verifies readiness. Do not introduce a second scheduler, hardcoded
model-name registry or timeout inflation. The earlier full-inventory router is
not qualified under resource contention. Exact root cause remains inconclusive.
Re-run scripts/runtime-compare.py against a selected local registry entry,
an unused loopback port, and a new output directory for each trial. Compare
alternating runs under comparable free GPU memory, memory/IO pressure and cache
conditions before claiming performance or stress reliability.

## Identity and authorization contract

Discovery reports runtime-advertised decision capability; it does not authorize
a model. The user-owned registry chooses an executable/arguments and endpoint;
the authorized project settings select the exact model ID and backend.
Readiness and response-model validation are separate checks. Existing Verdict,
Jeff and Kev adapter attestations are unchanged. For a generic server a
model alias is not a cryptographic attestation of loaded weights. Native router
metadata reports configured launch arguments; it is not proof of the loaded
checkpoint hash. The direct model inventory does not expose a reliable digest.
The observed on-disk SHA-256 identities are recorded in the JSON evidence.
They do not prove the server is incapable of alias substitution.

The existing policy digest includes model ID, backend, endpoint, scoring
policy and egress. A changed ID or endpoint invalidates the prior calibration
sample. Changing weights behind an unchanged alias does NOT reliably change
the policy digest; use a new explicit revision-specific model ID, reauthorize
settings and recalibrate before promoting a replacement. Generic loaded-weight
attestation remains a release blocker. Do not rewrite historical records or
relax pinned legacy adapter checks.

## Model evaluation

The validated sudus-routing-v1 dataset contains 24 development cases,
12 per route, all legacy benchmark route-only labels. There are no adjudicated
dimension scores, calibration cases, held-out test cases or OOD cases. The
dataset validator requires family-disjoint splits and two human annotators
with adjudicated gold for semantic calibration/test/OOD. No cases were moved
between splits or labels invented.

Both candidates used the existing benchmark fixture, five equal weights,
agent ceiling 0.35 and zero confidence floors, with identical development
cases and one attempt per case. See development-results.json for per-case
levels, confidence, outcome and metadata, with machine-local project paths
removed. Clef produced 16/23 correct scorable routes, two false downgrades
(D07/D10), five unnecessary escalations. Kev produced 11/23 correct scorable
routes, zero agent suggestions and twelve unnecessary escalations.
Both had one unavailable protected-settings case (D11). The first result's
reported Git HEAD is the baseline and the source was then a dirty worktree;
the second ran after the organization commit. Neither is a held-out result.

Clef had 2 errors / 9 predicted-agent cases, exploratory false-downgrade rate
22.2%, one-sided exact 95% upper bound 54.96%. Kev had no predicted-agent
cases, so its error-rate estimate is undefined and upper bound is 100%.
Neither meets the existing 60 predicted-agent sample floor and 5% upper
bound. Both obeyed the protocol for their usable measurements. Abstention
and confidence calibration cannot be certified without representative
adjudicated cases. No confidence threshold was tuned on these development
results to manufacture a pass.

Reproducible procedure:
1. Record SHA-256 of actual checkpoint files and runtime executable, runtime
   version, selected model ID, settings/policy digest and source commit.
2. Run npm run dataset:check and npm run dataset:stats.
3. Run the existing tests/bench/harness.mjs with SUDUS_BENCH=1,
   SUDUS_BENCH_BACKEND=system-one, SUDUS_BENCH_MODEL, SUDUS_BENCH_ENDPOINT,
   SUDUS_BENCH_DATASET and SUDUS_BENCH_SPLIT set explicitly. Do not retry or
   discard unavailable cases. Use the same cases and settings for all models.
4. Obtain independent human labels and adjudication for new, disjoint
   families. Tune only on development/calibration; freeze model and policy
   before evaluating the untouched test/OOD splits. Report route confusion,
   coverage, false downgrade count, exact bound, abstention, dimension MAE
   and confidence/error reliability, including subgroup failures.
5. Require the existing calibration criterion and an independently reviewed
   usefulness/coverage criterion before production promotion. Missing labels
   or an empty predicted-agent denominator cannot pass.

## Architecture and implementation decisions

Baseline Deslop: 12-module circular SCC, library width 28, tests width 46.
Separate read-side ADR, mechanisms and escalation state from mutation and
workflow orchestration. Extract declared-path rules, managed-write ledger
and cycle counters. Remove the lazy imports between escalation/evaluation
rather than hiding cycles. Preserve durable record and settings formats.
Group related modules into kernel, workflow, inference and commands, with
stable root domain/storage primitives. Recursively discover test files.
The first proposed directory layout failed coarse cycle and shallow-module
checks; it was rejected. The final layout has zero Deslop diagnostics and
the original 48 JavaScript/TypeScript test files remain discoverable.

Verified commits:
- fbabc8d5: discovery, split read/write ownership, runtime comparator.
- 7ca201c9: module and test organization, package/import updates.
- a3c3d001: occupied-port and stale-lock fixes, real-process restart tests.
- 811c6d06: CI matrix for Node 24/26 and packaging.

Tests: 657 passed/1 skipped for affected SCC, 266 passed after relocation,
9 Python tests passed, 18 runtime/protocol tests passed. The separate AST
import traversal included dynamic imports and found no file cycles before
relocation. Deslop after relocation and lifecycle fixes reports zero errors.
Packed and extracted both CLI entrypoints; help and versions succeed.
Red-to-green lifecycle tests reproduced competing spawn on broken HTTP,
age-only lock displacement of a live owner and lack of immediate dead-owner
recovery. Three real independent callers converged on one service and
restarted it after termination. The kernel transaction crash/replay regressions
passed. Full model OOM, missing-checkpoint, configuration-race and long-duration
production restart acceptance have not been reproduced.

A local pre-commit wrapper reported that lefthook was not installed; explicit
verification was run instead. GitHub Actions uses ordinary GitHub-hosted
unprivileged runners, because this public repo has no registered private runner.
No changes were made to workstation runner registration or repository protection.

## Evidence retention and release gate

Raw machine-local artifacts (retain for replay):
- /tmp/sudus-runtime-compare-kCBrmw (interrupted reproduction)
- /tmp/sudus-runtime-compare-GNxew5 (direct)
- /tmp/sudus-runtime-compare-ONv5NJ (router)
- /tmp/sudus-managed-router-UaIIe7/verify.log (actual Sudus measurement/sleep)
- /tmp/sudus-clef-eval-bP3KmZ and /tmp/sudus-kev-eval-iy5JwT
- /tmp/sudus-acyclic-regression.log, /tmp/sudus-relocation-regression.log,
  /tmp/sudus-python-relocation.log, /tmp/sudus-lock-red.log,
  /tmp/sudus-lock-green.log, /tmp/sudus-architecture-final.json
- /tmp/sudus-checkpoint-fingerprints.txt

The compact committed JSON evidence includes hashes of the original result
files; no private project contents, credentials, or model weights are included.
The current direct registry is preserved. Do not activate a new production
model or assert release acceptance until the unresolved identity, evaluation,
stress and integrated CI gates are satisfied. Independent verification,
final merge/push, rollback and worktree cleanup require their own evidence.
