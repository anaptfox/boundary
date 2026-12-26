import Std
import Lean.Data.Json

namespace Boundary

inductive Certainty where
  | notStarted | notCompleted | completed | unknown
  deriving DecidableEq, Repr, BEq

/-- Histories concern the effect, not whether a request reached a dispatcher. -/
inductive History where
  | neverStarted | startedWithoutEffect | partiallyApplied | completedReturn | completedDeclaredError
  deriving DecidableEq, Repr, BEq

def observed : History → Certainty
  | .neverStarted => .notStarted
  | .startedWithoutEffect | .partiallyApplied => .notCompleted
  | .completedReturn | .completedDeclaredError => .completed

/-- Only unanimous nonempty evidence warrants a definite answer. -/
def classify : List History → Certainty
  | [] => .unknown
  | h :: hs => if ∀ k ∈ hs, observed k = observed h then observed h else .unknown

theorem definite_iff (hs : List History) (c : Certainty) (definite : c ≠ .unknown) :
    classify hs = c ↔ hs ≠ [] ∧ ∀ h ∈ hs, observed h = c := by
  cases hs with
  | nil => simp [classify, Ne.symm definite]
  | cons h hs =>
    simp only [classify, List.cons_ne_nil, ne_eq, not_false_eq_true, true_and, List.forall_mem_cons]
    split
    · rename_i all
      exact ⟨fun eq => ⟨eq, fun k hk => (all k hk).trans eq⟩, And.left⟩
    · rename_i disagree
      exact ⟨fun eq => False.elim (definite eq.symm),
        fun ⟨eq, all⟩ => False.elim (disagree (fun k hk => (all k hk).trans eq.symm))⟩

theorem evidence_refines (old fresh : List History) (c : Certainty)
    (definite : c ≠ .unknown) (known : classify old = c)
    (live : fresh ≠ []) (subset : fresh ⊆ old) : classify fresh = c :=
  (definite_iff fresh c definite).mpr ⟨live,
    fun h hh => ((definite_iff old c definite).mp known).2 h (subset hh)⟩

def lostReply : List History :=
  [.neverStarted, .startedWithoutEffect, .partiallyApplied, .completedReturn, .completedDeclaredError]

theorem lost_reply_unknown : classify lostReply = .unknown := by decide

theorem partial_effect_possible :
    classify [.startedWithoutEffect, .partiallyApplied] = .notCompleted := by decide

theorem declared_error_completed :
    classify [.completedReturn, .completedDeclaredError] = .completed := by decide

/-- The v1 fault relation. A recognized fault can never certify completion. -/
def legalFault (request : Bool) (cause : String) (c : Certainty) : Bool :=
  match cause with
  | "invalid-input" | "revoked" | "admission-failed" | "invalid-invocation" => c == .notStarted
  | "request-failed" | "idempotency-conflict" | "idempotency-fenced" | "precondition-failed" =>
      request && c == .notStarted
  | "invalid-realization-outcome" => !request && c == .unknown
  | "realization-failed" => c == .unknown || (!request && (c == .notStarted || c == .notCompleted))
  | _ => false

theorem no_completed_fault (request : Bool) (cause : String) :
    legalFault request cause .completed = false := by
  unfold legalFault
  split <;> cases request <;> decide

private def codes : List (Certainty × String) :=
  [(.notStarted, "not-started"), (.notCompleted, "not-completed"),
   (.completed, "completed"), (.unknown, "unknown")]

private def causes := ["invalid-input", "revoked", "admission-failed", "invalid-invocation",
  "request-failed", "idempotency-conflict", "idempotency-fenced", "precondition-failed",
  "invalid-realization-outcome", "realization-failed"]

private def matrix : Lean.Json :=
  Lean.Json.mkObj [("version", Lean.toJson 1), ("cases", Lean.toJson (causes.map fun cause =>
    let allowed := fun request => Lean.toJson ((codes.filter fun pair =>
      legalFault request cause pair.1).map Prod.snd)
    Lean.Json.mkObj [("cause", Lean.toJson cause), ("direct", allowed false), ("request", allowed true)]))]

-- Executed fixture comparison, separate from the kernel proofs.
#eval show IO Unit from do
  let file := "../tests/conformance/v1/fault-legality.json"
  let actual ← IO.ofExcept (Lean.Json.parse (← IO.FS.readFile file))
  unless actual == matrix do
    throw (IO.userError s!"fault legality mismatch in {file}, model predicts {matrix.compress}")

#print axioms definite_iff
#print axioms evidence_refines
#print axioms lost_reply_unknown
#print axioms partial_effect_possible
#print axioms declared_error_completed
#print axioms no_completed_fault
end Boundary
