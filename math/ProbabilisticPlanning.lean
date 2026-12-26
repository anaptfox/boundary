import Std
import Init.Grind.Ordered.Rat

/- Elementary rational first-hitting-time laws. A survival function gives
   P(T > n); never is P(T = infinity). Countable continuity is an explicit
   law requirement, with proofs for each example. No general path-space
   measure construction, MDP synthesis, or randomized-policy equivalence. -/
namespace ProbabilisticPlanning

theorem mixed_trans (a b c : Rat) (hab : a ≤ b) (hbc : b < c) : a < c := by grind

/-- A natural strictly larger than any rational, with an explicit witness. -/
theorem rational_lt_natural (x : Rat) : x < ((x.ceil.toNat + 1 : Nat) : Rat) :=
  let bound : x ≤ (x.ceil.toNat : Rat) := Rat.le_trans Rat.le_ceil
    (by simpa only [Rat.intCast_natCast] using
      (Rat.intCast_le_intCast.mpr (Int.self_le_toNat x.ceil)))
  mixed_trans _ _ _ bound (Rat.natCast_lt_natCast.mpr (Nat.lt_succ_self _))

/-- An elementary Archimedean limit. -/
theorem reciprocal_tends_zero (eps : Rat) (heps : 0 < eps) :
    ∃ N : Nat, ∀ n, N ≤ n → 1 / ((n : Rat) + 1) < eps :=
  ⟨(1 / eps).ceil.toNat + 1, fun n hn =>
    let large := rational_lt_natural (1 / eps)
    let ordered := Rat.natCast_le_natCast.mpr hn
    let cross := Rat.mul_lt_mul_of_pos_right
      (show 1 / eps < (n : Rat) + 1 from by grind [Rat.natCast_add]) heps
    let cancel := Rat.div_mul_cancel (a := 1) (Rat.ne_of_gt heps)
    (Rat.div_lt_iff (show 0 < (n : Rat) + 1 from by grind)).mpr
      (by grind only)⟩

theorem rat_mul_left_comm (a b c : Rat) : a * (b*c) = b * (a*c) := by grind

theorem coefficient_step (n q : Rat) (hn : 0 ≤ n) (hq : q ≤ 1) :
    ((n+1)*(1-q)+1)*q ≤ n*(1-q)+1 :=
  let gap : 0 ≤ 1-q := by grind
  let square := Rat.mul_nonneg gap gap
  let weighted := Rat.mul_nonneg (show 0 ≤ n+1 from by grind) square
  by grind only

/-- A polynomial envelope for geometric decay, avoiding analytic libraries. -/
theorem geometric_budget (q : Rat) (hq : 0 ≤ q) (hlt : q < 1) (n : Nat) :
    ((n : Rat)*(1-q)+1)*q^n ≤ 1 :=
  match n with
  | 0 => by simpa only [Rat.pow_zero, Rat.natCast_ofNat, Rat.mul_one, Rat.zero_mul, Rat.zero_add] using (Rat.le_refl (a := 1))
  | n+1 =>
    let previous := geometric_budget q hq hlt n
    let coeff := coefficient_step (n : Rat) q
      (Rat.natCast_le_natCast.mpr (Nat.zero_le n)) (Rat.le_of_lt hlt)
    let weighted := Rat.mul_le_mul_of_nonneg_right coeff (Rat.pow_nonneg (n := n) hq)
    by simpa only [Rat.pow_succ, Rat.natCast_add, Rat.natCast_ofNat, Rat.mul_assoc, Rat.mul_comm, rat_mul_left_comm] using Rat.le_trans weighted previous

theorem geometric_tail_small (r q eps x : Rat)
    (hr : 0 ≤ r) (hq : 0 ≤ q) (hlt : q < 1) (heps : 0 < eps)
    (budget : (r*(1-q)+1)*x ≤ 1)
    (large : 1/(eps*(1-q)) < r+1) : x < eps :=
  let delta : 0 < 1-q := by grind
  let positive := (Rat.mul_pos_iff_of_pos_left heps).mpr delta
  let cross := Rat.mul_lt_mul_of_pos_right large positive
  let cancel := Rat.div_mul_cancel (a := 1) (Rat.ne_of_gt positive)
  let extra := Rat.mul_nonneg (Rat.le_of_lt heps) hq
  let denominatorPositive : 0 < r*(1-q)+1 :=
    let product := Rat.mul_nonneg hr (Rat.le_of_lt delta)
    by grind only
  let gap : 1 < (r*(1-q)+1)*eps := by grind only
  (Rat.mul_lt_mul_left denominatorPositive).mp (mixed_trans _ _ _ budget gap)

