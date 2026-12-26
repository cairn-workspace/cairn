---- MODULE ConversationAccountChoice ----
\* Each conversation and task owns its account choice (Issue #7315 PR 3):
\*   apps/server/src/services/machines/runner-account-eligibility.ts
\*   apps/server/src/services/coordinator/coordinator-account.ts
\*   apps/server/src/services/coordinator/coordinator-account-switch.ts
\*   apps/server/src/services/providers/account-switch-effects.ts
\*
\* `active` is the account the owner picked for the whole computer. `bound` is the account
\* a conversation keeps between turns; `turnAcct` is the one its running turn was opened on.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "globalFlip"     running out of quota in one conversation rewrites `active`
\*   "followActive"   a turn starts on `active` even though the bound account still has quota
\*   "blindSticky"    a turn starts on the bound account without checking quota for its model
\*   "rebindMidTurn"  the owner's pick moves a turn that is already running

EXTENDS FiniteSets

CONSTANTS Mut, Conversations, Accounts, Groups

VARIABLES group, active, ownerPick, bound, turnAcct, hasQuota,
          movedWhileUsable, launchedExhausted, movedMidTurn

vars == <<group, active, ownerPick, bound, turnAcct, hasQuota,
          movedWhileUsable, launchedExhausted, movedMidTurn>>

NoAccount == "none"

Usable(a, g) == a \in Accounts /\ hasQuota[a][g]

Init ==
  /\ group \in [Conversations -> Groups]
  /\ active \in Accounts
  /\ ownerPick = active
  /\ bound = [c \in Conversations |-> NoAccount]
  /\ turnAcct = [c \in Conversations |-> NoAccount]
  /\ hasQuota = [a \in Accounts |-> [g \in Groups |-> TRUE]]
  /\ movedWhileUsable = FALSE
  /\ launchedExhausted = FALSE
  /\ movedMidTurn = FALSE

Choices(c) ==
  LET g == group[c]
      usable == {a \in Accounts : Usable(a, g)}
  IN IF Mut = "blindSticky" /\ bound[c] /= NoAccount THEN {bound[c]}
     ELSE IF Mut = "followActive" /\ Usable(active, g) THEN {active}
     ELSE IF Usable(bound[c], g) THEN {bound[c]}
     ELSE IF Usable(active, g) THEN {active}
     ELSE usable

StartTurn(c) ==
  /\ turnAcct[c] = NoAccount
  /\ \E a \in Choices(c) :
       /\ turnAcct' = [turnAcct EXCEPT ![c] = a]
       /\ bound' = [bound EXCEPT ![c] = a]
       /\ movedWhileUsable' = (movedWhileUsable \/ (Usable(bound[c], group[c]) /\ a /= bound[c]))
       /\ launchedExhausted' = (launchedExhausted \/ ~Usable(a, group[c]))
  /\ UNCHANGED <<group, active, ownerPick, hasQuota, movedMidTurn>>

EndTurn(c) ==
  /\ turnAcct[c] /= NoAccount
  /\ turnAcct' = [turnAcct EXCEPT ![c] = NoAccount]
  /\ UNCHANGED <<group, active, ownerPick, bound, hasQuota,
                 movedWhileUsable, launchedExhausted, movedMidTurn>>

QuotaFails(c) ==
  LET a == turnAcct[c]
      g == group[c]
      rest == {b \in Accounts \ {a} : Usable(b, g)}
  IN /\ a /= NoAccount
     /\ hasQuota' = [hasQuota EXCEPT ![a][g] = FALSE]
     /\ IF rest = {}
          THEN /\ turnAcct' = [turnAcct EXCEPT ![c] = NoAccount]
               /\ UNCHANGED <<bound, active>>
          ELSE \E b \in rest :
                 /\ turnAcct' = [turnAcct EXCEPT ![c] = b]
                 /\ bound' = [bound EXCEPT ![c] = b]
                 /\ active' = (IF Mut = "globalFlip" THEN b ELSE active)
     /\ UNCHANGED <<group, ownerPick, movedWhileUsable, launchedExhausted, movedMidTurn>>

QuotaResets(a, g) ==
  /\ ~hasQuota[a][g]
  /\ hasQuota' = [hasQuota EXCEPT ![a][g] = TRUE]
  /\ UNCHANGED <<group, active, ownerPick, bound, turnAcct,
                 movedWhileUsable, launchedExhausted, movedMidTurn>>

OwnerPicks(a) ==
  /\ active' = a
  /\ ownerPick' = a
  /\ bound' = [c \in Conversations |-> IF bound[c] = NoAccount THEN NoAccount ELSE a]
  /\ turnAcct' = (IF Mut = "rebindMidTurn"
                    THEN [c \in Conversations |-> IF turnAcct[c] = NoAccount THEN NoAccount ELSE a]
                    ELSE turnAcct)
  /\ movedMidTurn' = (movedMidTurn \/ turnAcct' /= turnAcct)
  /\ UNCHANGED <<group, hasQuota, movedWhileUsable, launchedExhausted>>

Next ==
  \/ \E c \in Conversations : StartTurn(c) \/ EndTurn(c) \/ QuotaFails(c)
  \/ \E a \in Accounts : OwnerPicks(a) \/ \E g \in Groups : QuotaResets(a, g)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ active \in Accounts
  /\ bound \in [Conversations -> Accounts \cup {NoAccount}]
  /\ turnAcct \in [Conversations -> Accounts \cup {NoAccount}]

OnlyTheOwnerChangesActive == active = ownerPick
StaysWhileUsable == ~movedWhileUsable
NeverStartsExhausted == ~launchedExhausted
OwnerPickWaitsForTheTurn == ~movedMidTurn

====
