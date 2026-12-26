import Certainty
import BoundaryExploration

namespace Boundary.Handoff

/-- Identity correlation is necessary. The candidate must separately pass
schema and outcome validation. A mismatch adds no evidence of completion. -/
def correlate (sent received : List (String × String)) (candidate : List History) :=
  classify (if sent = received then candidate else lostReply)

theorem mismatch_unknown (sent received : List (String × String))
    (mismatch : sent ≠ received) (candidate : List History) :
    correlate sent received candidate = .unknown := by
  simp [correlate, mismatch, lost_reply_unknown]

/-- Relate the SDK certainty classifier to the original knowledge predicate. -/
theorem sound (hs : List History) (c : Certainty) (definite : c ≠ .unknown)
    (h : classify hs = c) :
    BoundaryExploration.Knows (fun w => w ∈ hs) (fun w => observed w = c) :=
  ((definite_iff hs c definite).mp h).2

-- Canonical field order represents a record, independent of JSON key order.
private def pins := ["bindingDigest", "installationId", "interactionId",
  "expectedContractDigest", "actualContractDigest", "mode", "realizationId"]

#eval show IO Unit from do
  let src ← IO.FS.readFile "../tests/conformance/v1/handoff-response.json"
  let doc ← IO.ofExcept (Lean.Json.parse src)
  let rows ← IO.ofExcept (doc.getObjValAs? (Array Lean.Json) "cases")
  unless (← IO.ofExcept (doc.getObjValAs? Nat "version")) == 1 && rows.size == pins.length do
    throw (IO.userError "expected seven v1 response pins")
  let sent := pins.map fun p => (p, if p == "mode" then "direct" else "original")
  let mut seen := []
  for row in rows do
    let field ← IO.ofExcept (row.getObjValAs? String "field")
    let value ← IO.ofExcept (row.getObjValAs? String "replacement")
    let received := sent.map fun (p,v) => (p, if p == field then value else v)
    unless !seen.contains field && correlate sent received [.completedReturn] == .unknown do
      throw (IO.userError s!"invalid or repeated mismatch {field}")
    seen := field :: seen
  IO.println "handoff-response: seven identity mismatches"

#print axioms mismatch_unknown
#print axioms sound
end Boundary.Handoff