/-- Any rational geometric contraction tends to zero. -/
theorem geometric_tends_zero (q : Rat) (hq : 0 ≤ q) (hlt : q < 1)
    (eps : Rat) (heps : 0 < eps) :
    ∃ N : Nat, ∀ n, N ≤ n → q^n < eps :=
  ⟨(1/(eps*(1-q))).ceil.toNat + 1, fun n hn =>
    let large := rational_lt_natural (1/(eps*(1-q)))
    let ordered := Rat.natCast_le_natCast.mpr hn
    geometric_tail_small (n : Rat) q eps (q^n)
      (Rat.natCast_le_natCast.mpr (Nat.zero_le n)) hq hlt heps
      (geometric_budget q hq hlt n)
      (by grind [Rat.natCast_add])⟩

structure HittingLaw where
  survival : Nat → Rat
  never : Rat
  initial : survival 0 = 1
  nonneg : ∀ n, 0 ≤ survival n
  decreases : ∀ n, survival (n+1) ≤ survival n
  never_nonneg : 0 ≤ never
  never_lower : ∀ n, never ≤ survival n
  continuity : ∀ eps : Rat, 0 < eps →
    ∃ N : Nat, ∀ n, N ≤ n → survival n < never + eps

def AlmostSure (law : HittingLaw) : Prop := law.never = 0
def FiniteBound (law : HittingLaw) : Prop := ∃ n, law.survival n = 0

theorem finite_bound_implies_almost_sure (law : HittingLaw)
    (bound : FiniteBound law) : AlmostSure law :=
  match bound with
  | ⟨n, zero⟩ => Rat.le_antisymm (zero ▸ law.never_lower n) law.never_nonneg

/-- Probability one is equivalent to finite-horizon failure tails tending to zero. -/
theorem almost_sure_iff_tails_vanish (law : HittingLaw) :
    AlmostSure law ↔ (∀ eps : Rat, 0 < eps →
      ∃ N : Nat, ∀ n, N ≤ n → law.survival n < eps) :=
  ⟨fun h eps pos =>
      let ⟨N, small⟩ := law.continuity eps pos
      ⟨N, fun n hn => by grind [AlmostSure]⟩,
   fun vanish =>
      Classical.byContradiction (fun notZero =>
        let positive : 0 < law.never := by grind [AlmostSure, law.never_nonneg]
        let ⟨N, small⟩ := vanish law.never positive
        let lower := law.never_lower N
        let upper := small N (Nat.le_refl N)
        by grind [AlmostSure])⟩

/-- First-hit mass is a survival decrement. -/
def firstHit (law : HittingLaw) (n : Nat) : Rat :=
  law.survival n - law.survival (n+1)

theorem first_hit_nonnegative (law : HittingLaw) (n : Nat) : 0 ≤ firstHit law n :=
  let ordered := law.decreases n
  by grind [firstHit]

def hitMassThrough (law : HittingLaw) : Nat → Rat
  | 0 => 0
  | n+1 => hitMassThrough law n + firstHit law n

theorem finite_probability_conservation (law : HittingLaw) (n : Nat) :
    hitMassThrough law n + law.survival n = 1 :=
  match n with
  | 0 => by grind [hitMassThrough, law.initial]
  | n+1 =>
    let previous := finite_probability_conservation law n
    by grind [hitMassThrough, firstHit]

def geometricLaw (q : Rat) (hq : 0 ≤ q) (hlt : q < 1) : HittingLaw where
  survival := fun n => q^n
  never := 0
  initial := Rat.pow_zero q
  nonneg := fun _ => Rat.pow_nonneg hq
  decreases := fun n => by simpa only [Rat.pow_succ, Rat.mul_one]
    using Rat.mul_le_mul_of_nonneg_left (Rat.le_of_lt hlt) (Rat.pow_nonneg (n := n) hq)
  never_nonneg := Rat.le_refl
  never_lower := fun _ => Rat.pow_nonneg hq
  continuity := fun eps pos => by simpa only [Rat.zero_add] using geometric_tends_zero q hq hlt eps pos

