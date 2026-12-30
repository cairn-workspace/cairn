---- MODULE DoubaoWebQuotaLogin ----
\* Formal model of Doubao web-quota QR login and per-account session files:
\*   apps/daemon/src/runtime/oar/runner-accounts/doubao-web-login.ts
\*   packages/oar-runtime/src/doubao-usage.ts (startDoubaoWebQrLogin / writeDoubaoWebSession)
\*   apps/daemon/src/runtime/oar/runner-accounts.ts (accountCliEnv DOUBAO_WEB_SESSION_FILE)
\*
\* Scope: two sibling Doubao accounts ("a1", "a2") share a runner; two login tokens
\* ("t1", "t2") can start, show QR, confirm (atomic session write), fail, or be cancelled.
\*
\* Mut selects "none" (baseline) or one negative control per variant .cfg:
\*   "allowConcurrent"       starts a second web login without cancelling the active one
\*   "completeBeforeWrite"   emits completed before writing the session cookie file
\*   "cancelClobbersSession" overwrites session state on cancel instead of preserving it
\*   "sharedSessionPath"     writes session ownership across all accounts (shared path bug)

EXTENDS Naturals, FiniteSets

CONSTANTS Mut

Tokens == {"t1", "t2"}
Accounts == {"a1", "a2"}
Phases == {"idle", "qrShown", "done"}
UiStates == {"idle", "scan", "completed", "failed", "cancelled"}
CookieVals == {"none", "oldValid", "fresh", "partial"}
OwnerVals == {"none", "a1", "a2"}

VARIABLES active, phase, ui, cookieVal, cookieOwner, preAttemptCookie, target

vars == <<active, phase, ui, cookieVal, cookieOwner, preAttemptCookie, target>>

Init ==
  /\ active = {}
  /\ phase = [t \in Tokens |-> "idle"]
  /\ ui = [a \in Accounts |-> "idle"]
  /\ cookieVal \in [Accounts -> {"none", "oldValid"}]
  /\ cookieOwner = [a \in Accounts |-> "none"]
  /\ preAttemptCookie = cookieVal
  /\ target \in [Tokens -> Accounts]

Start(t) ==
  /\ t \notin active
  /\ phase[t] # "done"
  /\ Cardinality(active) < (IF Mut = "allowConcurrent" THEN 2 ELSE 1)
  /\ LET others == active \ {t}
         nextUi == [a \in Accounts |->
                    IF Mut # "allowConcurrent" /\ (\E o \in others : target[o] = a)
                       THEN "cancelled"
                       ELSE IF target[t] = a THEN "scan" ELSE ui[a]]
     IN
       /\ active' = (IF Mut = "allowConcurrent" THEN active \cup {t} ELSE {t})
       /\ ui' = nextUi
       /\ preAttemptCookie' = [preAttemptCookie EXCEPT ![target[t]] = cookieVal[target[t]]]
       /\ phase' = [p \in Tokens |->
                      IF p = t THEN "qrShown"
                      ELSE IF Mut # "allowConcurrent" /\ p \in active THEN "done"
                      ELSE phase[p]]
       /\ UNCHANGED <<cookieVal, cookieOwner, target>>

ConfirmScan(t) ==
  /\ t \in active
  /\ phase[t] = "qrShown"
  /\ LET tgt == target[t]
     IN
       /\ cookieVal' = IF Mut = "completeBeforeWrite"
                       THEN cookieVal
                       ELSE IF Mut = "sharedSessionPath"
                            THEN [a \in Accounts |-> "fresh"]
                            ELSE [cookieVal EXCEPT ![tgt] = "fresh"]
       /\ cookieOwner' = IF Mut = "completeBeforeWrite"
                         THEN cookieOwner
                         ELSE IF Mut = "sharedSessionPath"
                              THEN [a \in Accounts |-> tgt]
                              ELSE [cookieOwner EXCEPT ![tgt] = tgt]
       /\ ui' = [ui EXCEPT ![tgt] = "completed"]
  /\ active' = active \ {t}
  /\ phase' = [phase EXCEPT ![t] = "done"]
  /\ UNCHANGED <<preAttemptCookie, target>>

ExpireOrFail(t) ==
  /\ t \in active
  /\ phase[t] = "qrShown"
  /\ active' = active \ {t}
  /\ phase' = [phase EXCEPT ![t] = "done"]
  /\ ui' = [ui EXCEPT ![target[t]] = "failed"]
  /\ UNCHANGED <<cookieVal, cookieOwner, preAttemptCookie, target>>

Cancel(t) ==
  /\ t \in active
  /\ active' = active \ {t}
  /\ phase' = [phase EXCEPT ![t] = "done"]
  /\ ui' = [ui EXCEPT ![target[t]] = "cancelled"]
  /\ cookieVal' = IF Mut = "cancelClobbersSession"
                  THEN [cookieVal EXCEPT ![target[t]] = "partial"]
                  ELSE cookieVal
  /\ cookieOwner' = IF Mut = "cancelClobbersSession"
                    THEN [cookieOwner EXCEPT ![target[t]] = "none"]
                    ELSE cookieOwner
  /\ UNCHANGED <<preAttemptCookie, target>>

Next ==
  \/ \E t \in Tokens : Start(t)
  \/ \E t \in Tokens : ConfirmScan(t)
  \/ \E t \in Tokens : ExpireOrFail(t)
  \/ \E t \in Tokens : Cancel(t)

Spec == Init /\ [][Next]_vars

InvTypeOK ==
  /\ active \subseteq Tokens
  /\ phase \in [Tokens -> Phases]
  /\ ui \in [Accounts -> UiStates]
  /\ cookieVal \in [Accounts -> CookieVals]
  /\ cookieOwner \in [Accounts -> OwnerVals]

InvSingleActiveWebLogin == Cardinality(active) <= 1

InvCompletedHasFreshSession ==
  \A a \in Accounts : ui[a] = "completed" => (cookieVal[a] = "fresh" /\ cookieOwner[a] = a)

InvCancelOrFailPreservesCookie ==
  \A a \in Accounts :
    ui[a] \in {"cancelled", "failed"} => (cookieVal[a] = preAttemptCookie[a] /\ cookieVal[a] # "partial")

InvSessionOwnerMatchesAccount ==
  \A a \in Accounts : cookieOwner[a] \in {"none", a}

======================================================================
