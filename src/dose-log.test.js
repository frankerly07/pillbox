import { describe, it, expect } from "vitest";
import { commitAdministration, supplyUsed, doseHistory, historyNoun, historyCount, reviseSupplyEntry, isManualSupplyEntry } from "./dose-log.js";
import { doseAnchors, dosesOn, normalizeMed, scheduledOn, supplyPerDose, doseKey, dayKey } from "./model.js";

const NOW = new Date(2026, 10, 4, 12, 0).getTime(); // Wed 4 Nov 2026 noon
const actor = { uid: "me", name: "Me", uiRole: "patient" };

function pills(stock = 10) {
  return {
    id: "p", ownerUid: "me", name: "Me",
    meds: [normalizeMed({ id: "a", name: "A", perDose: "2 tablets", times: ["08:00", "20:00"], stock, schedule: { kind: "daily" }, doseAmount: 2, doseUnit: "pills", supplyUnit: "pills", type: "pill" })],
    doses: {}, stockLog: [], doseAudit: [], appliedOps: [], events: { e1: { id: "e1" } },
  };
}
const key = doseKey("a", "2026-11-04", "08:00");
const logCmd = (opId, extra = {}) => ({ opId, kind: "log", medId: "a", key, extra: false, slot: "08:00", day: "2026-11-04", time: "08:00", at: new Date(2026, 10, 4, 8, 14).toISOString(), actor, ...extra });

describe("supplyUsed matches a normal dose and scales an actual amount", () => {
  it("matches supplyPerDose for the configured dose", () => {
    const samples = [
      { type: "pill", doseAmount: 2, doseUnit: "pills", supplyUnit: "pills" },
      { type: "injection", doseAmount: 40, doseUnit: "units", supplyUnit: "pens", perContainer: 4 },
      { type: "injection", doseAmount: 2, doseUnit: "doses", supplyUnit: "vials", perContainer: 10 },
      { type: "infusion", doseAmount: 250, doseUnit: "mL", supplyUnit: "doses" },
      { type: "liquid", doseAmount: 5, doseUnit: "mL", supplyUnit: "mL" },
      { type: "liquid", doseAmount: 5, doseUnit: "mg", supplyUnit: "mL" },
    ];
    for (const med of samples) {
      const m = normalizeMed(med);
      expect(supplyUsed(m, m.doseAmount, m.doseUnit)).toBeCloseTo(supplyPerDose(m));
    }
  });
  it("scales a pen when the actual amount differs, and refuses a unit it can't convert", () => {
    const pen = normalizeMed({ type: "injection", doseAmount: 40, doseUnit: "units", supplyUnit: "pens", perContainer: 4 });
    expect(supplyUsed(pen, 80, "units")).toBeCloseTo(0.5);
    expect(supplyUsed(pen, 40, "mg")).toBeNull();
  });
});

