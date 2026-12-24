import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  checkSupervisorTime,
  parseSupervisorInvolvement,
  supervisorInvolvementLabel,
  SUPERVISION_ONLY_LABEL,
  WORKED_NO_TIME_LABEL,
} from "@/lib/work-orders/supervisor-involvement";
import { checkWorkersReadyForClosure, countedWorkers, isOverseeingSupervisor, workerClosureInput } from "@/lib/work-orders/closure-readiness";
import { parseActualHours } from "@/lib/work-orders/work-time-correction-rules";

const row = (over: Partial<{ worker_assignment_id: string; worker_name: string; worker_role: string; supervisor_involvement: string | null; total_minutes: number; status: string; assignment_status: string; manual_minutes: number }> = {}) => ({
  worker_assignment_id: "a1",
  worker_name: "Sup",
  worker_role: "Supervisor",
  assignment_status: "active",
  status: "Not Started",
  manual_minutes: 0,
  total_minutes: 0,
  supervisor_involvement: null as string | null,
  ...over,
});

describe("Supervisor's Involvement rules", () => {
  it("hours + minutes → minutes and the decimal hours the manual entry takes", () => {
    assert.deepEqual(checkSupervisorTime("", ""), { ok: true, minutes: null });
    assert.deepEqual(checkSupervisorTime("0", "0"), { ok: true, minutes: null }, "0 h 0 min = not known yet");
    const half = checkSupervisorTime("0", "30");
    assert.ok(half.ok && half.minutes === 30 && half.actualHours === "0.5" && half.text === "30 min");
    const ninety = checkSupervisorTime("1", "30");
    assert.ok(ninety.ok && ninety.minutes === 90 && ninety.text === "1 h 30 min");
    assert.equal(checkSupervisorTime("0", "60").ok, false);
    assert.equal(checkSupervisorTime("1.5", "").ok, false);
    assert.equal(checkSupervisorTime("-1", "").ok, false);
  });

  it("every minute 1–59 (and whole hours) round-trips exactly through the manual-entry parser", () => {
    for (let h = 0; h <= 12; h++) {
      for (let m = 0; m < 60; m++) {
        const t = checkSupervisorTime(String(h), String(m));
        if (h === 0 && m === 0) continue;
        assert.ok(t.ok && t.minutes !== null);
        assert.equal(parseActualHours(t.actualHours), h * 60 + m, `${h} h ${m} min`);
      }
    }
  });

  it("labels: Supervision Only vs worked without time; none for other roles or with time", () => {
    assert.equal(supervisorInvolvementLabel(row({ supervisor_involvement: "supervision_only" })), SUPERVISION_ONLY_LABEL);
    assert.equal(supervisorInvolvementLabel(row({ supervisor_involvement: "worked" })), WORKED_NO_TIME_LABEL);
    assert.equal(supervisorInvolvementLabel(row({ supervisor_involvement: "worked", total_minutes: 30 })), null);
    assert.equal(supervisorInvolvementLabel(row({ supervisor_involvement: null })), null, "not stated: no label");
    assert.equal(supervisorInvolvementLabel(row({ worker_role: "Technician", supervisor_involvement: "worked" })), null);
    assert.equal(parseSupervisorInvolvement("bogus"), null);
  });

  it("closure: Supervision Only and not-stated Supervisors with no time are not counted; a working one is", () => {
    assert.equal(isOverseeingSupervisor(row({ supervisor_involvement: "supervision_only" })), true);
    assert.equal(isOverseeingSupervisor(row({ supervisor_involvement: null })), true, "old behaviour kept");
    assert.equal(isOverseeingSupervisor(row({ supervisor_involvement: "worked" })), false);
    const tech = row({ worker_assignment_id: "t1", worker_name: "Tech", worker_role: "Technician", assignment_status: "finished", status: "Completed", total_minutes: 60 });
    const ok = checkWorkersReadyForClosure(countedWorkers([row({ supervisor_involvement: "supervision_only" }), tech]).map(workerClosureInput));
    assert.equal(ok.ready, true);
    const blocked = checkWorkersReadyForClosure(countedWorkers([row({ supervisor_involvement: "worked" }), tech]).map(workerClosureInput));
    assert.equal(blocked.ready, false);
    assert.match(blocked.reasons.join(" "), /Supervisor marked as worked, time not recorded yet/);
    assert.doesNotMatch(blocked.reasons.join(" "), /Worker not started/);
  });
});
