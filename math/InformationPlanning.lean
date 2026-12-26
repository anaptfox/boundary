import Std

/- Robust finite contingent planning. No probabilities, fairness, deadlines,
   runtime code, or SDK refinement. Sensing is deterministic, truthful,
   state-preserving and explicitly required to be available and safe.
   An action has nondeterministic outcomes: a winning plan covers ALL of them. -/
namespace InformationPlanning
universe u v w
variable {S : Type u} {A : Type v} {T : Type w}
abbrev Belief (S : Type u) := S → Prop

structure Problem (S : Type u) (A : Type v) (T : Type w) where
  safe : S → Prop
  goal : S → Prop
  enabled : S → A → Prop
  next : S → A → S → Prop
  observe : S → T → Bool
  canInspect : S → T → Prop

inductive Plan (A : Type v) (T : Type w) where
  | stop
  | act (action : A) (rest : Plan A T)
  | inspect (test : T) (yes no : Plan A T)

def Branch (p : Problem S A T) (B : Belief S) (test : T) (answer : Bool) : Belief S :=
  fun s => B s ∧ p.observe s test = answer

def Post (p : Problem S A T) (B : Belief S) (a : A) : Belief S :=
  fun t => ∃ s, B s ∧ p.next s a t

def Inspectable (p : Problem S A T) (B : Belief S) (test : T) : Prop :=
  ∀ s, B s → p.safe s ∧ p.canInspect s test

/-- Non-blocking is explicit: no winning by vacuous absence of outcomes. -/
def SafeAction (p : Problem S A T) (B : Belief S) (a : A) : Prop :=
  ∀ s, B s → p.safe s ∧ p.enabled s a ∧
    (∃ t, p.next s a t) ∧ (∀ t, p.next s a t → p.safe t)

/-- One finite observation-based strategy for all states still possible. -/
def Wins (p : Problem S A T) : Plan A T → Belief S → Prop
  | .stop, B => ∀ s, B s → p.safe s ∧ p.goal s
  | .act a rest, B => SafeAction p B a ∧ Wins p rest (Post p B a)
  | .inspect test yes no, B => Inspectable p B test ∧
      Wins p yes (Branch p B test true) ∧ Wins p no (Branch p B test false)

def Solvable (p : Problem S A T) (B : Belief S) : Prop := ∃ plan, Wins p plan B

/-- Less uncertainty cannot invalidate a fixed robust finite plan. -/
theorem wins_mono (p : Problem S A T) (plan : Plan A T)
    {big small : Belief S} (narrow : ∀ s, small s → big s)
    (win : Wins p plan big) : Wins p plan small :=
  match plan with
  | .stop => fun s hs => win s (narrow s hs)
  | .act _a rest =>
      ⟨fun s hs => win.1 s (narrow s hs),
       wins_mono p rest (fun _ ⟨s, hs, step⟩ => ⟨s, narrow s hs, step⟩) win.2⟩
  | .inspect _test yes no =>
      ⟨fun s hs => win.1 s (narrow s hs),
       wins_mono p yes (fun _ h => ⟨narrow _ h.1, h.2⟩) win.2.1,
       wins_mono p no (fun _ h => ⟨narrow _ h.1, h.2⟩) win.2.2⟩

/-- Exact criterion for existence of a plan beginning with this inspection.
    Impossible observation branches are empty beliefs and may stop vacuously. -/
theorem inspection_iff (p : Problem S A T) (B : Belief S) (test : T) :
    (∃ yes no, Wins p (.inspect test yes no) B) ↔
    Inspectable p B test ∧ Solvable p (Branch p B test true) ∧
      Solvable p (Branch p B test false) :=
  ⟨fun ⟨yes, no, available, wy, wn⟩ => ⟨available, ⟨yes, wy⟩, ⟨no, wn⟩⟩,
   fun ⟨available, ⟨yes, wy⟩, ⟨no, wn⟩⟩ => ⟨yes, no, available, wy, wn⟩⟩

