import Std
import Init.Grind.Ordered.Rat
#check Int.le_toNat
#check Rat.le_ceil
#check Rat.lt_div_iff
#check Rat.mul_nonneg
#check Nat.pow_le_pow_right
#check Rat.pow_succ
#check Rat.inv_pos
#check Rat.le_trans
#check Rat.le_of_lt
example (a b : Rat) (ha : 0 < a) (hb : 0 < b) : 1 / (a*b) * a = 1/b := by grind
