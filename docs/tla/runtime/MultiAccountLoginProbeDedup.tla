---- MODULE MultiAccountLoginProbeDedup ----
EXTENDS Naturals

CONSTANT Mut

Identities == {"id1", "id2"}
Plans == {"pro", "max"}
MaxGen == 3

VARIABLES
  accountGen,
  storedIdentity,
  storedPlan,
  planIdentity,
  loginInFlight,
  loginGen,
  probes,
  activeProbeGen

vars == <<
  accountGen,
  storedIdentity,
  storedPlan,
  planIdentity,
  loginInFlight,
  loginGen,
  probes,
  activeProbeGen
>>

Init ==
  /\ accountGen = 1
  /\ storedIdentity = "id1"
  /\ storedPlan = "pro"
  /\ planIdentity = "id1"
  /\ loginInFlight = FALSE
  /\ loginGen = 0
  /\ probes = {}
  /\ activeProbeGen = 0

StartLogin ==
  /\ ~loginInFlight
  /\ accountGen < MaxGen
  /\ accountGen' = accountGen + 1
  /\ storedIdentity' = "none"
  /\ IF Mut = "reauthKeepsLastPlan"
     THEN UNCHANGED <<storedPlan, planIdentity>>
     ELSE /\ storedPlan' = "none"
          /\ planIdentity' = "none"
  /\ loginInFlight' = TRUE
  /\ loginGen' = accountGen + 1
  /\ activeProbeGen' = 0
  /\ UNCHANGED probes

CompleteLogin(id) ==
  /\ id \in Identities
  /\ loginInFlight
  /\ loginGen = accountGen
  /\ storedIdentity' = id
  /\ loginInFlight' = FALSE
  /\ loginGen' = 0
  /\ UNCHANGED <<accountGen, storedPlan, planIdentity, probes, activeProbeGen>>

StartBackgroundProbe(id, plan) ==
  /\ id \in Identities
  /\ plan \in Plans
  /\ ~loginInFlight
  /\ storedIdentity = id
  /\ (activeProbeGen = 0 \/ Mut = "noProbeDedup")
  /\ [gen |-> accountGen, id |-> id, plan |-> plan] \notin probes
  /\ probes' = probes \cup {[gen |-> accountGen, id |-> id, plan |-> plan]}
  /\ activeProbeGen' = accountGen
  /\ UNCHANGED <<accountGen, storedIdentity, storedPlan, planIdentity, loginInFlight, loginGen>>

ApplyProbeResult(p) ==
  /\ p \in probes
  /\ probes' = probes \ {p}
  /\ activeProbeGen' = IF activeProbeGen = p.gen THEN 0 ELSE activeProbeGen
  /\ IF (p.gen = accountGen /\ ~loginInFlight) \/ Mut = "staleProbeOverwrites"
     THEN /\ storedPlan' = p.plan
          /\ planIdentity' = p.id
          /\ IF storedIdentity = "none" /\ Mut = "staleProbeOverwrites"
             THEN UNCHANGED storedIdentity
             ELSE storedIdentity' = IF p.gen = accountGen THEN p.id ELSE storedIdentity
     ELSE UNCHANGED <<storedIdentity, storedPlan, planIdentity>>
  /\ UNCHANGED <<accountGen, loginInFlight, loginGen>>

SwitchIdentity(id) ==
  /\ id \in Identities
  /\ ~loginInFlight
  /\ storedIdentity # "none"
  /\ id # storedIdentity
  /\ accountGen < MaxGen
  /\ accountGen' = accountGen + 1
  /\ storedIdentity' = id
  /\ activeProbeGen' = 0
  /\ IF Mut = "switchKeepsStalePlan"
     THEN UNCHANGED <<storedPlan, planIdentity>>
     ELSE /\ storedPlan' = "none"
          /\ planIdentity' = "none"
  /\ UNCHANGED <<loginInFlight, loginGen, probes>>

Next ==
  \/ StartLogin
  \/ \E id \in Identities : CompleteLogin(id)
  \/ \E id \in Identities, plan \in Plans : StartBackgroundProbe(id, plan)
  \/ \E p \in probes : ApplyProbeResult(p)
  \/ \E id \in Identities : SwitchIdentity(id)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ accountGen \in 1..MaxGen
  /\ storedIdentity \in Identities \cup {"none"}
  /\ storedPlan \in Plans \cup {"none"}
  /\ planIdentity \in Identities \cup {"none"}
  /\ loginInFlight \in BOOLEAN
  /\ loginGen \in 0..MaxGen
  /\ activeProbeGen \in 0..MaxGen

PlanMatchesStoredIdentity ==
  storedPlan # "none" => (storedIdentity # "none" /\ planIdentity = storedIdentity)

ReauthClearsStalePlan ==
  loginInFlight => storedPlan = "none"

SingleFlightProbePerGen ==
  \A p1, p2 \in probes : (p1.gen = accountGen /\ p2.gen = accountGen) => p1 = p2
====
