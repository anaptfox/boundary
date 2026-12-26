import Connections
import ProbabilisticPlanning

namespace BoundaryConnections
open InformationPlanning ProbabilisticPlanning

/-- A pending state counts misses. Completion is absorbing, so extra attempts
in a fixed-length plan are harmless. Only positive-mass outcomes are legal. -/
def retry (law : HittingLaw) : Problem (Option Nat) Unit Unit where
  safe _ := True
  goal s := s = none
  enabled _ _ := True
  next s _ t := match s with
    | none => t = none
    | some n => (t = none ∧ 0 < firstHit law n) ∨
        (t = some (n+1) ∧ 0 < law.survival (n+1))
  observe s _ := s.isNone
  canInspect _ _ := True

def pending (law : HittingLaw) (n : Nat) : Belief (Option Nat) :=
  fun s => s = none ∨ (s = some n ∧ 0 < law.survival n)

def attempts : Nat → Plan Unit Unit
  | 0 => .stop
  | n+1 => .act () (attempts n)

theorem deadline_wins (law : HittingLaw) (k n : Nat)
    (zero : law.survival (n+k) = 0) :
    Wins (retry law) (attempts k) (pending law n) := by
  induction k generalizing n with
  | zero =>
    intro s hs
    rcases hs with h | ⟨_, pos⟩
    · exact ⟨trivial, h⟩
    · exact False.elim ((Rat.ne_of_gt pos) zero)
  | succ k ih =>
    constructor
    · intro s hs
      refine ⟨trivial, trivial, ?_, fun _ _ => trivial⟩
      rcases hs with rfl | ⟨rfl, pos⟩
      · exact ⟨none, rfl⟩
      by_cases live : 0 < law.survival (n+1)
      · exact ⟨some (n+1), Or.inr ⟨rfl, live⟩⟩
      · exact ⟨none, Or.inl ⟨rfl, by unfold firstHit; grind⟩⟩
    · apply wins_mono _ _ _ (ih (n+1) (by rwa [show n+1+k = n+k.succ by omega]))
      rintro t ⟨s, hs, step⟩
      rcases hs with rfl | ⟨rfl, _⟩
      · exact Or.inl step
      · exact Or.imp And.left id step

theorem retry_solvable_iff (law : HittingLaw) :
    Solvable (retry law) (fun s => s = some 0) ↔ FiniteBound law := by
  constructor
  · rintro ⟨plan, win⟩
    apply Classical.byContradiction
    intro unbounded
    let bad : Belief (Option Nat) → Prop := fun B => ∃ n, B (some n)
    have closed : LosingRegion (retry law) bad := by
      constructor
      · rintro B ⟨n, h⟩ stop
        have impossible : some n = none := (stop _ h).2
        cases impossible
      · rintro B ⟨n, h⟩ a _
        have pos := law.nonneg (n+1)
        have nz : law.survival (n+1) ≠ 0 := fun eq => unbounded ⟨_, eq⟩
        exact ⟨n+1, some n, h, Or.inr ⟨rfl, by grind⟩⟩
      · rintro B ⟨n, h⟩ test _
        exact Or.inr ⟨n, h, rfl⟩
    exact losing_region_no_plan _ bad closed plan (B := fun s => s = some 0) ⟨0, rfl⟩ win
  · rintro ⟨k, zero⟩
    refine ⟨attempts k, wins_mono _ _ ?_ (deadline_wins law k 0 (by simpa using zero))⟩
    rintro s rfl
    exact Or.inr ⟨rfl, by rw [law.initial]; decide⟩

theorem fair_retry_gap : AlmostSure fairLaw ∧ ¬ Solvable (retry fairLaw) (fun s => s = some 0) :=
  ⟨fair_eventually_succeeds, fun win => fair_never_has_a_finite_guarantee
    ((retry_solvable_iff fairLaw).mp win)⟩

#print axioms deadline_wins
#print axioms retry_solvable_iff
#print axioms fair_retry_gap
end BoundaryConnections