describe("inventory changes exactly once", () => {
  it("a tap deducts the saved amount, a second tap does not", () => {
    const first = commitAdministration(pills(), logCmd("op-1"), NOW);
    expect(first.code).toBe("applied");
    expect(first.delta).toBe(-2);
    expect(first.patient.meds[0].stock).toBe(8);
    expect(first.patient.doses[key]).toMatchObject({ amount: 2, unit: "pills", used: 2, extra: false, status: "taken" });
    const again = commitAdministration(first.patient, logCmd("op-2"), NOW);
    expect(again.code).toBe("already-logged");
    expect(again.delta).toBe(0);
    const retry = commitAdministration(first.patient, logCmd("op-1"), NOW);
    expect(retry.code).toBe("replay");
    expect(retry.delta).toBe(0);
    expect(retry.patient.meds[0].stock).toBe(8);
  });
  it("two plans from the same snapshot would both deduct; applying the second after the first does not", () => {
    const start = pills();
    const a = commitAdministration(start, logCmd("op-a"), NOW);
    const b = commitAdministration(start, logCmd("op-b"), NOW);
    expect(a.delta).toBe(-2);
    expect(b.delta).toBe(-2);
    const after = commitAdministration(a.patient, logCmd("op-b"), NOW);
    expect(after.code).toBe("already-logged");
    expect(a.patient.meds[0].stock).toBe(8);
  });
  it("edits the logged amount from its snapshot and puts the difference back once", () => {
    const logged = commitAdministration(pills(), logCmd("op-1"), NOW).patient;
    const edited = commitAdministration(logged, { opId: "op-e", kind: "edit", medId: "a", key, amount: 3, unit: "pills", at: logged.doses[key].at, actor }, NOW);
    expect(edited.code).toBe("applied");
    expect(edited.delta).toBe(-1);
    expect(edited.patient.meds[0].stock).toBe(7);
    expect(edited.patient.doses[key]).toMatchObject({ amount: 3, used: 3, prescribedAmount: 2 });
    const again = commitAdministration(edited.patient, { opId: "op-e", kind: "edit", medId: "a", key, amount: 5, unit: "pills", at: logged.doses[key].at, actor }, NOW);
    expect(again.code).toBe("replay");
    expect(again.patient.meds[0].stock).toBe(7);
  });
  it("keeps the historical cost if the medicine's dose is edited later", () => {
    const logged = commitAdministration(pills(), logCmd("op-1"), NOW).patient;
    logged.meds[0].doseAmount = 9;
    logged.meds[0].perDose = "9 tablets";
    const timed = commitAdministration(logged, { opId: "op-t", kind: "edit", medId: "a", key, amount: 2, unit: "pills", at: new Date(2026, 10, 4, 8, 40).toISOString(), actor }, NOW);
    expect(timed.delta).toBe(0);
    expect(timed.patient.meds[0].stock).toBe(8);
    expect(timed.patient.meds[0].doseAmount).toBe(9);
    expect(timed.patient.doses[key]).toMatchObject({ amount: 2, used: 2, prescribedAmount: 2, at: new Date(2026, 10, 4, 8, 40).toISOString() });
    const scaled = commitAdministration(timed.patient, { opId: "op-s", kind: "edit", medId: "a", key, amount: 4, unit: "pills", at: timed.patient.doses[key].at, actor }, NOW);
    expect(scaled.patient.doses[key].used).toBe(4);
    expect(scaled.patient.meds[0].stock).toBe(6);
    expect(scaled.patient.meds[0].doseAmount).toBe(9);
    expect(scaled.patient.meds[0].schedule).toEqual(logged.meds[0].schedule);
    expect(scaled.patient.meds[0].times).toEqual(logged.meds[0].times);
  });
  it("removes a log once and restores supply, with an audit snapshot", () => {
    const logged = commitAdministration(pills(), logCmd("op-1"), NOW).patient;
    const removed = commitAdministration(logged, { opId: "op-r", kind: "remove", medId: "a", key, actor }, NOW);
    expect(removed.delta).toBe(2);
    expect(removed.patient.meds[0].stock).toBe(10);
    expect(removed.patient.doses[key]).toBeUndefined();
    expect(removed.patient.doseAudit.at(-1)).toMatchObject({ action: "remove", snapshot: { amount: 2, used: 2 } });
    const again = commitAdministration(removed.patient, { opId: "op-r2", kind: "remove", medId: "a", key, actor }, NOW);
    expect(again.code).toBe("missing");
    expect(again.delta).toBe(0);
    const replayLog = commitAdministration(removed.patient, logCmd("op-1"), NOW);
    expect(replayLog.code).toBe("replay");
    expect(replayLog.patient.meds[0].stock).toBe(10);
    expect(replayLog.patient.doses[key]).toBeUndefined();
  });
  it("does not invent stock when supply isn't tracked", () => {
    const start = pills(null);
    start.meds[0].stock = null;
    const logged = commitAdministration(start, logCmd("op-1"), NOW);
    expect(logged.delta).toBe(0);
    expect(logged.patient.meds[0].stock).toBeNull();
    expect(logged.patient.doses[key].used).toBe(2);
    expect(logged.patient.events.e1).toEqual({ id: "e1" });
  });
});

