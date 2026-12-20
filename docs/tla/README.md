# TLA+ models

All TLA+ specifications and TLC configurations live under this directory:

- `runtime/` — lifecycle and scoping models checked alongside runtime tests (`AgentBrowserProvisioning`, `BrowserActivityLifecycle`, `CoordinatorSignInWait`, `DesktopCuaLifecycle`, `LinuxDesktopInstall`, `ManualShellPtyLifecycle`, `OarFollowupLifecycle`, `ProjectWorktreePlacement`, `StepGitKeyScope`). `CoordinatorSignInWait` carries its negative controls as `Mut` values listed in its header: check each with a cfg that sets `Mut` and names only the invariant it targets, and expect TLC to report that invariant violated.
- `merge-gate/` — historical local landing and verdict gate models (`MergeGate`, `LocalLanding`, `RepeatedVerdict`, `ReviewHeadCausality`), `coverage.json`, and `expected.txt`; runner lives in `.agents/skills/verify-merge-gate/scripts/run.sh`.
- `step-claim/` — historical step claim, lease, heartbeat, and stop-on-close model (`StepClaim`), `coverage.json`, and `expected.txt`; runner lives in `.agents/skills/verify-step-claim/scripts/run.sh`.
