# Night Shift morning report: 2026-12-22

Run window: 2026-12-22T17:25:00.384Z to 2026-12-23T05:21:14.586Z

## Summary

- Work items: 5 (6 Tirion attempt(s))
- **Waiting for your approval: 3** pull request(s) passed every check and the SonarQube Cloud gate
- Needs a human decision: 2
- Failed: 0 · Rejected by Gatekeeper: 0 · Not finished: 0
- Process starts: 4 (3 resumed from disk, 1 after a crash)

## Pending human approvals

These PRs are ready for review. Nothing was merged: merging is your approval.

| PR | Rule | File | Issues | Attempts | Gate |
| --- | --- | --- | --- | --- | --- |
| [#1](https://github.com/23Jaideep/clearAir/pull/1) | typescript:S6845 | frontend/src/components/ComparisonChart.tsx | AaKekl4LEsOMldj6z_xu | 2 | passed |
| [#2](https://github.com/23Jaideep/clearAir/pull/2) | typescript:S6845 | frontend/src/components/ForecastChart.tsx | AaKekl4KEsOMldj6z_xt | 1 | passed |
| [#3](https://github.com/23Jaideep/clearAir/pull/3) | typescript:S6848 | frontend/src/components/StationHistory.tsx | AaKekl3yEsOMldj6z_xr | 1 | passed |

## Needs a human decision

| Item | Rule | File | PR | Why |
| --- | --- | --- | --- | --- |
| item-f3ddc7453c | typescript:S6845 | frontend/src/components/StationHistory.tsx | no PR | The change introduces new `aria-` attributes without a clear purpose or necessity for the functionality. |
| item-9b30c10e39 | typescript:S8786 | frontend/src/api.ts | no PR | The verification indicates that there is no commit on the branch. A human decision is needed to proceed with the review. |

## Failures

_None._

## Not finished

_None._

## Skipped by Scout

| Candidate | Reason |
| --- | --- |
| item-9b30c10e39 | The rule keeps failing, and fixing it might require design decisions or touching public APIs. |

## Reliability evidence

| # | PID | Started | Ended | End reason | Resumed | Log |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 24552 | 2026-12-22T17:25:00.384Z | 2026-12-22T17:39:13.088Z | idle | no | 2026-12-22T17-24-58-303Z.log |
| 2 | 3480 | 2026-12-22T17:45:13.499Z | (killed, no clean stop) | crash | yes | 2026-12-22T17-45-11-232Z.log |
| 3 | 22104 | 2026-12-22T17:56:10.795Z | 2026-12-22T23:56:08.334Z | deadline | yes | 2026-12-22T17-56-08-320Z.log |
| 4 | 18904 | 2026-12-23T00:00:11.806Z | 2026-12-23T05:21:14.586Z | deadline | yes | 2026-12-23T00-00-09-301Z.log |