describe("scheduled corrections vs additional logs", () => {
  const weekly = () => ({
    id: "p", ownerUid: "me",
    meds: [normalizeMed({
      id: "a", name: "Injection", type: "injection", doseAmount: 40, doseUnit: "units", supplyUnit: "pens", perContainer: 4,
      times: ["09:00"], start: "2026-11-02", stock: 2, schedule: { kind: "everyNWeeks", n: 1 },
    })],
    doses: {}, stockLog: [], doseAudit: [], appliedOps: [],
  });
  const mondayKey = doseKey("a", "2026-11-02", "09:00");

  it("a backdated scheduled log re-anchors; an additional log does not", () => {
    const scheduled = commitAdministration(weekly(), {
      opId: "sched", kind: "log", medId: "a", key: mondayKey, extra: false, slot: "09:00",
      day: "2026-11-02", time: "09:00", at: new Date(2026, 10, 3, 9, 30).toISOString(), actor,
    }, NOW);
    expect(scheduled.patient.meds[0].stock).toBeCloseTo(1.75);
    expect(doseAnchors(scheduled.patient.meds[0], scheduled.patient.doses)).toHaveLength(1);
    const tue = new Date(2026, 10, 10, 12);
    expect(scheduledOn(scheduled.patient.meds[0], tue, scheduled.patient.doses).map(s => s.time)).toEqual(["09:30"]);

    const extra = commitAdministration(scheduled.patient, {
      opId: "add", kind: "log", medId: "a", extra: true, amount: 40, unit: "units",
      at: new Date(2026, 10, 4, 10, 0).toISOString(), actor,
    }, NOW);
    expect(extra.patient.meds[0].stock).toBeCloseTo(1.5);
    expect(doseAnchors(extra.patient.meds[0], extra.patient.doses)).toHaveLength(1);
    expect(scheduledOn(extra.patient.meds[0], tue, extra.patient.doses).map(s => s.time)).toEqual(["09:30"]);
    const extraKey = extra.key;
    expect(extra.patient.doses[extraKey].extra).toBe(true);

    const movedExtra = commitAdministration(extra.patient, {
      opId: "add-time", kind: "edit", medId: "a", key: extraKey, amount: 40, unit: "units",
      at: new Date(2026, 10, 5, 8, 0).toISOString(), actor,
    }, new Date(2026, 10, 5, 18).getTime());
    expect(doseAnchors(movedExtra.patient.meds[0], movedExtra.patient.doses)).toHaveLength(1);
    expect(scheduledOn(movedExtra.patient.meds[0], tue, movedExtra.patient.doses).map(s => s.time)).toEqual(["09:30"]);

    const movedSched = commitAdministration(movedExtra.patient, {
      opId: "sched-time", kind: "edit", medId: "a", key: mondayKey, amount: 40, unit: "units",
      at: new Date(2026, 10, 3, 10, 0).toISOString(), actor,
    }, new Date(2026, 10, 5, 18).getTime());
    expect(scheduledOn(movedSched.patient.meds[0], new Date(2026, 10, 10, 12), movedSched.patient.doses).map(s => s.time)).toEqual(["10:00"]);
    expect(movedSched.patient.meds[0].schedule.fixed).toBeUndefined();
    expect(movedSched.patient.doses[mondayKey].extra).toBe(false);
  });

  it("Keep fixed schedule ignores both the scheduled log and an additional log", () => {
    const start = weekly();
    start.meds[0].schedule = { kind: "everyNWeeks", n: 1, fixed: true };
    const scheduled = commitAdministration(start, {
      opId: "sched", kind: "log", medId: "a", key: mondayKey, extra: false, slot: "09:00",
      day: "2026-11-02", time: "09:00", at: new Date(2026, 10, 3, 9, 30).toISOString(), actor,
    }, NOW);
    const extra = commitAdministration(scheduled.patient, {
      opId: "add", kind: "log", medId: "a", extra: true, at: new Date(2026, 10, 4, 9, 30).toISOString(), actor,
    }, NOW);
    expect(doseAnchors(extra.patient.meds[0], extra.patient.doses)).toEqual([]);
    expect(scheduledOn(extra.patient.meds[0], new Date(2026, 10, 9, 12), extra.patient.doses).map(s => s.time)).toEqual(["09:00"]);
    expect(scheduledOn(extra.patient.meds[0], new Date(2026, 10, 10, 12), extra.patient.doses)).toEqual([]);
  });

  it("skip keeps the slot on the schedule; removing a log does not delete the schedule", () => {
    const start = pills();
    const skipped = commitAdministration(start, { opId: "sk", kind: "skip", medId: "a", key, day: "2026-11-04", time: "08:00", slot: "08:00", actor }, NOW);
    expect(skipped.patient.meds[0].stock).toBe(10);
    expect(skipped.patient.meds[0].times).toEqual(["08:00", "20:00"]);
    const shown = dosesOn(new Date(2026, 10, 4, 12), skipped.patient.meds, skipped.patient.doses, { now: NOW });
    expect(shown.find(d => d.key === key).status).toBe("skipped");
    const logged = commitAdministration(pills(), logCmd("op-1"), NOW).patient;
    const removed = commitAdministration(logged, { opId: "rm", kind: "remove", medId: "a", key, actor }, NOW);
    expect(removed.patient.meds[0].times).toEqual(["08:00", "20:00"]);
    const again = dosesOn(new Date(2026, 10, 4, 12), removed.patient.meds, removed.patient.doses, { now: NOW });
    expect(again.find(d => d.time === "08:00").status).toBe("missed");
  });

  it("refuses a future time and leaves inventory unchanged", () => {
    const res = commitAdministration(pills(), logCmd("op-f", { at: new Date(NOW + 2 * 3600000).toISOString() }), NOW);
    expect(res.code).toBe("future");
    expect(res.delta).toBe(0);
  });
});

