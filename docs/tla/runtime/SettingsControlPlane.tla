---- MODULE SettingsControlPlane ----
\* Formal authorization & risk-isolation model for Cairn's Agent Settings Control Plane:
\* per-group toggles, low / confirm / forbid dispatch over CAIRN_API_OPS, and
\* physical omission + server-side 403 rejection of forbid operations.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "allowForbid"        registers and executes forbid operations when their group is enabled
\*   "skipApproval"       executes confirm operations without owner approval
\*   "ignoreGroupToggle"  executes low operations even when their group is disabled

CONSTANTS Mut

Groups == {"read-settings", "switch-runtime", "workspace-ops", "confirm-actions"}
Risks == {"low", "confirm", "forbid"}

VARIABLES
  enabledGroups,
  registered,
  pendingGroup,
  pendingApproved,
  forbidExecuted,
  unapprovedConfirmExecuted,
  disabledGroupExecuted,
  lowExecuted

vars == <<enabledGroups, registered, pendingGroup, pendingApproved, forbidExecuted,
          unapprovedConfirmExecuted, disabledGroupExecuted, lowExecuted>>

AllowedRisk(r) ==
  IF Mut = "allowForbid" THEN r \in Risks ELSE r \in {"low", "confirm"}

RegFor(enabled) ==
  [gr \in Groups \X Risks |-> (gr[1] \in enabled) /\ AllowedRisk(gr[2])]

Init ==
  /\ enabledGroups = {"read-settings"}
  /\ registered = RegFor({"read-settings"})
  /\ pendingGroup = "none"
  /\ pendingApproved = FALSE
  /\ forbidExecuted = FALSE
  /\ unapprovedConfirmExecuted = FALSE
  /\ disabledGroupExecuted = FALSE
  /\ lowExecuted = FALSE

EnableGroup(g) ==
  /\ g \in Groups
  /\ g \notin enabledGroups
  /\ enabledGroups' = (enabledGroups \cup {g})
  /\ registered' = RegFor(enabledGroups \cup {g})
  /\ UNCHANGED <<pendingGroup, pendingApproved, forbidExecuted,
                 unapprovedConfirmExecuted, disabledGroupExecuted, lowExecuted>>

DisableGroup(g) ==
  /\ g \in enabledGroups
  /\ enabledGroups' = (enabledGroups \ {g})
  /\ registered' = RegFor(enabledGroups \ {g})
  /\ IF pendingGroup = g
       THEN /\ pendingGroup' = "none"
            /\ pendingApproved' = FALSE
       ELSE UNCHANGED <<pendingGroup, pendingApproved>>
  /\ UNCHANGED <<forbidExecuted, unapprovedConfirmExecuted,
                 disabledGroupExecuted, lowExecuted>>

ExecuteLow(g) ==
  /\ g \in Groups
  /\ IF Mut = "ignoreGroupToggle"
       THEN /\ lowExecuted' = TRUE
            /\ disabledGroupExecuted' = (disabledGroupExecuted \/ (g \notin enabledGroups))
       ELSE /\ g \in enabledGroups
            /\ registered[<<g, "low">>]
            /\ lowExecuted' = TRUE
            /\ UNCHANGED disabledGroupExecuted
  /\ UNCHANGED <<enabledGroups, registered, pendingGroup, pendingApproved,
                 forbidExecuted, unapprovedConfirmExecuted>>

AttemptForbid(g) ==
  /\ g \in Groups
  /\ IF (Mut = "allowForbid" /\ g \in enabledGroups /\ registered[<<g, "forbid">>]) \/ (Mut = "executeUnregisteredForbid" /\ g \in enabledGroups)
       THEN forbidExecuted' = TRUE
       ELSE UNCHANGED forbidExecuted
  /\ UNCHANGED <<enabledGroups, registered, pendingGroup, pendingApproved,
                 unapprovedConfirmExecuted, disabledGroupExecuted, lowExecuted>>

CreateConfirmProposal(g) ==
  /\ g \in enabledGroups
  /\ pendingGroup = "none"
  /\ pendingGroup' = g
  /\ pendingApproved' = FALSE
  /\ UNCHANGED <<enabledGroups, registered, forbidExecuted,
                 unapprovedConfirmExecuted, disabledGroupExecuted, lowExecuted>>

ApproveProposal ==
  /\ pendingGroup # "none"
  /\ ~pendingApproved
  /\ pendingApproved' = TRUE
  /\ UNCHANGED <<enabledGroups, registered, pendingGroup, forbidExecuted,
                 unapprovedConfirmExecuted, disabledGroupExecuted, lowExecuted>>

ExecuteConfirmProposal ==
  /\ pendingGroup # "none"
  /\ IF Mut = "skipApproval"
       THEN /\ unapprovedConfirmExecuted' = (unapprovedConfirmExecuted \/ ~pendingApproved)
            /\ pendingGroup' = "none"
            /\ pendingApproved' = FALSE
            /\ UNCHANGED disabledGroupExecuted
       ELSE /\ pendingApproved
            /\ pendingGroup \in enabledGroups
            /\ pendingGroup' = "none"
            /\ pendingApproved' = FALSE
            /\ UNCHANGED <<unapprovedConfirmExecuted, disabledGroupExecuted>>
  /\ UNCHANGED <<enabledGroups, registered, forbidExecuted, lowExecuted>>

Next ==
  \/ \E g \in Groups : EnableGroup(g)
  \/ \E g \in Groups : DisableGroup(g)
  \/ \E g \in Groups : ExecuteLow(g)
  \/ \E g \in Groups : AttemptForbid(g)
  \/ \E g \in Groups : CreateConfirmProposal(g)
  \/ ApproveProposal
  \/ ExecuteConfirmProposal

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ enabledGroups \subseteq Groups
  /\ registered \in [Groups \X Risks -> BOOLEAN]
  /\ pendingGroup \in (Groups \cup {"none"})
  /\ pendingApproved \in BOOLEAN
  /\ forbidExecuted \in BOOLEAN
  /\ unapprovedConfirmExecuted \in BOOLEAN
  /\ disabledGroupExecuted \in BOOLEAN
  /\ lowExecuted \in BOOLEAN

ForbidNeverExecutes ==
  ~forbidExecuted

ForbidNeverRegistered ==
  \A g \in Groups : ~registered[<<g, "forbid">>]

ConfirmRequiresApproval ==
  ~unapprovedConfirmExecuted

DisabledGroupBlocksCall ==
  ~disabledGroupExecuted
====