/-- The exact AND/OR recurrence for the finite winning region. -/
theorem solvable_unfold (p : Problem S A T) (B : Belief S) :
    Solvable p B ↔
      (∀ s, B s → p.safe s ∧ p.goal s) ∨
      (∃ a, SafeAction p B a ∧ Solvable p (Post p B a)) ∨
      (∃ test, Inspectable p B test ∧ Solvable p (Branch p B test true) ∧
        Solvable p (Branch p B test false)) :=
  ⟨fun ⟨plan, win⟩ => match plan with
    | .stop => Or.inl win
    | .act a rest => Or.inr (Or.inl ⟨a, win.1, rest, win.2⟩)
    | .inspect test yes no => Or.inr (Or.inr
        ⟨test, win.1, ⟨yes, win.2.1⟩, ⟨no, win.2.2⟩⟩),
   fun h => match h with
    | .inl stop => ⟨.stop, stop⟩
    | .inr (.inl ⟨a, safe, rest, win⟩) => ⟨.act a rest, safe, win⟩
    | .inr (.inr ⟨test, available, ⟨yes, wy⟩, ⟨no, wn⟩⟩) =>
        ⟨.inspect test yes no, available, wy, wn⟩⟩

/-- Every region containing goal beliefs and closed under the two predecessor
    rules contains every finite winning plan: the winning region is least. -/
theorem winning_is_least_closed (p : Problem S A T) (X : Belief S → Prop)
    (stop : ∀ B, (∀ s, B s → p.safe s ∧ p.goal s) → X B)
    (act : ∀ B a, SafeAction p B a → X (Post p B a) → X B)
    (inspect : ∀ B test, Inspectable p B test →
      X (Branch p B test true) → X (Branch p B test false) → X B)
    (plan : Plan A T) {B : Belief S} (win : Wins p plan B) : X B :=
  match plan with
  | .stop => stop B win
  | .act a rest => act B a win.1
      (winning_is_least_closed p X stop act inspect rest win.2)
  | .inspect test yes no => inspect B test win.1
      (winning_is_least_closed p X stop act inspect yes win.2.1)
      (winning_is_least_closed p X stop act inspect no win.2.2)

/-- Empty beliefs represent impossible branches, not real successful worlds. -/
theorem empty_branch_wins (p : Problem S A T) :
    Wins p .stop (fun _ => False) := fun _ impossible => False.elim impossible

/-- Safe physical reachability, independent of what a policy can observe. -/
inductive Reach (p : Problem S A T) : S → S → Prop
  | refl {s} : p.safe s → Reach p s s
  | step {s m t a} : p.safe s → p.enabled s a → p.next s a m →
      Reach p m t → Reach p s t

/-- A guaranteed plan entails a safe physical path from EACH possible state. -/
theorem winning_requires_paths (p : Problem S A T) (plan : Plan A T)
    {B : Belief S} (win : Wins p plan B) {s : S} (possible : B s) :
    ∃ t, Reach p s t ∧ p.goal t :=
  match plan with
  | .stop => ⟨s, .refl (win s possible).1, (win s possible).2⟩
  | .act _a rest =>
      match (win.1 s possible).2.2.1 with
      | ⟨_m, step⟩ =>
        match winning_requires_paths p rest win.2 ⟨s, possible, step⟩ with
        | ⟨t, path, goal⟩ =>
          ⟨t, .step (win.1 s possible).1 (win.1 s possible).2.1 step path, goal⟩
  | .inspect test yes no =>
      match answer : p.observe s test with
      | true => winning_requires_paths p yes win.2.1 ⟨possible, answer⟩
      | false => winning_requires_paths p no win.2.2 ⟨possible, answer⟩

/-- Information cannot manufacture a physically unavailable safe path. -/
theorem impossible_world_blocks_every_plan (p : Problem S A T) (B : Belief S)
    (s : S) (possible : B s)
    (noPath : ∀ t, Reach p s t → ¬ p.goal t) : ¬ Solvable p B :=
  fun ⟨plan, win⟩ =>
    match winning_requires_paths p plan win possible with
    | ⟨t, path, goal⟩ => noPath t path goal

