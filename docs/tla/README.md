# TLA+ models

All TLA+ specifications and TLC configurations live under this directory:

- `runtime/` — lifecycle and scoping models checked alongside runtime tests (`AccountImportPresence`, `AccountStoreIsolation`, `AgentBrowserProvisioning`, `BootstrapSnapshotRefresh`, `BrowserActivityLifecycle`, `CoordinatorAccountIsolation`, `CoordinatorInterruptCoalesce`, `CoordinatorModelSwitch`, `CoordinatorSignInWait`, `DesktopCuaLifecycle`, `LinuxDesktopInstall`, `ManualShellPtyLifecycle`, `OarFollowupLifecycle`, `PassiveQuotaRefresh`, `ProjectWorktreePlacement`, `SettingsControlPlane`, `StepGitKeyScope`, `TaskAppLifecycle`). `AccountImportPresence`, `AccountStoreIsolation`, `BootstrapSnapshotRefresh`, `CoordinatorAccountIsolation`, `CoordinatorInterruptCoalesce`, `CoordinatorModelSwitch`, `CoordinatorSignInWait`, `PassiveQuotaRefresh`, `SettingsControlPlane`, and `TaskAppLifecycle` carry negative controls as `Mut` values listed in their headers: check each with a cfg that sets `Mut` and names only the invariant it targets, and expect TLC to report that invariant violated.
- `merge-gate/` — historical local landing and verdict gate models (`MergeGate`, `LocalLanding`, `RepeatedVerdict`, `ReviewHeadCausality`), `coverage.json`, and `expected.txt`.
- `step-claim/` — historical step claim, lease, heartbeat, and stop-on-close model (`StepClaim`), `coverage.json`, and `expected.txt`.
