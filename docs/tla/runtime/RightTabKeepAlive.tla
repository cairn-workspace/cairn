---- MODULE RightTabKeepAlive ----
\* Right-panel keep-alive visited tab set lifecycle across multiple sibling tabs
\* ("t1", "t2", "chooser"):
\* - Closing or pruning a tab removes it from visited so hidden views unmount cleanly.
\* - Replacing a "chooser" (new-tab) entry forgets the chooser ID before adding its replacement.
\* - Opening the panel marks the active tab visited so switching away keeps it mounted.
\* - When no tabs remain, visited is empty, active is "none", and panelOpen is FALSE.
\*
\* Mut selects the implementation ("none") or a negative control:
\*   "keepVisitedOnClose"              closing a tab leaves its ID in visited (breaks VisitedSubsetOfTabs / EmptyTabsClearsVisited)
\*   "forgetActiveOnToggleOpen"        toggling panel open omits marking active visited (breaks ActiveVisitedWhenOpen)
\*   "keepChooserOnReplace"            replacing chooser keeps "chooser" in visited (breaks VisitedSubsetOfTabs)
\*   "staleVisitedOnWorkspaceReset"    workspace switch leaves dropped tab IDs in active/visited (breaks VisitedSubsetOfTabs / ActiveValid)

CONSTANT Mut

TabIds == {"t1", "t2", "chooser"}

VARIABLES
  tabs,
  active,
  visited,
  panelOpen

vars == <<tabs, active, visited, panelOpen>>

TypeOK ==
  /\ tabs \subseteq TabIds
  /\ active \in TabIds \cup {"none"}
  /\ visited \subseteq TabIds
  /\ panelOpen \in BOOLEAN

VisitedSubsetOfTabs ==
  visited \subseteq tabs

ActiveVisitedWhenOpen ==
  (panelOpen /\ active # "none") => (active \in visited)

EmptyTabsClearsVisited ==
  tabs = {} => (visited = {} /\ active = "none" /\ ~panelOpen)

ActiveValid ==
  active = "none" \/ active \in tabs

Init ==
  /\ tabs = {"t1"}
  /\ active = "t1"
  /\ visited = {}
  /\ panelOpen = FALSE

TogglePanel ==
  IF panelOpen
    THEN /\ panelOpen' = FALSE
         /\ UNCHANGED <<tabs, active, visited>>
    ELSE IF tabs # {}
           THEN /\ panelOpen' = TRUE
                /\ visited' = IF Mut = "forgetActiveOnToggleOpen"
                                THEN visited
                                ELSE visited \cup {active}
                /\ UNCHANGED <<tabs, active>>
           ELSE /\ tabs' = {"t1"}
                /\ active' = "t1"
                /\ panelOpen' = TRUE
                /\ visited' = IF Mut = "forgetActiveOnToggleOpen"
                                THEN visited
                                ELSE visited \cup {"t1"}

OpenTab(t) ==
  /\ t \in TabIds
  /\ t \notin tabs
  /\ tabs' = tabs \cup {t}
  /\ active' = t
  /\ visited' = visited \cup {t}
  /\ panelOpen' = TRUE

ActivateTab(t) ==
  /\ t \in tabs
  /\ active' = t
  /\ visited' = visited \cup {t}
  /\ panelOpen' = TRUE
  /\ UNCHANGED tabs

ReplaceChooser(t) ==
  /\ "chooser" \in tabs
  /\ active = "chooser"
  /\ t \in {"t1", "t2"}
  /\ t \notin tabs
  /\ tabs' = (tabs \ {"chooser"}) \cup {t}
  /\ active' = t
  /\ panelOpen' = TRUE
  /\ visited' = IF Mut = "keepChooserOnReplace"
                  THEN visited \cup {t}
                  ELSE (visited \ {"chooser"}) \cup {t}

CloseTab(t) ==
  /\ t \in tabs
  /\ LET nextTabs == tabs \ {t} IN
     /\ tabs' = nextTabs
     /\ IF nextTabs = {}
          THEN /\ active' = "none"
               /\ panelOpen' = FALSE
               /\ visited' = IF Mut = "keepVisitedOnClose"
                               THEN visited
                               ELSE {}
          ELSE LET nextActive == IF active = t THEN CHOOSE x \in nextTabs : TRUE ELSE active IN
               /\ active' = nextActive
               /\ panelOpen' = panelOpen
               /\ visited' = IF Mut = "keepVisitedOnClose"
                               THEN (IF active = t THEN visited \cup {nextActive} ELSE visited)
                               ELSE (visited \ {t}) \cup (IF active = t THEN {nextActive} ELSE {})

WorkspaceReset ==
  /\ "t2" \in tabs
  /\ LET nextTabs == tabs \ {"t2"} IN
     IF Mut = "staleVisitedOnWorkspaceReset"
       THEN /\ tabs' = nextTabs
            /\ UNCHANGED <<active, visited, panelOpen>>
       ELSE IF nextTabs = {}
              THEN /\ tabs' = {}
                   /\ active' = "none"
                   /\ visited' = {}
                   /\ panelOpen' = FALSE
              ELSE LET nextActive == IF active = "t2" THEN CHOOSE x \in nextTabs : TRUE ELSE active IN
                   /\ tabs' = nextTabs
                   /\ active' = nextActive
                   /\ visited' = (visited \ {"t2"}) \cup (IF panelOpen THEN {nextActive} ELSE {})
                   /\ panelOpen' = panelOpen

Next ==
  \/ TogglePanel
  \/ \E t \in TabIds : OpenTab(t)
  \/ \E t \in TabIds : ActivateTab(t)
  \/ \E t \in {"t1", "t2"} : ReplaceChooser(t)
  \/ \E t \in TabIds : CloseTab(t)
  \/ WorkspaceReset

Spec == Init /\ [][Next]_vars

====
