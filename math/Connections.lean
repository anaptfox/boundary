import BoundaryExploration
import InformationPlanning

namespace BoundaryConnections
open InformationPlanning BoundaryExploration

variable {S A T : Type} (p : Problem S A T)

/-- The action must be enabled, have an outcome and preserve safety for every outcome. -/
def good (s : S) (a : A) : Prop :=
  p.safe s ∧ p.enabled s a ∧ (∃ t, p.next s a t) ∧ (∀ t, p.next s a t → p.safe t)

theorem safe_iff_robust (B : Belief S) (a : A) :
    SafeAction p B a ↔ RobustChoice B (good p) a := Iff.rfl

/-- A truthful observation can retain every previously safe choice. -/
theorem branch_preserves_safe_action (B : Belief S) (test : T) (answer : Bool)
    (a : A) (h : SafeAction p B a) : SafeAction p (Branch p B test answer) a :=
  information_expands_choices (old := B) (fresh := Branch p B test answer)
    (good := good p) (fun _ hs => hs.1) h

#print axioms safe_iff_robust
#print axioms branch_preserves_safe_action
end BoundaryConnections
