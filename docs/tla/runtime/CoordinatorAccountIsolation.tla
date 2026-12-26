---- MODULE CoordinatorAccountIsolation ----
\* Formal isolation model for Coordinator account launch & runtime info (Issue #7260 PR 1):
\*   apps/server/src/index.ts
\*   apps/server/src/services/coordinator/coordinator-account.ts
\*   apps/server/src/services/coordinator/oar-coordinator-supervisor/session-lifecycle.ts
\*   apps/server/src/services/coordinator/oar-coordinator-supervisor/prompts.ts
\*   apps/server/src/services/coordinator/agent-settings-control-plane.ts
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "fallbackHostEnv"       missing isolated account dir silently falls back to {} host env
\*   "useServerDataDir"      Coordinator resolves accounts under dataDir (<CAIRN_HOME>/server) instead of homeDir
\*   "injectPromptIdentity"  mutable runtime/account identity is injected into the system prompt
\*   "firstVendor"           get_runtime_info reads the first vendor instead of the active harness vendor

CONSTANTS Mut

VARIABLES
  accountsRoot,
  accountKind,
  homeDirHasAccount,
  launchOutcome,
  promptHasRuntimeIdentity,
  runtimeInfoVendorMatch

vars == <<accountsRoot, accountKind, homeDirHasAccount, launchOutcome,
          promptHasRuntimeIdentity, runtimeInfoVendorMatch>>

Init ==
  /\ accountsRoot = (IF Mut = "useServerDataDir" THEN "serverDataDir" ELSE "homeDir")
  /\ accountKind \in {"isolated", "hostLogin"}
  /\ homeDirHasAccount \in BOOLEAN
  /\ launchOutcome = "idle"
  /\ promptHasRuntimeIdentity = (Mut = "injectPromptIdentity")
  /\ runtimeInfoVendorMatch = (Mut /= "firstVendor")

DirExistsAtRoot ==
  accountsRoot = "homeDir" /\ homeDirHasAccount

LaunchCoordinator ==
  /\ launchOutcome = "idle"
  /\ IF accountKind = "hostLogin"
       THEN launchOutcome' = "launched_host_explicit"
       ELSE IF DirExistsAtRoot
              THEN launchOutcome' = "launched_isolated"
              ELSE launchOutcome' = (IF Mut = "fallbackHostEnv"
                                       THEN "launched_host_fallback"
                                       ELSE "refused")
  /\ UNCHANGED <<accountsRoot, accountKind, homeDirHasAccount,
                 promptHasRuntimeIdentity, runtimeInfoVendorMatch>>

Next ==
  LaunchCoordinator

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ accountsRoot \in {"homeDir", "serverDataDir"}
  /\ accountKind \in {"isolated", "hostLogin"}
  /\ homeDirHasAccount \in BOOLEAN
  /\ launchOutcome \in {"idle", "launched_isolated", "launched_host_explicit",
                        "launched_host_fallback", "refused"}
  /\ promptHasRuntimeIdentity \in BOOLEAN
  /\ runtimeInfoVendorMatch \in BOOLEAN

IsolatedNeverFallsBackToHostEnv ==
  accountKind = "isolated" => launchOutcome /= "launched_host_fallback"

IsolatedUsesHomeDirAccounts ==
  (accountKind = "isolated" /\ homeDirHasAccount /\ launchOutcome /= "idle") =>
    (accountsRoot = "homeDir" /\ launchOutcome = "launched_isolated")

StablePromptPrefix ==
  ~promptHasRuntimeIdentity

RuntimeInfoMatchesActiveVendor ==
  runtimeInfoVendorMatch

====
