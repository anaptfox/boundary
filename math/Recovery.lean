import RetryPlanning
import Lean.Data.Json

/-! Control recovery for one stable key, after authorization. Steps are atomic.
The journal retains terminal records and grants one apply opportunity. "verified"
means a checked result and persisted receipt. Absence must also be authoritative.
This models the lifecycle, not lease CAS implementation or storage durability. -/
namespace BoundaryRecovery
open ProbabilisticPlanning InformationPlanning BoundaryConnections

inductive Phase where
  | fresh | live | uncertain | completed | fenced
  deriving DecidableEq, Repr

structure State where
  phase : Phase
  calls : Nat
  deriving DecidableEq, Repr

inductive Evidence where
  | missing | verified | absent
  deriving DecidableEq, Repr

inductive Event where
  | execute (lost : Bool)
  | expire
  | reconcile (evidence : Evidence)
  deriving DecidableEq, Repr

/-- A lost response is reported as uncertain even while its lease remains live.
Refusals stutter. The call count records attempts to apply, not durable writes. -/
def step (s : State) : Event → State
  | .execute lost =>
    if s.phase = .fresh then ⟨if lost then .live else .completed, s.calls + 1⟩ else s
  | .expire => if s.phase = .live then { s with phase := .uncertain } else s
  | .reconcile evidence =>
    if s.phase = .uncertain then
      match evidence with
      | .missing => s
      | .verified => { s with phase := .completed }
      | .absent => { s with phase := .fenced }
    else s

def run (s : State) (events : List Event) := events.foldl step s

theorem replay_stutters (s : State) (started : s.phase ≠ .fresh) (lost : Bool) :
    step s (.execute lost) = s := by simp [step, started]

theorem live_refuses_settlement (n : Nat) (e : Evidence) :
    step ⟨.live, n⟩ (.reconcile e) = ⟨.live, n⟩ := rfl

theorem reconcile_never_applies (s : State) (e : Evidence) :
    (step s (.reconcile e)).calls = s.calls := by
  cases e <;> simp [step] <;> split <;> rfl

theorem terminal_stable (s : State) (terminal : s.phase = .fenced ∨ s.phase = .completed)
    (events : List Event) : run s events = s := by
  induction events with
  | nil => rfl
  | cons event rest ih =>
    have stable : step s event = s := by
      cases event <;> rcases terminal with h | h <;> simp [step, h]
    exact (show run (step s event) rest = s by rw [stable]; exact ih)

theorem no_reapplication (s : State) (started : s.phase ≠ .fresh)
    (events : List Event) : (run s events).calls = s.calls := by
  induction events generalizing s with
  | nil => rfl
  | cons event rest ih =>
    have keep : (step s event).phase ≠ .fresh ∧ (step s event).calls = s.calls := by
      cases event with
      | execute lost => rw [replay_stutters s started]; exact ⟨started, rfl⟩
      | expire => simp [step]; split <;> simp [started]
      | reconcile e => cases e <;> simp [step, started] <;> split <;> simp [started]
    exact (ih _ keep.1).trans keep.2

/-- Conditional on an already applied effect with a lost reply, model the
first verified observation by a supplied hitting law. A miss is read-only. -/
def observed : Option Nat → State
  | none => ⟨.completed, 1⟩
  | some _ => ⟨.uncertain, 1⟩

theorem poll_simulates (law : HittingLaw) (s t : Option Nat)
    (possible : (retry law).next s () t) :
    step (observed s) (.reconcile (if t.isNone then .verified else .missing)) = observed t := by
  cases s with
  | none =>
    have h : t = none := possible
    subst t
    rfl
  | some _ => cases t <;> rfl

theorem fair_resolution_gap :
    AlmostSure fairLaw ∧ ¬ Solvable (retry fairLaw) (fun s => s = some 0) ∧
    ∀ events, (run (observed (some 0)) events).calls = 1 :=
  ⟨fair_retry_gap.1, fair_retry_gap.2, no_reapplication _ (by decide)⟩

#print axioms replay_stutters
#print axioms live_refuses_settlement
#print axioms reconcile_never_applies
#print axioms terminal_stable
#print axioms no_reapplication
#print axioms poll_simulates
#print axioms fair_resolution_gap

private def status : Phase → String
  | .completed => "completed"
  | .fenced => "not-applied"
  | .live | .uncertain => "uncertain"
  | .fresh => "not-started"

/-- These two host scenarios supply verified completion after lease expiry.
Expiry alone always leaves a live attempt uncertain. -/
private def expected (lost : Bool) : Lean.Json :=
  let initial := step ⟨.fresh, 0⟩ (.execute lost)
  let replay := step initial (.execute lost)
  let recovered := run replay [.expire, .reconcile .verified]
  Lean.Json.mkObj [
    ("id", if lost then "lost-effect-response" else "completed-replay"),
    ("loseEffectResponse", Lean.toJson lost),
    ("initial", status initial.phase), ("replay", status replay.phase),
    ("afterLeaseExpiry", status recovered.phase), ("applyCalls", Lean.toJson recovered.calls)]

#eval show IO Unit from do
  let data ← IO.FS.readFile "../tests/conformance/v1/control-recovery.json"
  let doc ← IO.ofExcept (Lean.Json.parse data)
  let version ← IO.ofExcept (doc.getObjValAs? Nat "version")
  let rows ← IO.ofExcept (doc.getObjValAs? (Array Lean.Json) "cases")
  unless version == 1 && rows.size == 2 && rows.contains (expected true) &&
      rows.contains (expected false) do
    throw (IO.userError "Control recovery traces disagree with the Lean model")
  IO.println "Control recovery: both shared traces matched"

end BoundaryRecovery
