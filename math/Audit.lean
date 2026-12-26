import Lean
import Handoff
import Recovery
import Authority
import Plans

open Lean

/- Reject stale theorem links and unexpected transitive axioms. The two
theory entries have no SDK fixture or implementation claim. -/
run_cmd do
  let doc ← IO.ofExcept (Json.parse (← IO.FS.readFile "laws.json"))
  let entries ← IO.ofExcept doc.getArr?
  let mut ids : List String := []
  for entry in entries do
    let id ← IO.ofExcept (entry.getObjValAs? String "id")
    let mod ← IO.ofExcept (entry.getObjValAs? String "module")
    let names ← IO.ofExcept (entry.getObjValAs? (List String) "theorems")
    if ids.contains id || names.isEmpty then throwError "invalid law {id}"
    ids := id :: ids
    if id == "theory.world-transfer" && !(← getEnv).header.moduleNames.contains `WorldProbability then
      continue
    for name in names do
      let n := name.toName
      let env ← getEnv
      let some (.thmInfo _) := env.find? n | throwError "missing theorem {n}"
      let some idx := env.getModuleIdxFor? n | throwError "missing module {n}"
      unless env.header.moduleNames[idx.toNat]! == mod.toName do throwError "wrong module {n}"
      for ax in ← collectAxioms n do
        unless [`propext, `Quot.sound, `Classical.choice].contains ax do
          throwError "unexpected axiom {ax} in {n}"
    logInfo m!"{id}: {names.length} theorems checked"
  unless ids.length == 7 do throwError "expected seven law groups"
