import Connections
import Interfaces.Signaling

namespace BoundaryConnections
open InformationPlanning

/-- Encode one Boolean inspection and reply. The policy must use the actual
observation. The caller supplies the admissible worlds and reply alphabet. -/
def game {S A : Type}
    (worlds : List S) (actions : List A)
    (ok : S → A → Bool) : Interfaces.Game S Bool A where
  worlds := worlds
  messages := [true, false]
  actions := actions
  good s _ a := ok s a

theorem wins_iff_safe_replies {S A T : Type} (p : Problem S A T) (test : T)
    (worlds : List S) (actions : List A) (reply : Bool → A)
    (ok : S → A → Bool) (exactOk : ∀ s a, ok s a = true ↔ good p s a)
    (listed : ∀ b, reply b ∈ actions) :
    Interfaces.Wins (game worlds actions ok)
      ⟨fun s => p.observe s test, reply⟩ ↔
    ∀ b, SafeAction p (Branch p (fun s => s ∈ worlds) test b) (reply b) := by
  constructor
  · intro win b s hs
    obtain ⟨hw, rfl⟩ := hs
    exact (exactOk _ _).mp (win s hw).2.2
  · intro safe s hw
    refine ⟨?_, listed _, (exactOk _ _).mpr (safe _ s ⟨hw, rfl⟩)⟩
    change p.observe s test ∈ [true, false]
    cases p.observe s test <;> simp

#print axioms wins_iff_safe_replies
end BoundaryConnections