describe("backdated additional treatment", () => {
  it("records the earlier time without moving a daily schedule", () => {
    const start = pills();
    const res = commitAdministration(start, {
      opId: "back", kind: "log", medId: "a", extra: true, amount: 2, unit: "pills",
      at: new Date(2026, 10, 1, 21, 5).toISOString(), actor,
    }, NOW);
    expect(res.patient.doses[res.key]).toMatchObject({ extra: true, day: "2026-11-01", time: "21:05", amount: 2 });
    expect(dayKey(new Date(2026, 10, 4))).toBe("2026-11-04");
    const today = dosesOn(new Date(NOW), res.patient.meds, res.patient.doses, { now: NOW });
    expect(today.map(d => d.time)).toEqual(["08:00", "20:00"]);
    expect(res.patient.meds[0].stock).toBe(8);
  });
});

describe("doseHistory counts and groups taken treatments", () => {
  const shot = () => {
    const p = {
      id: "p", ownerUid: "me", name: "Me",
      meds: [normalizeMed({ id: "s", name: "Shot", type: "injection", doseAmount: 40, doseUnit: "units", supplyUnit: "pens", perContainer: 4, stock: 5, times: ["08:00"], schedule: { kind: "daily" } })],
      doses: {}, stockLog: [], doseAudit: [], appliedOps: [],
    };
    return p;
  };
  const sKey = day => doseKey("s", day, "08:00");
  const take = (p, opId, day, h, m, extra = {}) => {
    const [y, mo, d] = day.split("-").map(Number);
    const res = commitAdministration(p, { opId, kind: "log", medId: "s", key: sKey(day), slot: "08:00", day, time: "08:00", at: new Date(y, mo - 1, d, h, m).toISOString(), actor, ...extra }, NOW);
    expect(res.code).toBe("applied");
    return res.patient;
  };

  it("is empty with no logs", () => {
    const p = shot();
    expect(doseHistory(p.meds[0], p.doses)).toEqual({ total: 0, days: [] });
    expect(doseHistory(p.meds[0], undefined)).toEqual({ total: 0, days: [] });
  });

  it("groups by day, newest first, and skips skipped and removed logs", () => {
    let p = shot();
    p = take(p, "o1", "2026-11-02", 8, 5);
    p = take(p, "o2", "2026-11-03", 8, 10);
    p = take(p, "o3", "2026-11-03", 21, 30, { extra: true, amount: 10, unit: "units" });
    p = take(p, "o4", "2026-11-04", 8, 0);
    p = commitAdministration(p, { opId: "o5", kind: "skip", medId: "s", key: sKey("2026-11-01"), day: "2026-11-01", time: "08:00", actor }, NOW).patient;
    p = commitAdministration(p, { opId: "o6", kind: "remove", medId: "s", key: sKey("2026-11-04"), actor }, NOW).patient;
    const h = doseHistory(p.meds[0], p.doses);
    expect(h.total).toBe(3);
    expect(h.days.map(d => d.day)).toEqual(["2026-11-03", "2026-11-02"]);
    expect(h.days[0].entries.map(e => [e.time, e.amount, e.extra])).toEqual([["21:30", "10 units", true], ["08:10", "40 units", false]]);
    expect(h.days[1].entries.map(e => e.time)).toEqual(["08:05"]);
  });

  it("shows the corrected amount after an edit and ignores other medicines", () => {
    let p = shot();
    p = take(p, "o1", "2026-11-03", 8, 0);
    p = commitAdministration(p, { opId: "o2", kind: "edit", medId: "s", key: sKey("2026-11-03"), amount: 36, unit: "units", at: new Date(2026, 10, 3, 8, 0).toISOString(), actor }, NOW).patient;
    p.doses.other = { medId: "zzz", status: "taken", at: new Date(2026, 10, 3, 9, 0).toISOString() };
    const h = doseHistory(p.meds[0], p.doses);
    expect(h.total).toBe(1);
    expect(h.days[0].entries[0]).toMatchObject({ amount: "36 units", edited: true });
  });

  it("labels injections as shots and everything else as doses", () => {
    expect(historyNoun({ type: "injection" }).title).toBe("Shot history");
    expect(historyCount({ type: "injection" }, 1)).toBe("1 shot");
    expect(historyCount({ type: "injection" }, 3)).toBe("3 shots");
    expect(historyCount({ type: "pill" }, 2)).toBe("2 doses");
    expect(historyNoun({ type: "infusion" }).title).toBe("Dose history");
    expect(historyCount({}, 0)).toBe("0 doses");
  });
});

