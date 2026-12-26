import Lean.Data.Json

namespace BoundaryPlans

/-- A check against one selected program and binding, after resolving all
aliases, modes and contracts. This models a gate, not an execution engine. -/
def preflight {α : Type} (steps : List α) (compatible : α → Bool) : List α :=
  if steps.all compatible then steps else []

theorem failed_preflight_starts_nothing {α : Type} (steps : List α)
    (compatible : α → Bool) (s : α) (member : s ∈ steps) (bad : compatible s = false) :
    preflight steps compatible = [] := by
  have fail : steps.all compatible ≠ true := fun ok =>
    Bool.noConfusion (bad.symm.trans (List.all_eq_true.mp ok s member))
  simp [preflight, fail]

/-- Resource keys denote concrete cells after scope expansion. Locality
and frame are host obligations, not inferred from declarations. -/
abbrev State := String → Nat

structure Action where
  run : State → State
  reads : String → Prop
  writes : String → Prop
  frame : ∀ s k, ¬ writes k → run s k = s k
  localOutput : ∀ s t k, writes k → (∀ j, reads j → s j = t j) → run s k = run t k

structure Independent (a b : Action) : Prop where
  ww : ∀ k, a.writes k → ¬ b.writes k
  rw : ∀ k, a.reads k → ¬ b.writes k
  wr : ∀ k, b.reads k → ¬ a.writes k

theorem independent_wave_commutes (a b : Action) (sep : Independent a b) (s : State) :
    a.run (b.run s) = b.run (a.run s) := by
  funext k
  by_cases aw : a.writes k
  · rw [b.frame _ k (sep.ww k aw)]
    exact a.localOutput _ _ k aw (fun j r => b.frame s j (sep.rw j r))
  rw [a.frame _ k aw]
  by_cases bw : b.writes k
  · exact (b.localOutput _ _ k bw (fun j r => a.frame s j (sep.wr j r))).symm
  rw [b.frame _ k bw, b.frame _ k bw, a.frame _ k aw]

/- Independently validate the reviewed flat-key schedules. Check completeness,
uniqueness, explicit and input dependencies, and same-wave interference.
No claim about canonical sorting, scoped templates or digest computation. -/
open Lean
structure Effect where
  id : String
  reads : List String
  changes : List String
  deriving FromJson

structure Item where
  id : String
  interactionId : String
  dependsOn : Option (List String)
  inputs : Option Json
  deriving FromJson

structure Plan where
  steps : List Item
  deriving FromJson

structure Row where
  plan : Plan
  parallelWaves : List (List String)
  deriving FromJson

structure Fixture where
  version : Nat
  program : List Effect
  valid : List Row
  deriving FromJson

def checkWaves (program : List Effect) (row : Row) : Except String Unit := do
  let mut doneIds : List String := []
  for wave in row.parallelWaves do
    let mut current : List Effect := []
    for id in wave do
      let some step := row.plan.steps.find? (·.id == id) | throw s!"unknown step {id}"
      let some eff := program.find? (·.id == step.interactionId) | throw s!"unknown interaction {id}"
      let mut deps := step.dependsOn.getD []
      for (_, input) in (← (step.inputs.getD (Json.mkObj [])).getObj?).toList do
        if (← (← input.getObjVal? "kind").getStr?) == "step-output" then
          deps := (← (← input.getObjVal? "step_id").getStr?) :: deps
      unless deps.all (doneIds.contains ·) do throw s!"unmet dependency at {id}"
      for other in current do
        if eff.changes.any ((other.reads ++ other.changes).contains ·) ||
            other.changes.any (eff.reads.contains ·) then throw s!"conflict at {id}"
      current := eff :: current
    doneIds := wave ++ doneIds
  unless (row.plan.steps.map (·.id)).eraseDups.length == row.plan.steps.length &&
    doneIds.length == row.plan.steps.length && doneIds.eraseDups == doneIds &&
    row.plan.steps.all (fun item => doneIds.contains item.id) do throw "incomplete or repeated schedule"

def checkPlans : IO Unit := do
  let src ← IO.FS.readFile "../tests/conformance/v1/plan.json"
  let f : Fixture ← IO.ofExcept (Json.parse src >>= fromJson?)
  unless f.version == 1 && f.valid.length >= 2 do throw (IO.userError "expected v1 valid plans")
  for row in f.valid do
    IO.ofExcept (checkWaves f.program row)
  -- Exercise the negative paths against a copy of the reviewed fulfillment plan.
  let some row := f.valid.find? (fun r => r.plan.steps.any (·.id == "inspect"))
    | throw (IO.userError "missing fulfillment example")
  let early := { row with parallelWaves := [["reserve"], ["audit", "inspect"]] }
  let conflicting := f.program.map fun e =>
    if e.id == "plan.gamma" then { e with changes := ["inventory"] } else e
  unless (checkWaves f.program early).toOption.isNone && (checkWaves conflicting row).toOption.isNone do
    throw (IO.userError "accepted premature dependency or interfering write")
  IO.println s!"plan: {f.valid.length} reviewed schedules"

#eval checkPlans
#print axioms failed_preflight_starts_nothing
#print axioms independent_wave_commutes
end BoundaryPlans
