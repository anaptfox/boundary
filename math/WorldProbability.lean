import RetryPlanning
import Interfaces.ProbabilisticWorlds

namespace BoundaryConnections
open ProbabilisticPlanning InformationPlanning Interactive Interactive.Probabilistic

/-- A fixed request with two replies. False means the trial missed.
The newest event is first, as in Interactive.Probabilistic.weight. -/
def misses (n : Nat) : Word Unit Bool := List.replicate n ((), false)

/-- At depth n each unit of kernel weight represents scale n probability.
Only the history before the first success matters. -/
structure Encoding (law : HittingLaw) (k : Kernel Unit Bool) (scale : Nat → Rat) : Prop where
  positive : ∀ n, 0 < scale n
  normalized : ∀ n, ((k (misses n) ((), false) : Rat) +
    k (misses n) ((), true)) * scale n = 1
  follows : ∀ n, law.survival (n+1) =
    law.survival n * ((k (misses n) ((), false) : Rat) * scale n)

def units (scale : Nat → Rat) : Nat → Rat
  | 0 => 1
  | n+1 => units scale n * scale n

variable {law : HittingLaw} {k : Kernel Unit Bool} {scale : Nat → Rat}

theorem survival_weight (enc : Encoding law k scale) (n : Nat) :
    law.survival n = (weight k (misses n) : Rat) * units scale n := by
  induction n with
  | zero => simp [law.initial, misses, weight, units]
  | succ n ih =>
    rw [enc.follows, ih, show misses (n+1) = ((), false) :: misses n from
      List.replicate_succ, weight, units, Rat.natCast_mul]
    grind

theorem first_hit_weight (enc : Encoding law k scale) (n : Nat) :
    firstHit law n = (weight k (((), true) :: misses n) : Rat) * units scale (n+1) := by
  rw [firstHit, enc.follows, survival_weight enc n, weight, units, Rat.natCast_mul]
  have h := enc.normalized n
  have eq := congrArg (fun x => (weight k (misses n) : Rat) * units scale n * x) h
  grind

theorem retry_iff_zero_weight (enc : Encoding law k scale) :
    Solvable (retry law) (fun s => s = some 0) ↔ ∃ n, weight k (misses n) = 0 := by
  have pos (n : Nat) : 0 < units scale n := by
    induction n with
    | zero => exact (by decide : (0 : Rat) < 1)
    | succ n ih => exact Rat.mul_pos ih (enc.positive n)
  rw [retry_solvable_iff, FiniteBound]
  apply exists_congr
  intro n
  rw [survival_weight enc n]
  constructor
  · intro h
    apply Classical.byContradiction
    intro nz
    exact Rat.ne_of_gt (Rat.mul_pos (Rat.natCast_lt_natCast.mpr (Nat.pos_of_ne_zero nz)) (pos n)) h
  · intro h
    simp [h]

theorem fair_encoding : Encoding fairLaw (fun _ _ => 1) (fun _ => 1/2) := by
  constructor
  · intro; grind
  · intro; grind
  · intro n
    rw [fair_survival, fair_survival, Rat.pow_succ]
    simp

#print axioms survival_weight
#print axioms first_hit_weight
#print axioms retry_iff_zero_weight
#print axioms fair_encoding
end BoundaryConnections

namespace BoundaryConnections
open ProbabilisticPlanning InformationPlanning Interactive Interactive.Probabilistic

/-- Agreement on reachable histories through a deadline preserves the chance
of resolution by that deadline. Scales must agree to compare probabilities. -/
theorem resolution_by_deadline {a b : HittingLaw} {k l : Kernel Unit Bool}
    {scale : Nat → Rat} (ka : Encoding a k scale) (lb : Encoding b l scale)
    (d : Nat) (agree : ∀ h, h.length < d → 0 < weight k h → ∀ e, k h e = l h e) :
    hitMassThrough a d = hitMassThrough b d := by
  have equal : a.survival d = b.survival d := by
    rw [survival_weight ka, survival_weight lb,
      prefix_weight k l d agree (misses d) (by simp [misses])]
  have left := finite_probability_conservation a d
  have right := finite_probability_conservation b d
  grind

/-- With agreement at all reachable depths, even different positive scales
preserve whether some finite number of checks guarantees resolution. -/
theorem resolution_plan_transfer {a b : HittingLaw} {k l : Kernel Unit Bool}
    {sa sb : Nat → Rat} (ka : Encoding a k sa) (lb : Encoding b l sb)
    (agree : ∀ h, 0 < weight k h → ∀ e, k h e = l h e) :
    Solvable (retry a) (fun s => s = some 0) ↔
    Solvable (retry b) (fun s => s = some 0) := by
  rw [retry_iff_zero_weight ka, retry_iff_zero_weight lb,
    funext ((history_iff k l).mpr agree)]

#print axioms resolution_by_deadline
#print axioms resolution_plan_transfer
end BoundaryConnections