function round6(n) { return Math.round(Number(n) * 1e6) / 1e6; }
function expectBalances(patient, medId) {
  const med = patient.meds.find(m => m.id === medId);
  const entries = patient.stockLog.filter(e => e && e.medId === medId).slice()
    .sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.id || "").localeCompare(String(b.id || "")));
  const sum = entries.reduce((s, e) => s + Number(e.delta), 0);
  let running = round6(med.stock - sum);
  for (const e of entries) {
    running = round6(running + Number(e.delta));
    expect(e.after).toBeCloseTo(running);
  }
  expect(med.stock).toBeCloseTo(running);
}

describe("editing and deleting supply history", () => {
  const NOW = new Date(2026, 0, 5, 12).getTime();
  const me = { uid: "me", name: "Ada", uiRole: "patient" };
  function base() {
    return {
      id: "p", ownerUid: "me", name: "Me",
      meds: [
        normalizeMed({ id: "a", name: "Himlibra", type: "injection", doseAmount: 1, doseUnit: "doses", supplyUnit: "pens", times: ["08:00"], stock: 28, schedule: { kind: "daily" } }),
        normalizeMed({ id: "b", name: "Other", type: "pill", doseAmount: 1, doseUnit: "pills", supplyUnit: "pills", times: ["08:00"], stock: 5, schedule: { kind: "daily" } }),
      ],
      doses: { dose1: { medId: "a", status: "taken", at: "2026-01-02T15:00:00.000Z", amount: 1, unit: "doses", used: 1 } },
      stockLog: [
        { id: "s", medId: "a", delta: 30, after: 30, at: "2026-01-01T15:00:00.000Z", reason: "start", by: "patient", byName: "Ada", note: "" },
        { id: "t", medId: "a", delta: -1, after: 29, at: "2026-01-02T15:00:00.000Z", reason: "taken", key: "dose1", by: "patient", byName: "Ada", note: "" },
        { id: "r", medId: "a", delta: 2, after: 31, at: "2026-01-03T15:00:00.000Z", reason: "refill", note: "CVS", by: "caregiver", byName: "Bo" },
        { id: "c", medId: "a", delta: -3, after: 28, at: "2026-01-04T15:00:00.000Z", reason: "adjust", note: "dropped", by: "patient", byName: "Ada" },
        { id: "o", medId: "b", delta: 5, after: 5, at: "2026-01-01T15:00:00.000Z", reason: "start", by: "patient", byName: "Ada" },
      ],
      doseAudit: [], appliedOps: [], events: { e1: { id: "e1" } },
    };
  }
  const edit = (extra = {}) => ({ opId: "edit-1", kind: "edit", medId: "a", entryId: "r", delta: 5, at: "2026-01-03T15:00:00.000Z", note: "pharmacy", actor: me, ...extra });

  it("treats refills and corrections as manual, and treatment lines as dose-linked", () => {
    const p = base();
    expect(isManualSupplyEntry(p.stockLog[2])).toBe(true);
    expect(isManualSupplyEntry(p.stockLog[3])).toBe(true);
    expect(isManualSupplyEntry(p.stockLog[1])).toBe(false);
    expect(isManualSupplyEntry({ reason: "removed", medId: "a", delta: 1 })).toBe(false);
  });

  it("changes a refill amount and rebuilds the running balances and the count", () => {
    const start = base();
    const res = reviseSupplyEntry(start, edit(), NOW);
    expect(res.code).toBe("applied");
    expect(res.stock).toBe(31);
    expect(res.patient.meds[0].stock).toBe(31);
    expect(res.patient.meds[1].stock).toBe(5);
    const refill = res.patient.stockLog.find(e => e.id === "r");
    expect(refill).toMatchObject({ delta: 5, after: 34, note: "pharmacy", by: "caregiver", byName: "Bo", editedBy: "patient", editedByName: "Ada" });
    expect(refill.editedAt).toBe(new Date(NOW).toISOString());
    expect(res.patient.stockLog.find(e => e.id === "s").after).toBe(30);
    expect(res.patient.stockLog.find(e => e.id === "t")).toMatchObject({ delta: -1, after: 29, key: "dose1" });
    expect(res.patient.stockLog.find(e => e.id === "c").after).toBe(31);
    expect(res.patient.stockLog.find(e => e.id === "o")).toEqual(start.stockLog[4]);
    expect(res.patient.doses).toEqual(start.doses);
    expect(res.patient.events).toEqual(start.events);
    expectBalances(res.patient, "a");
    expect(start.meds[0].stock).toBe(28);
    const again = reviseSupplyEntry(res.patient, edit({ delta: 9, note: "nope" }), NOW);
    expect(again.code).toBe("replay");
    expect(again.patient.meds[0].stock).toBe(31);
    expect(again.patient.stockLog.find(e => e.id === "r").note).toBe("pharmacy");
  });

  it("moves a refill earlier and recomputes left-balances without changing the count", () => {
    const res = reviseSupplyEntry(base(), edit({ delta: 2, note: "CVS", at: "2025-12-15T15:00:00.000Z" }), NOW);
    expect(res.patient.meds[0].stock).toBe(28);
    const order = res.patient.stockLog.filter(e => e.medId === "a").slice().sort((a, b) => a.at.localeCompare(b.at)).map(e => [e.id, e.after]);
    expect(order).toEqual([["r", 2], ["s", 32], ["t", 31], ["c", 28]]);
    expectBalances(res.patient, "a");
  });

  it("edits a negative correction and deletes an entry, then the count matches the ledger", () => {
    const corrected = reviseSupplyEntry(base(), { opId: "adj", kind: "edit", medId: "a", entryId: "c", delta: -1, at: "2026-01-04T15:00:00.000Z", note: "one dropped", actor: me }, NOW);
    expect(corrected.patient.meds[0].stock).toBe(30);
    expect(corrected.patient.stockLog.find(e => e.id === "c")).toMatchObject({ delta: -1, after: 30, note: "one dropped" });
    expectBalances(corrected.patient, "a");
    const removed = reviseSupplyEntry(corrected.patient, { opId: "del", kind: "delete", medId: "a", entryId: "r", actor: me }, NOW);
    expect(removed.code).toBe("applied");
    expect(removed.patient.stockLog.find(e => e.id === "r")).toBeUndefined();
    expect(removed.patient.meds[0].stock).toBe(28);
    expect(removed.patient.stockLog.find(e => e.id === "t").after).toBe(29);
    expect(removed.patient.stockLog.find(e => e.id === "c").after).toBe(28);
    expect(removed.patient.meds[1].stock).toBe(5);
    expectBalances(removed.patient, "a");
    expectBalances(removed.patient, "b");
  });

  it("refuses dose-linked lines, future times, negative refills, and a missing entry", () => {
    const start = base();
    const linked = reviseSupplyEntry(start, edit({ entryId: "t", delta: -2 }), NOW);
    expect(linked.code).toBe("dose-linked");
    expect(linked.patient).toBeUndefined();
    const future = reviseSupplyEntry(start, edit({ at: new Date(NOW + 2 * 3600000).toISOString() }), NOW);
    expect(future.code).toBe("future");
    const negative = reviseSupplyEntry(start, edit({ delta: -4 }), NOW);
    expect(negative.code).toBe("negative");
    expect(reviseSupplyEntry(start, edit({ entryId: "nope" }), NOW).code).toBe("supply-missing");
    expect(reviseSupplyEntry(start, edit({ opId: "" }), NOW).code).toBe("bad-command");
    start.meds[0].stock = null;
    expect(reviseSupplyEntry(start, edit(), NOW).code).toBe("not-tracked");
    expect(base().meds[0].stock).toBe(28);
  });
});

