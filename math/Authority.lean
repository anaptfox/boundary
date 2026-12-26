import BoundaryExploration
import Lean.Data.Json

/- The label pins interaction, expected contract, arity, mode and actual
installation/realization. Local alias changes leave this label unchanged.
A guard snapshot is taken per invocation, including after awaited admission. -/
namespace BoundaryAuthority
open BoundaryExploration

structure Pin where
  interaction : String
  contract : String
  arity : Nat
  request : Bool
  installation : String
  realization : String

structure Guard where
  before : Bool
  allowed : Bool
  afterAwait : Bool
  beforeDispatch : Bool

def passes (g : Guard) : Bool :=
  g.before && g.allowed && g.afterAwait && g.beforeDispatch

/-- The parent system includes inherited admission and ancestor guards.
The child can narrow the selected pins and add a further guard. -/
def child {S : Type} (parent : System S Pin) (selected : Pin → Prop)
    (guard : S → Pin → Guard) : System S Pin :=
  { restrict parent selected with
    admit := fun s l => parent.admit s l ∧ passes (guard s l) = true }

theorem child_preserves_runs {S : Type} (parent : System S Pin)
    (selected : Pin → Prop) (guard : S → Pin → Guard)
    {s t : S} {labels : List Pin}
    (h : Runs (Step (child parent selected guard)) s labels t) :
    Runs (Step parent) s labels t := by
  apply restriction_preserves_runs parent selected
  refine runs_mono (R := Step (child parent selected guard)) ?_ h
  intro a l b step
  exact ⟨step.1, step.2.1, step.2.2.1.1, step.2.2.2⟩

theorem revoked_after_await_blocks_child {S : Type} (parent : System S Pin)
    (selected : Pin → Prop) (guard : S → Pin → Guard) {s t : S} {l : Pin}
    (revoked : (guard s l).afterAwait = false) :
    ¬ Step (child parent selected guard) s l t := by
  intro h
  have passed := h.2.2.1.2
  simp [passes, revoked] at passed

/-- Parent-first admission for one live child without a coordinator. -/
def admission (parent additional : Bool) : List String × Nat :=
  if parent then (["parent", "additional"], if additional then 1 else 0)
  else (["parent"], 0)

theorem dispatched_iff_both_allow (p a : Bool) :
    (admission p a).2 = 1 ↔ p = true ∧ a = true := by
  cases p <;> cases a <;> decide

open Lean
structure Row where
  parent : String
  additional : String
  calls : List String
  dispatches : Nat
  deriving FromJson

structure Fixture where
  version : Nat
  admission : List Row
  deriving FromJson

def checkAdmission : IO Unit := do
  let src ← IO.FS.readFile "../tests/conformance/v1/binding-restriction.json"
  let f : Fixture ← IO.ofExcept (Json.parse src >>= fromJson?)
  let pairs := f.admission.map fun r => (r.parent, r.additional)
  unless f.version == 1 && pairs.length == 4 &&
    ["allow", "deny"].all (fun p => ["allow", "deny"].all (fun a => pairs.contains (p,a))) do
    throw (IO.userError "expected all four admission combinations")
  for r in f.admission do
    unless admission (r.parent == "allow") (r.additional == "allow") == (r.calls, r.dispatches) do
      throw (IO.userError s!"admission mismatch {r.parent}/{r.additional}")
  IO.println "binding-restriction: 4 admission traces"

#eval checkAdmission
#print axioms child_preserves_runs
#print axioms revoked_after_await_blocks_child
#print axioms dispatched_iff_both_allow
end BoundaryAuthority
