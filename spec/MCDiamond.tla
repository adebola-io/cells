---- MODULE MCDiamond ----
\* Richer topology: sync chain y1 = s, y2 = y1; async A reads s or y2 (switch w);
\* async P reads A and t; async Q reads A; async D reads P and Q (a diamond).
EXTENDS CellsAsync
mcSources   == {"s", "w", "t"}
mcSyncs     == {"y1", "y2"}
mcAsyncs    == {"A", "P", "Q", "D"}
mcNone      == "none"
mcDerived   == {"y1", "y2", "A", "P", "Q", "D"}
mcSwitch    == [n \in mcDerived |-> IF n = "A" THEN "w" ELSE "none"]
mcDepsF     == [n \in mcDerived |-> CASE n = "y1" -> {"s"}
                                     [] n = "y2" -> {"y1"}
                                     [] n = "A"  -> {"s"}
                                     [] n = "P"  -> {"A", "t"}
                                     [] n = "Q"  -> {"A"}
                                     [] n = "D"  -> {"P", "Q"}]
mcDepsT     == [mcDepsF EXCEPT !["A"] = {"y2"}]
mcInitOrder == <<"y1", "y2", "A", "P", "Q", "D">>
mcSyncOrder == <<"y1", "y2">>
====