/-- Repeated inspections cannot separate a pair indistinguishable by every test,
    when the pair has no common enabled action and one state is not a goal. -/
theorem indistinguishable_no_plan (p : Problem S A T) (left right : S)
    (notGoal : ¬ p.goal left)
    (conflict : ∀ a, ¬ (p.enabled left a ∧ p.enabled right a))
    (same : ∀ test, p.observe left test = p.observe right test)
    (plan : Plan A T) {B : Belief S} (hl : B left) (hr : B right) :
    ¬ Wins p plan B :=
  match plan with
  | .stop => fun win => notGoal (win left hl).2
  | .act a _ => fun win => conflict a ⟨(win.1 left hl).2.1, (win.1 right hr).2.1⟩
  | .inspect test yes no =>
      match answer : p.observe left test with
      | true => fun win => indistinguishable_no_plan p left right notGoal conflict same
          yes ⟨hl, answer⟩ ⟨hr, (same test).symm.trans answer⟩ win.2.1
      | false => fun win => indistinguishable_no_plan p left right notGoal conflict same
          no ⟨hl, answer⟩ ⟨hr, (same test).symm.trans answer⟩ win.2.2

/-- A losing region of beliefs: cannot stop in goal; each admissible intervention
    remains in the region; every available test has a losing possible answer. -/
structure LosingRegion (p : Problem S A T) (bad : Belief S → Prop) : Prop where
  noStop : ∀ B, bad B → ¬ (∀ s, B s → p.safe s ∧ p.goal s)
  actionClosed : ∀ B, bad B → ∀ a, SafeAction p B a → bad (Post p B a)
  inspectionClosed : ∀ B, bad B → ∀ test, Inspectable p B test →
    bad (Branch p B test true) ∨ bad (Branch p B test false)

theorem losing_region_no_plan (p : Problem S A T) (bad : Belief S → Prop)
    (closed : LosingRegion p bad) (plan : Plan A T) {B : Belief S} (inside : bad B) :
    ¬ Wins p plan B :=
  match plan with
  | .stop => closed.noStop B inside
  | .act a rest => fun win =>
      losing_region_no_plan p bad closed rest (closed.actionClosed B inside a win.1) win.2
  | .inspect test yes no => fun win =>
      match closed.inspectionClosed B inside test win.1 with
      | .inl hy => losing_region_no_plan p bad closed yes hy win.2.1
      | .inr hn => losing_region_no_plan p bad closed no hn win.2.2

/-- Completeness of the losing-region certificate for THIS finite-plan semantics.
    Classical reasoning chooses a losing observation branch when both cannot win.
    This is a characterization, not an algorithm for finding the region. -/
theorem unsolvable_is_losing_region (p : Problem S A T) :
    LosingRegion p (fun B => ¬ Solvable p B) :=
  ⟨fun _ bad stop => bad ⟨.stop, stop⟩,
   fun _ bad a safe ⟨rest, win⟩ => bad ⟨.act a rest, safe, win⟩,
   fun B bad test available =>
     match Classical.em (Solvable p (Branch p B test true)) with
     | .inl ⟨yes, wy⟩ => Or.inr (fun ⟨no, wn⟩ =>
         bad ⟨.inspect test yes no, available, wy, wn⟩)
     | .inr impossible => Or.inl impossible⟩

theorem no_plan_iff_losing_region (p : Problem S A T) (B : Belief S) :
    (¬ Solvable p B) ↔ ∃ bad, LosingRegion p bad ∧ bad B :=
  ⟨fun h => ⟨fun C => ¬ Solvable p C, unsolvable_is_losing_region p, h⟩,
   fun ⟨bad, closed, inside⟩ ⟨plan, win⟩ =>
     losing_region_no_plan p bad closed plan inside win⟩

/- Example 1: hidden fault, targeted repair, informative vs blind sensor.
   some true / some false are faults; none is repaired. -/