describe("editing a shot from dose history", () => {
  const NOW = new Date(2026, 10, 20, 12).getTime();
  const actor = { uid: "me", name: "Me", uiRole: "patient" };
  const shot = () => ({
    id: "p", ownerUid: "me", name: "Me",
    meds: [normalizeMed({ id: "h", name: "Himlibra", type: "injection", doseAmount: 1, doseUnit: "doses", supplyUnit: "pens", times: ["08:00"], stock: 3, start: "2026-11-04", schedule: { kind: "everyNWeeks", n: 2 } })],
    doses: {}, stockLog: [], doseAudit: [], appliedOps: [],
  });
  const keyFor = day => doseKey("h", day, "08:00");
  const take = (p, opId, day, h, m) => {
    const [y, mo, d] = day.split("-").map(Number);
    const res = commitAdministration(p, { opId, kind: "log", medId: "h", key: keyFor(day), slot: "08:00", day, time: "08:00", at: new Date(y, mo - 1, d, h, m).toISOString(), actor }, NOW);
    expect(res.code).toBe("applied");
    return res.patient;
  };

  it("changes the date, time, and amount, and removing it puts the supply back", () => {
    let p = shot();
    p = take(p, "o1", "2026-11-04", 8, 0);
    p = take(p, "o2", "2026-11-18", 8, 5);
    expect(p.meds[0].stock).toBe(1);
    const first = keyFor("2026-11-04");
    const edited = commitAdministration(p, {
      opId: "o3", kind: "edit", medId: "h", key: first, amount: 2, unit: "doses",
      at: new Date(2026, 10, 5, 9, 30).toISOString(), actor,
    }, NOW);
    expect(edited.code).toBe("applied");
    expect(edited.patient.meds[0].stock).toBe(0);
    expect(edited.patient.doses[first]).toMatchObject({ amount: 2, unit: "doses", used: 2, editedBy: "Me" });
    const history = doseHistory(edited.patient.meds[0], edited.patient.doses);
    expect(history.total).toBe(2);
    expect(history.days.map(d => d.day)).toEqual(["2026-11-18", "2026-11-05"]);
    expect(history.days[1].entries[0]).toMatchObject({ key: first, time: "09:30", amount: "2 doses", extra: false, edited: true });
    const net = edited.patient.stockLog.filter(e => e.key === first).reduce((s, e) => s + e.delta, 0);
    expect(net).toBeCloseTo(-2);
    expectBalances(edited.patient, "h");

    const removed = commitAdministration(edited.patient, { opId: "o4", kind: "remove", medId: "h", key: first, actor }, NOW);
    expect(removed.patient.doses[first]).toBeUndefined();
    expect(removed.patient.meds[0].stock).toBe(2);
    const left = doseHistory(removed.patient.meds[0], removed.patient.doses);
    expect(left.total).toBe(1);
    expect(left.days[0].entries[0].key).toBe(keyFor("2026-11-18"));
    expectBalances(removed.patient, "h");
    expect(removed.patient.meds[0].times).toEqual(["08:00"]);
    expect(removed.patient.meds[0].schedule).toEqual(p.meds[0].schedule);
  });
});
