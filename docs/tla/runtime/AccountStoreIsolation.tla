---- MODULE AccountStoreIsolation ----
\* Formal isolation model for Paseo-style CLI account stores (PR #7200):
\*   packages/oar-runtime/src/account-env.ts
\*   apps/daemon/src/runtime/oar/runner-accounts/host-login.ts
\*   apps/daemon/src/runtime/oar/runner-accounts.ts
\*
\* Models a multi-account vendor (e.g. claude, codex, antigravity).
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "fallbackHostEnv"        failed isolated env resolution falls back to {} host env
\*   "linkHostConversations"  antigravity links ~/.gemini/antigravity-cli/conversations
\*   "logoutHostOnRemove"     removing a system=TRUE entry logs out host CLI without everywhere=TRUE
\*   "adoptCopyOnMigrate"     migration adopts an isolated copy into system=TRUE and deletes its dir

CONSTANTS Mut

VARIABLES
  present,
  isSystem,
  storeState,
  convLink,
  envResult,
  hostSignedIn,
  removedEverywhere,
  migrated,
  adoptedFromCopy

vars == <<present, isSystem, storeState, convLink, envResult, hostSignedIn,
          removedEverywhere, migrated, adoptedFromCopy>>

Init ==
  /\ present = TRUE
  /\ isSystem \in BOOLEAN
  /\ storeState = (IF isSystem THEN "none" ELSE "dir0700")
  /\ convLink = "none"
  /\ envResult = "unset"
  /\ hostSignedIn = TRUE
  /\ removedEverywhere = FALSE
  /\ migrated = FALSE
  /\ adoptedFromCopy = FALSE

ResolveIsolatedEnvOk ==
  /\ present
  /\ ~isSystem
  /\ storeState' = (IF Mut = "worldReadableDir" THEN "dir0755" ELSE "dir0700")
  /\ convLink' = (IF Mut = "linkHostConversations" THEN "host_gemini" ELSE "cairn_shared")
  /\ envResult' = "isolated"
  /\ UNCHANGED <<present, isSystem, hostSignedIn, removedEverywhere, migrated, adoptedFromCopy>>

ResolveIsolatedEnvFail ==
  /\ present
  /\ ~isSystem
  /\ envResult' = (IF Mut = "fallbackHostEnv" THEN "host_empty" ELSE "refused")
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
  /\ UNCHANGED <<present, envResult, hostSignedIn, removedEverywhere>>

RemoveAccount(everywhere) ==
  /\ present
  /\ present' = FALSE
  /\ removedEverywhere' = everywhere
  /\ storeState' = "none"
  /\ convLink' = "none"
  /\ envResult' = "unset"
  /\ hostSignedIn' =
       IF everywhere \/ (Mut = "logoutHostOnRemove" /\ isSystem)
         THEN FALSE
         ELSE hostSignedIn
  /\ UNCHANGED <<isSystem, migrated, adoptedFromCopy>>

Next ==
  \/ ResolveIsolatedEnvOk
  \/ ResolveIsolatedEnvFail
  \/ MigrateCopies
  \/ \E everywhere \in BOOLEAN : RemoveAccount(everywhere)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ present \in BOOLEAN
  /\ isSystem \in BOOLEAN
  /\ storeState \in {"none", "dir0700", "dir0755"}
  /\ convLink \in {"none", "cairn_shared", "host_gemini"}
  /\ envResult \in {"unset", "isolated", "host_empty", "refused"}
  /\ hostSignedIn \in BOOLEAN
  /\ removedEverywhere \in BOOLEAN
  /\ migrated \in BOOLEAN
  /\ adoptedFromCopy \in BOOLEAN

IsolatedDirIs0700 ==
  (present /\ ~isSystem /\ envResult = "isolated") => storeState = "dir0700"

IsolatedNeverFallsBackToHostEnv ==
  envResult # "host_empty"

AntigravityNeverLinksHostConversations ==
  convLink # "host_gemini"

RemoveKeepsHostLoginUnlessEverywhere ==
  (~present /\ ~removedEverywhere) => hostSignedIn

MigrationNeverAdoptsIsolatedCopy ==
  ~adoptedFromCopy
====