theorem geometric_is_almost_sure (q : Rat) (hq : 0 ≤ q) (hlt : q < 1) :
    AlmostSure (geometricLaw q hq hlt) := rfl

theorem geometric_has_no_finite_bound (q : Rat) (hq : 0 < q) (hlt : q < 1) :
    ¬ FiniteBound (geometricLaw q (Rat.le_of_lt hq) hlt) :=
  fun ⟨n, zero⟩ => Rat.ne_of_gt (Rat.pow_pos (n := n) hq) zero

/-- Conditional contraction is enough; independence is not assumed here. -/
theorem survival_geometric_bound (law : HittingLaw) (q : Rat) (hq : 0 ≤ q)
    (contract : ∀ n, law.survival (n+1) ≤ q * law.survival n) (n : Nat) :
    law.survival n ≤ q^n :=
  match n with
  | 0 => by simpa only [Rat.pow_zero, law.initial] using (Rat.le_refl (a := 1))
  | n+1 => by simpa only [Rat.pow_succ, Rat.mul_comm] using
      Rat.le_trans (contract n) (Rat.mul_le_mul_of_nonneg_left
        (survival_geometric_bound law q hq contract n) hq)

theorem uniform_contraction_is_almost_sure (law : HittingLaw) (q : Rat)
    (hq : 0 ≤ q) (hlt : q < 1)
    (contract : ∀ n, law.survival (n+1) ≤ q * law.survival n) : AlmostSure law :=
  (almost_sure_iff_tails_vanish law).mpr (fun eps pos =>
    let ⟨N, small⟩ := geometric_tends_zero q hq hlt eps pos
    ⟨N, fun n hn => mixed_trans _ _ _
      (survival_geometric_bound law q hq contract n) (small n hn)⟩)

theorem reciprocal_positive (n : Nat) : 0 < 1/((n : Rat)+1) :=
  (Rat.lt_div_iff (show 0 < (n : Rat)+1 from by grind)).mpr (by grind)

theorem reciprocals_order (a b : Rat) (ha : 0 < a) (hb : 0 < b) (order : a ≤ b) :
    1/b ≤ 1/a :=
  let positiveA := Rat.inv_pos.mpr ha
  let positiveB := Rat.inv_pos.mpr hb
  let gap : 0 ≤ b-a := by grind
  let product := Rat.mul_nonneg gap (Rat.mul_nonneg (Rat.le_of_lt positiveA) (Rat.le_of_lt positiveB))
  let identity : (b-a)*(a⁻¹*b⁻¹) = 1/a-1/b := by grind
  by grind only

def reciprocal (n : Nat) : Rat := 1/((n : Rat)+1)

theorem reciprocal_decreases (n : Nat) : reciprocal (n+1) ≤ reciprocal n :=
  reciprocals_order ((n : Rat)+1) (((n+1 : Nat) : Rat)+1)
    (by grind) (by grind) (Rat.add_le_add_right.mpr (Rat.natCast_le_natCast.mpr (Nat.le_succ n)))

/-- A family with a tunable positive probability of never hitting the goal. -/
def shiftedLaw (c : Rat) (hc : 0 ≤ c) (hc1 : c ≤ 1) : HittingLaw where
  survival := fun n => c + (1-c)*reciprocal n
  never := c
  initial := by grind [reciprocal]
  nonneg := fun n => Rat.add_nonneg hc
    (Rat.mul_nonneg (show 0 ≤ 1-c from by grind) (Rat.le_of_lt (reciprocal_positive n)))
  decreases := fun n => Rat.add_le_add_left.mpr
    (Rat.mul_le_mul_of_nonneg_left (reciprocal_decreases n) (show 0 ≤ 1-c from by grind))
  never_nonneg := hc
  never_lower := fun n =>
    let product : 0 ≤ (1-c)*reciprocal n := Rat.mul_nonneg (show 0 ≤ 1-c from by grind)
      (Rat.le_of_lt (reciprocal_positive n))
    by grind only
  continuity := fun eps pos =>
    let ⟨N, small⟩ := reciprocal_tends_zero eps pos
    ⟨N, fun n hn =>
      let tiny : reciprocal n < eps := small n hn
      let weighted : (1-c)*reciprocal n ≤ 1*reciprocal n :=
        Rat.mul_le_mul_of_nonneg_right (show 1-c ≤ 1 from by grind)
          (Rat.le_of_lt (reciprocal_positive n))
      by grind only⟩

