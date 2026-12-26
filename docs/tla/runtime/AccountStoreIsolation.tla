---- MODULE AccountStoreIsolation ----
\* Formal isolation model for Paseo-style CLI account stores (PR #7200)
\* and Server Coordinator account env resolution (PR 1 of #7260):
\*   packages/oar-runtime/src/account-env.ts
\*   apps/daemon/src/runtime/oar/runner-accounts/host-login.ts
\*   apps/daemon/src/runtime/oar/runner-accounts.ts
\*   apps/server/src/services/coordinator/coordinator-account.ts
\*
\* Models a multi-account vendor (e.g. claude, codex, antigravity).
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "fallbackHostEnv"        failed isolated env resolution falls back to {} host env
\*   "linkHostConversations"  antigravity links ~/.gemini/antigravity-cli/conversations
\*   "logoutHostOnRemove"     removing a system=TRUE entry logs out host CLI without everywhere=TRUE
\*   "adoptCopyOnMigrate"     migration adopts an isolated copy into system=TRUE and deletes its dir
\*   "coordinatorUsesDataDir" coordinator resolves accounts under dataDir (homeDir/server) and falls back to {}

CONSTANTS Mut

VARIABLES
  present,
  isSystem,
  storeState,
  convLink,
  envResult,
  coordEnvRoot,
  hostSignedIn,
  removedEverywhere,
  migrated,
  adoptedFromCopy

vars == <<present, isSystem, storeState, convLink, envResult, coordEnvRoot,
          hostSignedIn, removedEverywhere, migrated, adoptedFromCopy>>

Init ==
  /\ present = TRUE
  /\ isSystem \in BOOLEAN
  /\ storeState = (IF isSystem THEN "none" ELSE "dir0700")
  /\ convLink = "none"
  /\ envResult = "unset"
  /\ coordEnvRoot = "unset"
  /\ hostSignedIn = TRUE
  /\ removedEverywhere = FALSE
  /\ migrated = FALSE
  /\ adoptedFromCopy = FALSE

ResolveIsolatedEnvOk ==
  /\ present
  /\ ~isSystem
  /\ storeState' = "dir0700"
  /\ convLink' = (IF Mut = "linkHostConversations" THEN "host_gemini" ELSE "cairn_shared")
  /\ envResult' = "isolated"
  /\ UNCHANGED <<present, isSystem, coordEnvRoot, hostSignedIn, removedEverywhere,
                 migrated, adoptedFromCopy>>

ResolveIsolatedEnvFail ==
  /\ present
  /\ ~isSystem
  /\ envResult' = (IF Mut = "fallbackHostEnv" THEN "host_empty" ELSE "refused")
  /\ UNCHANGED <<present, isSystem, storeState, convLink, coordEnvRoot, hostSignedIn,
                 removedEverywhere, migrated, adoptedFromCopy>>

ResolveCoordinatorEnv(dirExists) ==
  /\ present
  /\ IF isSystem
       THEN /\ envResult' = "host_login_empty"
            /\ coordEnvRoot' = "unset"
       ELSE IF Mut = "coordinatorUsesDataDir"
              THEN /\ coordEnvRoot' = "data_dir"
                   /\ envResult' = "host_empty"
              ELSE IF dirExists
                     THEN /\ coordEnvRoot' = "home_dir"
                          /\ envResult' = "isolated"
                     ELSE /\ coordEnvRoot' = "home_dir"
                          /\ envResult' = "refused"
  /\ UNCHANGED <<present, isSystem, storeState, convLink, hostSignedIn,
                 removedEverywhere, migrated, adoptedFromCopy>>

MigrateCopies ==
  /\ present
  /\ ~migrated
  /\ migrated' = TRUE
  /\ IF isSystem
       THEN /\ storeState' = "none"
            /\ UNCHANGED <<isSystem, convLink, adoptedFromCopy>>
       ELSE IF Mut = "adoptCopyOnMigrate"
              THEN /\ isSystem' = TRUE
                   /\ storeState' = "none"
                   /\ convLink' = "none"
                   /\ adoptedFromCopy' = TRUE
              ELSE UNCHANGED <<isSystem, storeState, convLink, adoptedFromCopy>>
  /\ UNCHANGED <<present, envResult, coordEnvRoot, hostSignedIn, removedEverywhere>>

RemoveAccount(everywhere) ==
  /\ present
  /\ present' = FALSE
  /\ removedEverywhere' = everywhere
  /\ storeState' = "none"
  /\ convLink' = "none"
  /\ envResult' = "unset"
  /\ coordEnvRoot' = "unset"
  /\ hostSignedIn' =
       IF everywhere \/ (Mut = "logoutHostOnRemove" /\ isSystem)
         THEN FALSE
         ELSE hostSignedIn
  /\ UNCHANGED <<isSystem, migrated, adoptedFromCopy>>

Next ==
  \/ ResolveIsolatedEnvOk
  \/ ResolveIsolatedEnvFail
  \/ \E dirExists \in BOOLEAN : ResolveCoordinatorEnv(dirExists)
  \/ MigrateCopies
  \/ \E everywhere \in BOOLEAN : RemoveAccount(everywhere)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ present \in BOOLEAN
  /\ isSystem \in BOOLEAN
  /\ storeState \in {"none", "dir0700"}
  /\ convLink \in {"none", "cairn_shared", "host_gemini"}
  /\ envResult \in {"unset", "isolated", "host_login_empty", "host_empty", "refused"}
  /\ coordEnvRoot \in {"unset", "home_dir", "data_dir"}
  /\ hostSignedIn \in BOOLEAN
  /\ removedEverywhere \in BOOLEAN
  /\ migrated \in BOOLEAN
  /\ adoptedFromCopy \in BOOLEAN

IsolatedDirIs0700 ==
  (present /\ ~isSystem /\ envResult = "isolated") => storeState = "dir0700"

IsolatedNeverFallsBackToHostEnv ==
  envResult # "host_empty"

HostLoginEnvOnlyForSystem ==
  (envResult = "host_login_empty") => isSystem

CoordinatorUsesHomeDir ==
  coordEnvRoot # "data_dir"

AntigravityNeverLinksHostConversations ==
  convLink # "host_gemini"

RemoveKeepsHostLoginUnlessEverywhere ==
  (~present /\ ~removedEverywhere) => hostSignedIn

MigrationNeverAdoptsIsolatedCopy ==
  ~adoptedFromCopy
====
