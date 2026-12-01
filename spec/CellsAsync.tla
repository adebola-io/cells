---------------------------- MODULE CellsAsync ----------------------------
(***************************************************************************)
(* A model of the async part of the Cells update engine (branch `turbo`,  *)
(* library/classes.js). It covers:                                         *)
(*                                                                         *)
(*   - source writes and the synchronous wave over sync derived cells,     *)
(*   - async runs: start (markAsyncActive + reads via `get`), resolve      *)
(*     (onFulfilled) and settle (the `inFlight` handler), and abandonment  *)
(*     of a run when the cell re-runs,                                     *)
(*   - depth tracking: propagateDepthIncrease, the depth raise in `get`,   *)
(*     and the depth reset when a run settles,                             *)
(*   - which async children are re-run when a parent settles (the         *)
(*     `pending && !consumed` rule),                                       *)
(*   - the readiness check behind AsyncCell.get()/peek(): the fast path    *)
(*     (no active async cells, no async sources, clean-epoch cache, depth  *)
(*     at or below MIN_ACTIVE_ASYNC_DEPTH) and collectPendingUpstreamOrder *)
(*     with its clean-epoch stamping.                                      *)
(*                                                                         *)
(* Abstractions: values are bits (a derived cell's value is the XOR of the *)
(* values it reads, excluding its switch); an async run does all its reads *)
(* when it starts; listeners and errors are not modelled; sync cells do    *)
(* not read async cells.                                                   *)
(*                                                                         *)
(* Properties:                                                             *)
(*   DepthRule      - every cell is deeper than every cell it is linked to *)
(*                    (the scheduler and the fast path both assume this).  *)
(*   NoPrematureGet - whenever get() on an async cell would resolve, the   *)
(*                    cell is not pending and no async cell upstream of it *)
(*                    (through async-to-async links) is still computing.   *)
(*                    This is the guarantee `main` gives.                  *)
(*   SettledValuesCorrect - once nothing is computing, every async cell    *)
(*                    holds the value its current dependencies imply.      *)
(*                                                                         *)
(* LiveDepthFix = FALSE models turbo as written: a settling run sets its   *)
(* depth from depths recorded at read time. TRUE models fix 1: the depth   *)
(* is recomputed from the live dependency links.                           *)
(*                                                                         *)
(* SettleBeforeRead = FALSE models main and turbo as written: get() on an  *)
(* async cell whose run has resolved but not yet settled returns that      *)
(* run's value at once, although the value only becomes lastStableValue   *)
(* in the `inFlight` handler, which is skipped if a newer run starts       *)
(* first. TRUE models fix 2: get()/peek() also wait while the cell itself  *)
(* is in flight (_inFlight !== null), then return its latest value.        *)
(***************************************************************************)
EXTENDS Naturals, Integers, FiniteSets, Sequences, TLC

CONSTANTS
  Sources,       \* source cells
  Syncs,         \* sync derived cells
  Asyncs,        \* async derived cells
  None,          \* marker: cell has no switch
  Switch,        \* [Syncs \cup Asyncs -> Sources \cup {None}]: source selecting the deps
  DepsF, DepsT,  \* [Syncs \cup Asyncs -> SUBSET cells]: deps when switch is 0 / 1
  InitOrder,     \* all derived cells in topological order (initial evaluation)
  SyncOrder,     \* sync cells in topological order (sync wave)
  MaxSets,       \* bound on the number of source writes
  MaxEpoch,      \* bound on ASYNC_START_EPOCH (keeps the state space finite)
  LiveDepthFix,  \* fix 1: settle-time depth from live links (FALSE = as written)
  SettleBeforeRead \* fix 2: get() waits for a resolved run's settle handler (FALSE = as written)

Derived == Syncs \cup Asyncs
Cells   == Sources \cup Derived
Inf     == 1000   \* stands in for 0x7fffffff

VARIABLE st

(* ---------------------------- helpers ---------------------------------- *)

On(n, v)      == Switch[n] # None /\ v[Switch[n]] = 1
ValDeps(n, v) == IF On(n, v) THEN DepsT[n] ELSE DepsF[n]
Deps(n, v)    == ValDeps(n, v) \cup (IF Switch[n] = None THEN {} ELSE {Switch[n]})

RECURSIVE XorOf(_, _)
XorOf(S, f) == IF S = {} THEN 0
               ELSE LET x == CHOOSE y \in S : TRUE IN (f[x] + XorOf(S \ {x}, f)) % 2

MaxOf(S, f) == IF S = {} THEN 0
               ELSE CHOOSE m \in {f[x] : x \in S} : \A y \in S : f[y] <= m
MinOf(S, f) == IF S = {} THEN Inf
               ELSE CHOOSE m \in {f[x] : x \in S} : \A y \in S : f[y] >= m

Subs(d, lk) == {n \in Derived : d \in lk[n]}

\* propagateDepthIncrease: raise subscriber depths so sub > dep along every link.
RECURSIVE Raise(_, _, _)
Raise(F, dp, lk) ==
  IF F = {} THEN dp
  ELSE LET c   == CHOOSE x \in F : TRUE
           up  == {s \in Subs(c, lk) : dp[s] < dp[c] + 1}
           dp2 == [x \in DOMAIN dp |-> IF x \in up THEN dp[c] + 1 ELSE dp[x]]
       IN Raise((F \ {c}) \cup up, dp2, lk)

\* Set a cell's depth; propagate only when it grew (as the code does).
SetDepth(dp, lk, n, nd) ==
  IF nd > dp[n] THEN Raise({n}, [dp EXCEPT ![n] = nd], lk)
  ELSE [dp EXCEPT ![n] = nd]

(* ---------------------------- initial state ---------------------------- *)

RECURSIVE InitFold(_, _, _, _)
InitFold(i, v, dp, lk) ==
  IF i > Len(InitOrder) THEN <<v, dp, lk>>
  ELSE LET n  == InitOrder[i]
           ds == Deps(n, v)
       IN InitFold(i + 1,
                   [v  EXCEPT ![n] = XorOf(ValDeps(n, v), v)],
                   [dp EXCEPT ![n] = MaxOf(ds, dp) + 1],
                   [lk EXCEPT ![n] = ds])

I0 == InitFold(1, [c \in Cells |-> 0], [c \in Cells |-> 0], [c \in Cells |-> {}])

Init ==
  st = [ val       |-> I0[1],                      \* sources/syncs: value; asyncs: lastStableValue
         depth     |-> I0[2],
         links     |-> I0[3],                      \* dependency links (_depsHead / _depMap)
         pending   |-> [a \in Asyncs |-> FALSE],
         inflight  |-> [a \in Asyncs |-> FALSE],   \* in ACTIVE_ASYNC (_inFlight !== null)
         resolved  |-> [a \in Asyncs |-> FALSE],   \* current run's promise resolved
         resVal    |-> [a \in Asyncs |-> 0],
         changed   |-> [a \in Asyncs |-> FALSE],
         reads     |-> [a \in Asyncs |-> {}],      \* nextSources of the current run
         partial   |-> [a \in Asyncs |-> 0],       \* XOR of values received so far
         readMax   |-> [a \in Asyncs |-> 0],       \* maxDepth recorded by `get`
         awaiting  |-> [a \in Asyncs |-> {}],      \* async deps whose unresolved run we await
         awaitC    |-> [a \in Asyncs |-> {}],      \* async deps read while in flight (consumed later)
         consumed  |-> [a \in Asyncs |-> I0[3][a] \cap Asyncs],
         clean     |-> [a \in Asyncs |-> -1],      \* _cleanEpoch
         epoch     |-> 0,                          \* ASYNC_START_EPOCH
         minActive |-> Inf,                        \* MIN_ACTIVE_ASYNC_DEPTH
         sets      |-> 0 ]

(* ---------------------------- readiness -------------------------------- *)

ActiveSet(S)  == {x \in Asyncs : S.inflight[x]}
AscCount(a, S) == Cardinality(S.links[a] \cap Asyncs)

\* collectPendingUpstreamOrder's DFS (skips clean, idle async deps)
RECURSIVE Reach(_, _, _)
Reach(F, seen, S) ==
  IF F = {} THEN seen
  ELSE LET x   == CHOOSE y \in F : TRUE
           nxt == {d \in S.links[x] \cap Asyncs :
                     ~(~S.inflight[d] /\ S.clean[d] = S.epoch)} \ seen
       IN Reach((F \ {x}) \cup nxt, seen \cup nxt, S)
Visited(a, S) == Reach({a}, {a}, S) \ {a}

FastPath(a, S) ==
  \/ ActiveSet(S) = {}
  \/ AscCount(a, S) = 0
  \/ S.clean[a] = S.epoch
  \/ S.depth[a] <= S.minActive
CollectPending(a, S) == \E v \in Visited(a, S) : S.inflight[v]

\* What turbo's get()/peek() decides: resolve now.
CodeReady(a, S) ==
  /\ ~S.pending[a]
  /\ (SettleBeforeRead => ~S.inflight[a])
  /\ (FastPath(a, S) \/ ~CollectPending(a, S))

\* What it should guarantee: no upstream async run still computing.
RECURSIVE Anc(_, _, _)
Anc(F, seen, S) ==
  IF F = {} THEN seen
  ELSE LET x   == CHOOSE y \in F : TRUE
           nxt == (S.links[x] \cap Asyncs) \ seen
       IN Anc((F \ {x}) \cup nxt, seen \cup nxt, S)
Running(x, S)    == S.inflight[x] /\ ~S.resolved[x]
TrulyReady(a, S) == ~S.pending[a] /\ \A x \in Anc({a}, {a}, S) \ {a} : ~Running(x, S)

(* ---------------------------- async runs ------------------------------- *)

\* The `get` closure reading dependency d during a run of a.
ReadDep(a, d, S) ==
  LET dd  == S.depth[d]
      S1  == [S EXCEPT !.readMax[a] = IF dd > @ THEN dd ELSE @]
      S2  == IF dd >= S1.depth[a]
             THEN [S1 EXCEPT !.depth = Raise({a}, [S1.depth EXCEPT ![a] = dd + 1], S1.links)]
             ELSE S1
      isNew   == d \notin S2.links[a]
      hasSubs == Subs(a, S2.links) # {}
      S3  == IF isNew
             THEN [S2 EXCEPT !.links[a] = @ \cup {d},
                             !.clean[a] = IF d \in Asyncs THEN -1 ELSE @,
                             !.epoch    = IF d \in Asyncs /\ hasSubs THEN @ + 1 ELSE @]
             ELSE S2
      counts == d # Switch[a]   \* the switch only selects deps; it is not part of the value
      add(S4, x) == IF counts THEN [S4 EXCEPT !.partial[a] = (@ + x) % 2] ELSE S4
  \* get(d) on an async cell is d.peek(): if d is ready it returns d's current
  \* promise; otherwise waitForReady() resolves later with whatever d's value
  \* is once d becomes ready (see Deliver). The `consumed` callback runs after
  \* d's own settle handler when d is still in flight.
  IN IF d \in Asyncs
     THEN IF CodeReady(d, S3)
          THEN IF S3.inflight[d]
               THEN [add(S3, S3.resVal[d]) EXCEPT !.awaitC[a] = @ \cup {d}]
               ELSE [add(S3, S3.val[d]) EXCEPT !.consumed[a] = @ \cup {d}]
          ELSE [S3 EXCEPT !.awaiting[a] = @ \cup {d}]
     ELSE add(S3, S3.val[d])

RECURSIVE ReadAll(_, _, _)
ReadAll(a, D, S) ==
  IF D = {} THEN S
  ELSE LET d == CHOOSE x \in D : TRUE IN ReadAll(a, D \ {d}, ReadDep(a, d, S))

\* AsyncCell.computedFn: mark active, run fn (reads), abandon the previous run.
StartRun(a, S) ==
  LET hasSubs == Subs(a, S.links) # {}
      S1 == [S EXCEPT !.pending[a]  = TRUE,
                      !.clean[a]    = -1,
                      !.epoch       = IF hasSubs THEN @ + 1 ELSE @,
                      !.minActive   = IF S.depth[a] < @ THEN S.depth[a] ELSE @,
                      !.consumed[a] = {}, !.awaiting[a] = {}, !.awaitC[a] = {},
                      !.partial[a]  = 0,  !.readMax[a]  = 0]
      ds == Deps(a, S1.val)
      S2 == ReadAll(a, ds, S1)
      \* abandonComputation: the old run's `inFlight` handler becomes a no-op, but
      \* the `consumed` callbacks of readers holding its resolved promise still run.
      holders == {c \in Asyncs : a \in S2.awaitC[c]}
      S3 == IF S.inflight[a]
            THEN [S2 EXCEPT
                    !.awaitC   = [c \in Asyncs |-> S2.awaitC[c] \ {a}],
                    !.consumed = [c \in Asyncs |-> IF c \in holders
                                                   THEN S2.consumed[c] \cup {a}
                                                   ELSE S2.consumed[c]]]
            ELSE S2
  IN [S3 EXCEPT !.inflight[a] = TRUE, !.resolved[a] = FALSE, !.reads[a] = ds]

\* Start a set of runs in depth order (the depth-bucketed scheduler).
RECURSIVE StartAll(_, _)
StartAll(T, S) ==
  IF T = {} THEN S
  ELSE LET a == CHOOSE x \in T : \A y \in T : S.depth[x] <= S.depth[y]
       IN StartAll(T \ {a}, StartRun(a, S))

(* ---------------------------- source writes ---------------------------- *)

RECURSIVE SyncWave(_, _, _)
SyncWave(i, S, chg) ==
  IF i > Len(SyncOrder) THEN <<S, chg>>
  ELSE LET n == SyncOrder[i]
       IN IF S.links[n] \cap chg = {} THEN SyncWave(i + 1, S, chg)
          ELSE LET ds == Deps(n, S.val)
                   nv == XorOf(ValDeps(n, S.val), S.val)
                   nd == MaxOf(ds, S.depth) + 1
                   S1 == [S EXCEPT !.links[n] = ds, !.val[n] = nv]
                   S2 == [S1 EXCEPT !.depth = SetDepth(S1.depth, S1.links, n, nd)]
               IN SyncWave(i + 1, S2, IF nv # S.val[n] THEN chg \cup {n} ELSE chg)

SetSource(s, x) ==
  /\ st.sets < MaxSets
  /\ st.val[s] # x
  /\ LET S0 == [st EXCEPT !.val[s] = x, !.sets = @ + 1]
         W  == SyncWave(1, S0, {s})
         T  == {a \in Asyncs : W[1].links[a] \cap W[2] # {}}
     IN st' = StartAll(T, W[1])

(* ---------------------------- settling --------------------------------- *)

\* onFulfilled: pending -> false, the run's promise resolves.
Settle1(a) ==
  /\ st.inflight[a] /\ ~st.resolved[a] /\ st.awaiting[a] = {}
  /\ LET v == st.partial[a]
     IN st' = [st EXCEPT !.resolved[a] = TRUE, !.pending[a] = FALSE,
                         !.resVal[a]   = v,    !.changed[a] = (v # st.val[a])]

\* waitForReady() inside a's get(d) returns: d is ready now, and a receives
\* d's current value.
Deliver(a, d) ==
  /\ d \in st.awaiting[a]
  /\ CodeReady(d, st)
  /\ LET v == IF st.inflight[d] THEN st.resVal[d] ELSE st.val[d]
         S1 == [st EXCEPT !.partial[a] = (@ + v) % 2, !.awaiting[a] = @ \ {d}]
     IN st' = IF st.inflight[d] THEN [S1 EXCEPT !.awaitC[a] = @ \cup {d}]
              ELSE [S1 EXCEPT !.consumed[a] = @ \cup {d}]

\* markAsyncInactive
MarkInactive(a, S) ==
  LET act == {x \in Asyncs : S.inflight[x]} \ {a}
  IN [S EXCEPT !.inflight[a] = FALSE,
               !.minActive = IF act = {} THEN Inf
                             ELSE IF S.depth[a] <= S.minActive /\ Cardinality(act) <= 16
                                  THEN MinOf(act, S.depth)
                                  ELSE S.minActive]

\* The `inFlight` handler: prune links, reset depth, store the value, re-run
\* async children, mark inactive; then the children's `consumed` callbacks.
Settle2(a) ==
  /\ st.inflight[a] /\ st.resolved[a]
  /\ LET S1   == [st EXCEPT !.links[a] = @ \cap st.reads[a]]
         nd   == IF LiveDepthFix THEN MaxOf(S1.links[a], S1.depth) + 1
                 ELSE st.readMax[a] + 1
         S2   == [S1 EXCEPT !.depth  = SetDepth(S1.depth, S1.links, a, nd),
                            !.val[a] = st.resVal[a]]
         kids == {c \in Asyncs : a \in S2.links[c]
                                 /\ ~(S2.pending[c] /\ a \notin S2.consumed[c])}
         S3   == IF st.changed[a] THEN StartAll(kids, S2) ELSE S2
         S4   == MarkInactive(a, S3)
         ack  == {c \in Asyncs : a \in S4.awaitC[c]}
     IN st' = [S4 EXCEPT
                 !.consumed = [c \in Asyncs |-> IF c \in ack THEN S4.consumed[c] \cup {a}
                                                ELSE S4.consumed[c]],
                 !.awaitC   = [c \in Asyncs |-> S4.awaitC[c] \ {a}]]

\* A get()/peek() call that finds nothing pending stamps the clean-epoch cache.
Peek(a) ==
  /\ ~st.pending[a]
  /\ ~FastPath(a, st)
  /\ ~CollectPending(a, st)
  /\ LET stamp == Visited(a, st) \cup (IF st.inflight[a] THEN {} ELSE {a})
     IN /\ \E x \in stamp : st.clean[x] # st.epoch
        /\ st' = [st EXCEPT !.clean = [x \in Asyncs |-> IF x \in stamp THEN st.epoch
                                                        ELSE st.clean[x]]]

(* ---------------------------- spec ------------------------------------- *)

Next ==
  \/ \E s \in Sources, x \in {0, 1} : SetSource(s, x)
  \/ \E a \in Asyncs : Settle1(a) \/ Settle2(a) \/ Peek(a)
  \/ \E a, d \in Asyncs : Deliver(a, d)

Spec == Init /\ [][Next]_st

StateBound == st.epoch <= MaxEpoch

DepthRule ==
  \A n \in Derived : \A d \in st.links[n] : st.depth[n] > st.depth[d]

NoPrematureGet ==
  \A a \in Asyncs : CodeReady(a, st) => TrulyReady(a, st)

\* Once nothing is computing, every async cell holds the value its current
\* dependencies imply (no lost updates).
SettledValuesCorrect ==
  ActiveSet(st) = {} =>
    \A a \in Asyncs : st.val[a] = XorOf(ValDeps(a, st.val), st.val)

=============================================================================