def repair (informative : Bool) : Problem (Option Bool) Bool Unit where
  safe := fun _ => True
  goal := fun s => s = none
  enabled := fun s a => s = some a
  next := fun s a t => s = some a ∧ t = none
  observe := fun s _ => if informative then s.getD false else false
  canInspect := fun _ _ => True

def unknownFault : Belief (Option Bool) := fun s => ∃ b, s = some b

theorem branch_identifies_fault {s : Option Bool} {a : Bool}
    (h : Branch (repair true) unknownFault () a s) : s = some a :=
  match h.1 with
  | ⟨_b, hb⟩ => hb.trans (congrArg some
      ((congrArg (fun z : Option Bool => z.getD false) hb).symm.trans h.2))

theorem targeted_repair_wins (a : Bool) :
    Wins (repair true) (.act a .stop) (Branch (repair true) unknownFault () a) :=
  ⟨fun _s h => ⟨True.intro, branch_identifies_fault h,
      ⟨none, branch_identifies_fault h, rfl⟩, fun _ _ => True.intro⟩,
   fun _ ⟨_, _, step⟩ => ⟨True.intro, step.2⟩⟩

theorem diagnosis_then_repair_wins :
    Wins (repair true) (.inspect () (.act true .stop) (.act false .stop)) unknownFault :=
  ⟨fun _ _ => ⟨True.intro, True.intro⟩, targeted_repair_wins true, targeted_repair_wins false⟩

theorem blind_sensor_no_plan : ¬ Solvable (repair false) unknownFault :=
  fun ⟨plan, win⟩ => indistinguishable_no_plan (repair false) (some true) (some false)
    (fun h => nomatch (show (some true : Option Bool) = none from h))
    (fun _ h => Bool.noConfusion (Option.some.inj (h.1.trans h.2.symm)))
    (fun _ => rfl) plan ⟨true, rfl⟩ ⟨false, rfl⟩ win

/-- No first repair is safe before diagnosis, even with the useful sensor. -/
theorem diagnosis_is_needed (a : Bool) : ¬ SafeAction (repair true) unknownFault a :=
  fun h => Bool.noConfusion (Option.some.inj
    ((h (some true) ⟨true, rfl⟩).2.1.trans ((h (some false) ⟨false, rfl⟩).2.1).symm))

/-- Accurate information is useless if acquiring it is unavailable. -/
def forbiddenDiagnosis : Problem (Option Bool) Bool Unit :=
  { repair true with canInspect := fun _ _ => False }

theorem forbidden_diagnosis_no_plan : ¬ Solvable forbiddenDiagnosis unknownFault :=
  fun ⟨plan, win⟩ => match plan with
  | .stop => nomatch (show (some true : Option Bool) = none from
      (win (some true) ⟨true, rfl⟩).2)
  | .act a _ => diagnosis_is_needed a win.1
  | .inspect _ _ _ => (win.1 (some true) ⟨true, rfl⟩).2

/-- Every faulty world is physically repairable even with a useless sensor. -/
theorem each_fault_has_path (b : Bool) : Reach (repair false) (some b) none :=
  .step True.intro rfl ⟨rfl, rfl⟩ (.refl True.intro)

/- Control-relevant information need not identify the full state.
   The extra hidden bit is never observed and does not affect repair. -/
def repairWithNoise : Problem (Option Bool × Bool) Bool Unit where
  safe := fun _ => True
  goal := fun s => s.1 = none
  enabled := fun s a => s.1 = some a
  next := fun s a t => s.1 = some a ∧ t = (none, s.2)
  observe := fun s _ => s.1.getD false
  canInspect := fun _ _ => True

def unknownFaultAndNoise : Belief (Option Bool × Bool) := fun s => unknownFault s.1

theorem noise_branch_repair_wins (a : Bool) :
    Wins repairWithNoise (.act a .stop) (Branch repairWithNoise unknownFaultAndNoise () a) :=
  ⟨fun s h =>
    let identified := branch_identifies_fault (s := s.1) h
    ⟨True.intro, identified, ⟨(none, s.2), identified, rfl⟩, fun _ _ => True.intro⟩,
   fun _ ⟨_, _, step⟩ => ⟨True.intro, congrArg Prod.fst step.2⟩⟩