def slowLaw : HittingLaw := shiftedLaw 0 (by decide) (by decide)
def shrinkingLaw : HittingLaw := shiftedLaw (1/2) (by grind) (by grind)

theorem slow_is_almost_sure : AlmostSure slowLaw := rfl

theorem rat_sub_zero (r : Rat) : r-0 = r := by grind

theorem slow_has_no_finite_bound : ¬ FiniteBound slowLaw :=
  fun ⟨n, zero⟩ =>
    let equal : slowLaw.survival n = reciprocal n :=
      by simp only [slowLaw, shiftedLaw, rat_sub_zero, Rat.one_mul, Rat.zero_add]
    Rat.ne_of_gt (reciprocal_positive n) (equal.symm.trans zero)

theorem shrinking_never_probability : shrinkingLaw.never = 1/2 := rfl

theorem shrinking_is_not_almost_sure : ¬ AlmostSure shrinkingLaw :=
  fun h => (show (1/2 : Rat) ≠ 0 from by grind) h

/-- Conditional success given survival through n rounds. Used only where survival > 0. -/
def conditionalSuccess (law : HittingLaw) (n : Nat) : Rat :=
  firstHit law n / law.survival n

theorem rat_add_two (r : Rat) : r+1+1 = r+2 := by grind

theorem slow_hazard_arithmetic (r : Rat) (hr : 0 ≤ r) :
    (1/(r+1)-1/(r+2))/(1/(r+1)) = 1/(r+2) :=
  let ha : 0 < r+1 := by grind
  let hb : 0 < r+2 := by grind
  by grind

theorem slow_conditional_success (n : Nat) :
    conditionalSuccess slowLaw n = 1/((n : Rat)+2) :=
  by simpa [conditionalSuccess, firstHit, slowLaw, shiftedLaw, reciprocal, Rat.natCast_add, Rat.zero_add, rat_sub_zero, Rat.one_mul, rat_add_two]
    using slow_hazard_arithmetic (n : Rat) (Rat.natCast_le_natCast.mpr (Nat.zero_le n))

theorem shrinking_hazard_arithmetic (r : Rat) (hr : 0 ≤ r) :
    ((1/2+(1-1/2)*(1/(r+1))) - (1/2+(1-1/2)*(1/(r+2)))) /
      (1/2+(1-1/2)*(1/(r+1))) = 1/(r+2)^2 :=
  let ha : 0 < r+1 := by grind
  let hb : 0 < r+2 := by grind
  by grind

theorem shrinking_conditional_success (n : Nat) :
    conditionalSuccess shrinkingLaw n = 1/((n : Rat)+2)^2 :=
  by simpa [conditionalSuccess, firstHit, shrinkingLaw, shiftedLaw, reciprocal, Rat.natCast_add, Rat.zero_add, rat_sub_zero, Rat.one_mul, rat_add_two]
    using shrinking_hazard_arithmetic (n : Rat) (Rat.natCast_le_natCast.mpr (Nat.zero_le n))

/-- A countable first-hit outcome law: some n is the (n+1)st attempt; none is never. -/
def outcomeMass (law : HittingLaw) : Option Nat → Rat
  | none => law.never
  | some n => firstHit law n

theorem outcome_mass_nonnegative (law : HittingLaw) (outcome : Option Nat) :
    0 ≤ outcomeMass law outcome :=
  match outcome with
  | none => law.never_nonneg
  | some n => first_hit_nonnegative law n

/-- Finite partial mass plus the never atom converges to 1, from below. -/
theorem total_probability_normalized (law : HittingLaw) (eps : Rat) (pos : 0 < eps) :
    ∃ N : Nat, ∀ n, N ≤ n →
      1-eps < hitMassThrough law n + law.never ∧ hitMassThrough law n + law.never ≤ 1 :=
  let ⟨N, small⟩ := law.continuity eps pos
  ⟨N, fun n hn =>
    let upper := small n hn
    let lower := law.never_lower n
    let conserve := finite_probability_conservation law n
    by grind only⟩

def fairLaw : HittingLaw := geometricLaw (1/2) (by grind) (by grind)

theorem fair_survival (n : Nat) : fairLaw.survival n = (1/2)^n := rfl

theorem fair_eventually_succeeds : AlmostSure fairLaw := rfl

theorem fair_never_has_a_finite_guarantee : ¬ FiniteBound fairLaw :=
  geometric_has_no_finite_bound (1/2) (by grind) (by grind)

