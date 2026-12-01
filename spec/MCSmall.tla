---- MODULE MCSmall ----
\* Minimal topology: sync chain x1 = src; async C reads src or x1 (switch sw);
\* async B reads bt and C.
EXTENDS CellsAsync
mcSources   == {"src", "sw", "bt"}
mcSyncs     == {"x1"}
mcAsyncs    == {"C", "B"}
mcNone      == "none"
mcSwitch    == [n \in {"x1", "C", "B"} |-> IF n = "C" THEN "sw" ELSE "none"]
mcDepsF     == [n \in {"x1", "C", "B"} |-> CASE n = "x1" -> {"src"}
                                            [] n = "C"  -> {"src"}
                                            [] n = "B"  -> {"bt", "C"}]
mcDepsT     == [n \in {"x1", "C", "B"} |-> CASE n = "x1" -> {"src"}
                                            [] n = "C"  -> {"x1"}
                                            [] n = "B"  -> {"bt", "C"}]
mcInitOrder == <<"x1", "C", "B">>
mcSyncOrder == <<"x1">>
====
