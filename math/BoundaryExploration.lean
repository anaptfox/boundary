import Std

/- A small exploratory model, not a formalization of the SDK.
   State and legal transitions belong to the host. Labels may contain
   caller, interaction, mode, exact input, and realization identity. -/
namespace BoundaryExploration

universe u v
variable {S : Type u} {L : Type v}

abbrev Relation (S : Type u) (L : Type v) := S → L → S → Prop

/-- A finite host execution, with its states and labels retained. -/
inductive Runs (step : Relation S L) : S → List L → S → Prop
  | nil {s} : Runs step s [] s
  | cons {s m t label labels} : step s label m → Runs step m labels t →
      Runs step s (label :: labels) t

/-- Restriction preserves every complete finite execution, not just one call. -/
theorem runs_mono {R Q : Relation S L}
    (h : ∀ {s l t}, R s l t → Q s l t)
    {s t : S} {labels : List L} (run : Runs R s labels t) :
    Runs Q s labels t :=
  match run with
  | .nil => .nil
  | .cons first rest => .cons (h first) (runs_mono h rest)

/-- Local preservation lifts to any finite number of actors and steps. -/
theorem invariant_composes {R : Relation S L} {I : S → Prop}
    (preserve : ∀ (s : S) (l : L) (t : S), I s → R s l t → I t)
    {s t : S} {labels : List L} (run : Runs R s labels t) (initial : I s) : I t :=
  match run with
  | .nil => initial
  | .cons first rest => invariant_composes (I := I) preserve rest (preserve _ _ _ initial first)

/-- Contract, selected surface, state-dependent admission, native execution.
    This abstracts a checked path; it does not establish that real code uses it. -/
structure System (S : Type u) (L : Type v) where
  contract : L → Prop
  surface : L → Prop
  admit : S → L → Prop
  realize : Relation S L

def Step (sys : System S L) : Relation S L :=
  fun s l t => sys.contract l ∧ sys.surface l ∧ sys.admit s l ∧ sys.realize s l t

/-- Adding a restriction cannot introduce an execution. -/
def restrict (sys : System S L) (extra : L → Prop) : System S L :=
  { sys with surface := fun l => sys.surface l ∧ extra l }

theorem restriction_narrows (sys : System S L) (extra : L → Prop)
    {s t : S} {l : L} (h : Step (restrict sys extra) s l t) : Step sys s l t :=
  ⟨h.1, h.2.1.1, h.2.2⟩

theorem restriction_preserves_runs (sys : System S L) (extra : L → Prop)
    {s t : S} {labels : List L} (h : Runs (Step (restrict sys extra)) s labels t) :
    Runs (Step sys) s labels t :=
  runs_mono (restriction_narrows sys extra) h

/-- If admitted realized steps preserve a host invariant, every checked run does.
    This assumption is a genuine host proof obligation, not supplied by schemas. -/
theorem checked_run_preserves (sys : System S L) (I : S → Prop)
    (host : ∀ (s : S) (l : L) (t : S), I s → sys.admit s l → sys.realize s l t → I t)
    {s t : S} {labels : List L} (h : Runs (Step sys) s labels t) (initial : I s) : I t :=
  invariant_composes (I := I) (fun s l t inv step => host s l t inv step.2.2.1 step.2.2.2) h initial

/-- A replacement whose native transitions are included in the old ones
    preserves complete checked traces, with the same other gates. -/
def replaceRealization (sys : System S L) (native : Relation S L) : System S L :=
  { sys with realize := native }

theorem replacement_preserves_runs (sys : System S L) (native : Relation S L)
    (refines : ∀ {s l t}, native s l t → sys.realize s l t)
    {s t : S} {labels : List L}
    (run : Runs (Step (replaceRealization sys native)) s labels t) :
    Runs (Step sys) s labels t :=
  runs_mono (fun step => ⟨step.1, step.2.1, step.2.2.1, refines step.2.2.2⟩) run

/-- Arithmetic needed to compose a decreasing progress budget. -/
theorem budget_step (a b c n : Nat) (h : a + 1 ≤ b) (k : c + n ≤ a) :
    c + (n + 1) ≤ b := by omega

/-- Strict rank decrease bounds the length of every executed finite run.
    It does NOT force a scheduler to take any step. -/
theorem rank_bounds_run {R : Relation S L} (rank : S → Nat)
    (descend : ∀ s l t, R s l t → rank t + 1 ≤ rank s)
    {s t : S} {labels : List L} (run : Runs R s labels t) :
    rank t + labels.length ≤ rank s :=
  match run with
  | .nil => Nat.le_refl _
  | .cons first rest =>
      budget_step _ _ _ _ (descend _ _ _ first) (rank_bounds_run rank descend rest)

/-- If non-goal states always have a possible step, a dead end must be a goal.
    This and a decreasing rank describe host obligations for maximal runs. -/
theorem terminal_is_goal {R : Relation S L} (goal : S → Prop)
    (enabled : ∀ s, ¬ goal s → ∃ l t, R s l t)
    (s : S) (terminal : ∀ l t, ¬ R s l t) : goal s :=
  Classical.byContradiction (fun notGoal =>
    match enabled s notGoal with
    | ⟨l, t, step⟩ => terminal l t step)

/-- A concrete independence example, not a general footprint theorem. -/
def bumpLeft (s : Nat × Nat) : Nat × Nat := (s.1 + 1, s.2)
def bumpRight (s : Nat × Nat) : Nat × Nat := (s.1, s.2 + 1)

theorem independent_updates_commute (s : Nat × Nat) :
    bumpLeft (bumpRight s) = bumpRight (bumpLeft s) := rfl