theorem fair_success_by_deadline (n : Nat) : hitMassThrough fairLaw n = 1-(1/2)^n :=
  let conservation := finite_probability_conservation fairLaw n
  let tail := fair_survival n
  by grind only

/-- The conditional hazard and survival recurrence agree wherever conditioning is valid. -/
theorem conditional_survival_recurrence (law : HittingLaw) (n : Nat)
    (positive : 0 < law.survival n) :
    law.survival (n+1) = law.survival n * (1-conditionalSuccess law n) :=
  by grind [conditionalSuccess, firstHit]

theorem slow_each_chance_positive (n : Nat) : 0 < conditionalSuccess slowLaw n :=
  let equal := slow_conditional_success n
  let denominator : 0 < (n : Rat)+2 := by grind
  let pos : 0 < 1/((n : Rat)+2) := (Rat.lt_div_iff denominator).mpr (by grind)
  equal.symm ▸ pos

theorem shrinking_each_chance_positive (n : Nat) : 0 < conditionalSuccess shrinkingLaw n :=
  let equal := shrinking_conditional_success n
  let denominator : 0 < (n : Rat)+2 := by grind
  let pos : 0 < 1/((n : Rat)+2)^2 :=
    (Rat.lt_div_iff (Rat.pow_pos (n := 2) denominator)).mpr (by grind)
  equal.symm ▸ pos

theorem slow_hazard_le_reciprocal (n : Nat) :
    conditionalSuccess slowLaw n ≤ reciprocal n :=
  let ordered := reciprocals_order ((n : Rat)+1) ((n : Rat)+2)
    (by grind) (by grind) (by grind)
  (slow_conditional_success n).symm ▸ ordered

theorem slow_has_no_uniform_success_bound :
    ¬ (∃ eps : Rat, 0 < eps ∧ ∀ n, eps ≤ conditionalSuccess slowLaw n) :=
  fun ⟨eps, positive, lower⟩ =>
    let ⟨N, small⟩ := reciprocal_tends_zero eps positive
    let upper := mixed_trans _ _ _ (slow_hazard_le_reciprocal N) (small N (Nat.le_refl N))
    let contradiction := lower N
    by grind only

theorem shrinking_has_no_finite_bound : ¬ FiniteBound shrinkingLaw :=
  fun bound => shrinking_is_not_almost_sure (finite_bound_implies_almost_sure shrinkingLaw bound)

theorem shifted_almost_sure_iff (c : Rat) (hc : 0 ≤ c) (hc1 : c ≤ 1) :
    AlmostSure (shiftedLaw c hc hc1) ↔ c = 0 := Iff.rfl

#print axioms mixed_trans
#print axioms rational_lt_natural
#print axioms reciprocal_tends_zero
#print axioms rat_mul_left_comm
#print axioms coefficient_step
#print axioms geometric_budget
#print axioms geometric_tail_small
#print axioms geometric_tends_zero
#print axioms finite_bound_implies_almost_sure
#print axioms almost_sure_iff_tails_vanish
#print axioms first_hit_nonnegative
#print axioms finite_probability_conservation
#print axioms geometric_is_almost_sure
#print axioms geometric_has_no_finite_bound
#print axioms survival_geometric_bound
#print axioms uniform_contraction_is_almost_sure
#print axioms reciprocal_positive
#print axioms reciprocals_order
#print axioms reciprocal_decreases
#print axioms slow_is_almost_sure
#print axioms rat_sub_zero
#print axioms slow_has_no_finite_bound
#print axioms shrinking_never_probability
#print axioms shrinking_is_not_almost_sure
#print axioms rat_add_two
#print axioms slow_hazard_arithmetic
#print axioms slow_conditional_success
#print axioms shrinking_hazard_arithmetic
#print axioms shrinking_conditional_success
#print axioms outcome_mass_nonnegative
#print axioms total_probability_normalized
#print axioms fair_survival
#print axioms fair_eventually_succeeds
#print axioms fair_never_has_a_finite_guarantee
#print axioms fair_success_by_deadline
#print axioms conditional_survival_recurrence
#print axioms slow_each_chance_positive
#print axioms shrinking_each_chance_positive
#print axioms slow_hazard_le_reciprocal
#print axioms slow_has_no_uniform_success_bound
#print axioms shrinking_has_no_finite_bound
#print axioms shifted_almost_sure_iff
end ProbabilisticPlanning