theorem partial_information_suffices :
    Wins repairWithNoise (.inspect () (.act true .stop) (.act false .stop))
      unknownFaultAndNoise :=
  ⟨fun _ _ => ⟨True.intro, True.intro⟩, noise_branch_repair_wins true, noise_branch_repair_wins false⟩

theorem diagnostic_leaves_distinct_worlds_indistinguishable :
    repairWithNoise.observe (some true, false) () =
      repairWithNoise.observe (some true, true) () ∧
    (some true, false) ≠ (some true, true) :=
  ⟨rfl, fun h => Bool.noConfusion (congrArg Prod.snd h)⟩

/- Example 2: perfect sensing but an adversary can always retain false.
   true is the goal; either result is possible after every action. -/
def adversarial : Problem Bool Unit Unit where
  safe := fun _ => True
  goal := fun s => s = true
  enabled := fun _ _ => True
  next := fun _ _ _ => True
  observe := fun s _ => s
  canInspect := fun _ _ => True

def containsFalse (B : Belief Bool) : Prop := B false

theorem adversarial_region : LosingRegion adversarial containsFalse :=
  ⟨fun _B bad stop => Bool.noConfusion (stop false bad).2,
   fun _B bad _ _ => ⟨false, bad, True.intro⟩,
   fun _B bad _ _ => Or.inr ⟨bad, rfl⟩⟩

theorem perfect_information_still_no_guarantee :
    ¬ Solvable adversarial (fun s => s = false) :=
  fun ⟨plan, win⟩ =>
    losing_region_no_plan adversarial containsFalse adversarial_region plan (B := fun s => s = false) rfl win

theorem adversarial_goal_is_physically_reachable : Reach adversarial false true :=
  .step (a := ()) True.intro True.intro True.intro (.refl True.intro)

/- Example 3: an irrecoverable state. Even the favorable physical path
   is absent, unlike the adversarial example above. -/
def jammed : Problem Bool Unit Unit where
  safe := fun _ => True
  goal := fun s => s = true
  enabled := fun _ _ => True
  next := fun s _ t => t = s
  observe := fun s _ => s
  canInspect := fun _ _ => True

theorem jammed_reach_identity {s t : Bool} (path : Reach jammed s t) : s = t :=
  match path with
  | .refl _ => rfl
  | .step _ _ same rest => same.symm.trans (jammed_reach_identity rest)

theorem irrecoverable_no_plan : ¬ Solvable jammed (fun s => s = false) :=
  impossible_world_blocks_every_plan jammed (fun s => s = false) false rfl
    (fun _ path goal => Bool.noConfusion ((jammed_reach_identity path).trans goal))

#print axioms unsolvable_is_losing_region
#print axioms no_plan_iff_losing_region
#print axioms diagnosis_is_needed
#print axioms forbidden_diagnosis_no_plan
#print axioms jammed_reach_identity
#print axioms irrecoverable_no_plan
#print axioms solvable_unfold
#print axioms winning_is_least_closed
#print axioms noise_branch_repair_wins
#print axioms partial_information_suffices
#print axioms diagnostic_leaves_distinct_worlds_indistinguishable
#print axioms wins_mono
#print axioms inspection_iff
#print axioms empty_branch_wins
#print axioms winning_requires_paths
#print axioms impossible_world_blocks_every_plan
#print axioms indistinguishable_no_plan
#print axioms losing_region_no_plan
#print axioms branch_identifies_fault
#print axioms targeted_repair_wins
#print axioms diagnosis_then_repair_wins
#print axioms blind_sensor_no_plan
#print axioms each_fault_has_path
#print axioms adversarial_region
#print axioms perfect_information_still_no_guarantee
#print axioms adversarial_goal_is_physically_reachable
end InformationPlanning