/-- Two actors reading the same old counter and each writing old+1 lose an update. -/
def stalePair (initial : Nat) : Nat :=
  let firstWrite := initial + 1
  let secondWrite := initial + 1
  let _ := firstWrite
  secondWrite

theorem checked_shapes_do_not_prevent_lost_update : stalePair 0 ≠ (0 + 1) + 1 := by decide

/-- Evidence is a predicate on possible histories; it is not the actual history. -/
def Knows {W : Type u} (evidence fact : W → Prop) : Prop :=
  ∀ w, evidence w → fact w

theorem knowledge_sound {W : Type u} {evidence fact : W → Prop} {actual : W}
    (truthful : evidence actual) (known : Knows evidence fact) : fact actual :=
  known actual truthful

/-- More evidence can eliminate possibilities without losing established facts. -/
theorem evidence_refinement {W : Type u} {old fresh fact : W → Prop}
    (narrow : ∀ w, fresh w → old w) (known : Knows old fact) : Knows fresh fact :=
  fun w h => known w (narrow w h)

/-- A lost reply is consistent with completion and with non-completion. -/
inductive History where
  | completed | notCompleted
  deriving DecidableEq, Repr

def lostReply : History → Prop := fun _ => True
def completed : History → Prop := fun h => h = .completed

theorem lost_reply_does_not_prove_success : ¬ Knows lostReply completed :=
  fun known => History.noConfusion (known .notCompleted True.intro)

theorem lost_reply_does_not_prove_failure :
    ¬ Knows lostReply (fun h => ¬ completed h) :=
  fun known => known .completed True.intro rfl

/-- The same declaration alphabet can support different host workflows. -/
inductive Action where
  | prepare | publish
  deriving DecidableEq, Repr

def prepares : Relation Bool Action :=
  fun s a t => (a = .prepare ∧ t = true) ∨ (a = .publish ∧ s = true ∧ t = s)

def permissive : Relation Bool Action :=
  fun s a t => (a = .prepare ∧ t = true) ∨ (a = .publish ∧ t = s)

theorem permissive_publishes_unprepared : Runs permissive false [.publish] false :=
  .cons (Or.inr ⟨rfl, rfl⟩) .nil

theorem guarded_cannot_publish_unprepared : ¬ Runs prepares false [.publish] false :=
  fun run => match run with
  | .cons (Or.inl h) _ => Action.noConfusion h.1
  | .cons (Or.inr h) _ => Bool.noConfusion h.2.1

/-- Total restriction is safe but can eliminate all progress. -/
theorem restriction_can_block_every_step (sys : System S L) {s t : S} {l : L} :
    ¬ Step (restrict sys (fun _ => False)) s l t :=
  fun h => h.2.1.2

/-- A safe host can stay forever short of its goal. -/
def stopped : Relation Bool Unit := fun _ _ _ => False

theorem stopped_preserves_safety :
    ∀ {s l t}, (fun _ : Bool => True) s → stopped s l t → True :=
  fun _ impossible => False.elim impossible

theorem stopped_run_identity {s t : Bool} {labels : List Unit}
    (run : Runs stopped s labels t) : s = t :=
  match run with
  | .nil => rfl
  | .cons impossible _ => False.elim impossible

theorem stopped_never_reaches_goal {labels : List Unit} :
    ¬ Runs stopped false labels true :=
  fun run => Bool.noConfusion (stopped_run_identity run)

/-- An action must satisfy the condition in every still-possible state.
    Good may include enabledness, safety, and fixed authorization constraints. -/
def RobustChoice (possible : S → Prop) (good : S → L → Prop) (action : L) : Prop :=
  ∀ s, possible s → good s action

/-- Better truthful information can enlarge robust choices without changing good. -/
theorem information_expands_choices {old fresh : S → Prop} {good : S → L → Prop}
    (moreInformation : ∀ s, fresh s → old s) {action : L}
    (safeBefore : RobustChoice old good action) : RobustChoice fresh good action :=
  fun s possible => safeBefore s (moreInformation s possible)

/-- Every state having a good action does not give a uniform good action. -/
theorem pointwise_choice_not_uniform :
    (∀ s : Bool, ∃ a : Bool, s = a) ∧ ¬ (∃ a : Bool, ∀ s : Bool, s = a) :=
  ⟨fun s => ⟨s, rfl⟩,
   fun ⟨_, h⟩ => Bool.noConfusion ((h false).trans (h true).symm)⟩

/-- In this example observing the state restores a robust choice. -/
theorem inspection_restores_choice (actual : Bool) :
    ∃ a : Bool, RobustChoice (fun s => s = actual) (fun s a => s = a) a :=
  ⟨actual, fun _ same => same⟩

#print axioms information_expands_choices
#print axioms pointwise_choice_not_uniform
#print axioms inspection_restores_choice
#print axioms rank_bounds_run
#print axioms terminal_is_goal
#print axioms independent_updates_commute
#print axioms checked_shapes_do_not_prevent_lost_update
#print axioms stopped_run_identity
#print axioms replacement_preserves_runs
#print axioms budget_step
#print axioms restriction_narrows
#print axioms runs_mono
#print axioms invariant_composes
#print axioms restriction_preserves_runs
#print axioms checked_run_preserves
#print axioms knowledge_sound
#print axioms evidence_refinement
#print axioms lost_reply_does_not_prove_success
#print axioms lost_reply_does_not_prove_failure
#print axioms permissive_publishes_unprepared
#print axioms guarded_cannot_publish_unprepared
#print axioms restriction_can_block_every_step
#print axioms stopped_preserves_safety
#print axioms stopped_never_reaches_goal
end BoundaryExploration
