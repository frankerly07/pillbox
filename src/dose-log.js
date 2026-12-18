// One administration change and the inventory delta that goes with it.
// Pure: same command + same state => same result. Callers persist only when code is "applied".
// `actor.uiRole` is stored as a label ("patient" / "caregiver"). It is not an access check.
import { normalizeMed, supplyPerDose, supplyTaken, dayKey, hm, CONTAINERS, administrationLabel } from "./model.js";
import { t } from "./i18n.js";

const round6 = n => Math.round(Number(n) * 1e6) / 1e6;
const MAX_OPS = 5000;

function clonePatient(patient) {
  const next = structuredClone(patient || {});
  next.meds = Array.isArray(next.meds) ? next.meds : [];
  next.doses = next.doses && typeof next.doses === "object" ? next.doses : {};
  next.stockLog = Array.isArray(next.stockLog) ? next.stockLog : [];
  next.doseAudit = Array.isArray(next.doseAudit) ? next.doseAudit : [];
  next.appliedOps = Array.isArray(next.appliedOps) ? next.appliedOps : [];
  return next;
}

function fail(code, message) {
  return { ok: false, code, message, delta: 0, key: null, dose: null, stockEntry: null, audit: null };
}

/**
 * Supply consumed by an actual logged amount.
 * The configured dose (amount + unit equal to the medicine) matches supplyPerDose, so a normal tap
 * moves inventory the same way it did before. A different actual amount scales from that cost when
 * the unit is one we can convert. Returns null when the unit can't be counted without guessing.
 */
export function supplyUsed(med, amount, unit) {
  const m = normalizeMed(med);
  const a = Number(amount);
  if (!(a > 0) || !unit) return null;
  if (a === m.doseAmount && unit === m.doseUnit) return round6(supplyPerDose(m));
  if (unit === m.supplyUnit) return round6(a);
  if (CONTAINERS.includes(m.supplyUnit)) {
    const per = m.perContainer || 1;
    if (unit === "doses") return round6(a / per);
    if (unit === m.doseUnit && m.doseAmount > 0) return round6((a / m.doseAmount) / per);
    return null;
  }
  if (m.supplyUnit === "doses") {
    if (unit === "doses") return round6(a);
    if (unit === m.doseUnit && m.doseAmount > 0) return round6(a / m.doseAmount);
    return null;
  }
  return null;
}

function labelOf(actor) {
  return actor && actor.uiRole === "caregiver" ? "caregiver" : "patient";
}

/**
 * @returns {{ok:boolean, code:string, message:string, patient?:object, delta:number, key:?string, removedKey:?string, dose:?object, stockEntry:?object, audit:?object, at?:string}}
 * Codes: applied | replay | already-logged | missing | no-med | bad-command | unconvertible | supply-unit-changed | future | unchanged
 */
export function commitAdministration(patient, cmd = {}, now = Date.now()) {
  const opId = typeof cmd.opId === "string" ? cmd.opId.trim() : "";
  if (!opId) return fail("bad-command", "This change is missing an id, so it was not saved.");
  const original = clonePatient(patient);
  if (original.appliedOps.includes(opId)) {
    return { ok: true, code: "replay", message: "Already saved.", patient: original, delta: 0, key: cmd.key || null, dose: null, stockEntry: null, audit: null };
  }
  const kind = cmd.kind;
  if (!["log", "edit", "remove", "skip"].includes(kind)) return fail("bad-command", "That change isn't recognized.");
  const next = clonePatient(patient);
  const med = next.meds.find(m => m && m.id === cmd.medId);
  if (!med) return fail("no-med", "That medicine isn't on this list.");
  const view = normalizeMed(med);
  const actor = cmd.actor || {};
  const atMs = cmd.at != null ? new Date(cmd.at).getTime() : now;
  if ((kind === "log" || kind === "edit") && !Number.isFinite(atMs)) return fail("bad-command", "That time isn't valid.");
  if ((kind === "log" || kind === "edit") && atMs > now + 60000) return fail("future", "That time hasn't happened yet.");

  let stockEntry = null;
  let audit = null;
  const remember = () => {
    next.appliedOps.push(opId);
    if (next.appliedOps.length > MAX_OPS) next.appliedOps = next.appliedOps.slice(-MAX_OPS);
  };
  // Apply a supply delta once. Stock is not clamped, so a later undo adds back the same number.
  const moveStock = (delta, reason, note, key) => {
    const tracked = typeof med.stock === "number" && Number.isFinite(med.stock);
    const applied = tracked ? round6(delta) : 0;
    if (tracked && applied) med.stock = round6(med.stock + applied);
    if (applied) {
      stockEntry = {
        id: opId, opId, medId: med.id, delta: applied,
        after: tracked ? med.stock : null, reason, note: note || "",
        by: labelOf(actor), byName: actor.name || "", at: new Date(now).toISOString(), key,
      };
      next.stockLog.push(stockEntry);
      next.stockLog = next.stockLog.slice(-500);
    }
    return applied;
  };
  const addAudit = (action, key, snapshot) => {
    audit = { opId, action, key, medId: med.id, at: new Date(now).toISOString(), by: labelOf(actor), byName: actor.name || "", snapshot };
    next.doseAudit.push(audit);
    next.doseAudit = next.doseAudit.slice(-500);
  };
  const done = (code, message, key, delta, extra = {}) => {
    remember();
    return { ok: true, code, message, patient: next, delta, key, dose: key ? next.doses[key] || null : null, stockEntry, audit, ...extra };
  };

  if (kind === "log") {
    const extra = !!cmd.extra;
    const key = extra ? "extra_" + med.id + "_" + opId : cmd.key;
    if (!extra && !key) return fail("bad-command", "Missing the scheduled dose to log.");
    const existing = next.doses[key];
    if (!extra && existing && existing.status === "taken") {
      return { ok: false, code: "already-logged", message: "This scheduled treatment is already logged.", delta: 0, key, at: existing.at, dose: existing, stockEntry: null, audit: null };
    }
    const amount = cmd.amount != null && cmd.amount !== "" ? Number(cmd.amount) : view.doseAmount;
    const unit = cmd.unit || view.doseUnit;
    const used = supplyUsed(view, amount, unit);
    if (used == null) return fail("unconvertible", "That amount can't be counted in the current supply unit. Correct the count on the medicine page instead of guessing.");
    const when = new Date(atMs);
    const prevUsed = existing && existing.status === "taken" ? (Number(existing.used) || 0) : 0;
    const dose = {
      medId: med.id,
      day: extra ? (cmd.day || dayKey(when)) : (cmd.day || existing?.day || dayKey(when)),
      time: extra ? (cmd.time || hm(when)) : (existing?.time || cmd.time || hm(when)),
      slot: extra ? null : (cmd.slot || existing?.slot || cmd.time || hm(when)),
      status: "taken",
      at: when.toISOString(),
      source: cmd.source || "app",
      by: labelOf(actor),
      byName: actor.name || "",
      extra,
      amount, unit, used,
      supplyUnit: view.supplyUnit,
      prescribedAmount: view.doseAmount,
      prescribedUnit: view.doseUnit,
      opId,
    };
    next.doses[key] = dose;
    const delta = moveStock(round6(prevUsed - used), extra ? "additional" : "taken", extra ? "additional treatment" : "", key);
    return done("applied", extra ? "Additional treatment logged." : "Treatment logged.", key, delta);
  }

  if (kind === "edit") {
    const key = cmd.key;
    const existing = key && next.doses[key];
    if (!existing || existing.status !== "taken") return fail("missing", "There isn't a logged treatment to change.");
    const amount = cmd.amount != null && cmd.amount !== "" ? Number(cmd.amount) : (existing.amount != null ? Number(existing.amount) : view.doseAmount);
    const unit = cmd.unit || existing.unit || view.doseUnit;
    const amountSame = existing.amount != null && Number(existing.amount) === Number(amount) && (existing.unit || view.doseUnit) === unit;
    if (existing.supplyUnit && existing.supplyUnit !== view.supplyUnit && !amountSame) {
      return fail("supply-unit-changed", "The supply unit changed after this was logged, so the count can't be adjusted from here. Correct the count on the medicine page.");
    }
    let used;
    if (amountSame && Number.isFinite(Number(existing.used))) used = round6(existing.used);
    else if (existing.unit === unit && Number(existing.amount) > 0 && Number.isFinite(Number(existing.used))) used = round6(Number(existing.used) * (Number(amount) / Number(existing.amount)));
    else {
      used = supplyUsed(view, amount, unit);
      if (used == null) return fail("unconvertible", "That amount can't be counted in the current supply unit. Correct the count on the medicine page instead of guessing.");
    }
    const when = new Date(atMs);
    const prevUsed = Number.isFinite(Number(existing.used)) ? round6(existing.used) : round6(supplyTaken(existing, med));
    const dose = {
      ...existing,
      extra: !!existing.extra,
      amount, unit, used,
      at: when.toISOString(),
      supplyUnit: existing.supplyUnit || view.supplyUnit,
      prescribedAmount: existing.prescribedAmount ?? view.doseAmount,
      prescribedUnit: existing.prescribedUnit ?? view.doseUnit,
      editedAt: new Date(now).toISOString(),
      editedBy: actor.name || "",
      opId,
    };
    if (existing.extra) {
      dose.day = cmd.day || dayKey(when);
      dose.time = cmd.time || hm(when);
      dose.slot = null;
    }
    next.doses[key] = dose;
    const delta = moveStock(round6(prevUsed - used), "edit", "", key);
    addAudit("edit", key, { before: { amount: existing.amount ?? null, unit: existing.unit ?? null, used: prevUsed, at: existing.at }, after: { amount, unit, used, at: dose.at } });
    return done("applied", "Logged treatment updated.", key, delta);
  }

  if (kind === "remove") {
    const key = cmd.key;
    const existing = key && next.doses[key];
    if (!existing) return fail("missing", "That log is already gone.");
    const prevUsed = existing.status === "taken" ? (Number.isFinite(Number(existing.used)) ? round6(existing.used) : round6(supplyTaken(existing, med))) : 0;
    delete next.doses[key];
    const delta = moveStock(prevUsed, "removed", existing.extra ? "additional treatment removed" : "logged treatment removed", key);
    addAudit("remove", key, existing);
    return done("applied", "Logged treatment removed.", null, delta, { removedKey: key });
  }

  // skip: the scheduled slot stays on the schedule as not taken. It does not delete the schedule.
  const key = cmd.key;
  if (!key) return fail("bad-command", "Missing the scheduled dose.");
  const existing = next.doses[key];
  if (existing?.extra) return fail("bad-command", "An additional log is removed, not skipped. Skipping only marks a scheduled dose as not taken.");
  if (existing?.status === "skipped") return done("unchanged", "Already marked skipped.", key, 0);
  const prevUsed = existing?.status === "taken" ? (Number(existing.used) || 0) : 0;
  const when = Number.isFinite(atMs) ? new Date(atMs) : new Date(now);
  next.doses[key] = {
    medId: med.id,
    day: existing?.day || cmd.day || dayKey(when),
    time: existing?.time || cmd.time || hm(when),
    slot: existing?.slot || cmd.slot || existing?.time || cmd.time || null,
    status: "skipped",
    at: when.toISOString(),
    source: cmd.source || "app",
    by: labelOf(actor),
    byName: actor.name || "",
    extra: false,
    used: 0,
    amount: existing?.amount ?? null,
    unit: existing?.unit ?? null,
    opId,
  };
  const delta = moveStock(prevUsed, "undo", "skipped", key);
  addAudit("skip", key, { previousStatus: existing?.status || "open" });
  return done("applied", "Scheduled dose marked skipped.", key, delta);
}

// Reasons written by a dose change. Those lines stay tied to the dose log.
const DOSE_SUPPLY_REASONS = new Set(["taken", "undo", "removed", "edit", "additional", "skip"]);

/** A refill, a count correction, a starting count, or any other line that is not a logged treatment. */
export function isManualSupplyEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.key) return false;
  if (DOSE_SUPPLY_REASONS.has(entry.reason)) return false;
  return true;
}

function supplyNum(n) {
  const x = Number(n);
  return Number.isFinite(x) ? x : 0;
}

function compareSupply(a, b) {
  const at = String(a?.at || "").localeCompare(String(b?.at || ""));
  if (at) return at;
  return String(a?.id || a?.opId || "").localeCompare(String(b?.id || b?.opId || ""));
}

/**
 * Rewrite `after` on this medicine's supply lines so they are a running balance that ends at `finalStock`.
 * Earlier lines keep their deltas. Only the displayed "left" and the order of the math change.
 */
function writeSupplyBalances(stockLog, medId, finalStock) {
  const indexes = [];
  stockLog.forEach((e, i) => { if (e && e.medId === medId) indexes.push(i); });
  const sorted = indexes.slice().sort((i, j) => compareSupply(stockLog[i], stockLog[j]));
  const sum = round6(sorted.reduce((s, i) => s + supplyNum(stockLog[i].delta), 0));
  let running = round6(finalStock - sum);
  for (const i of sorted) {
    running = round6(running + supplyNum(stockLog[i].delta));
    stockLog[i] = { ...stockLog[i], after: running };
  }
}

function supplyFail(code, message) {
  return { ok: false, code, message, stock: null, entryId: null };
}

/**
 * Edit or delete one manual supply-history entry (refill, count correction, starting count)
 * and rebuild the running "left" balances for that medicine.
 * Dose-linked lines are refused: change those through the dose log so the log and the count stay together.
 * The original author (`by` / `byName`) stays. This change is recorded as editedAt / editedBy / editedByName.
 * Same opId is a replay and does not apply twice.
 * @returns {{ok:boolean, code:string, message:string, patient?:object, stock:?number, entryId:?string}}
 * Codes: applied | replay | bad-command | no-med | supply-missing | future | negative | dose-linked | not-tracked
 */
export function reviseSupplyEntry(patient, cmd = {}, now = Date.now()) {
  const opId = typeof cmd.opId === "string" ? cmd.opId.trim() : "";
  if (!opId) return supplyFail("bad-command", "This change is missing an id, so it was not saved.");
  const original = clonePatient(patient);
  if (original.appliedOps.includes(opId)) {
    const med = original.meds.find(m => m && m.id === cmd.medId);
    return { ok: true, code: "replay", message: "Already saved.", patient: original, stock: med && Number.isFinite(med.stock) ? med.stock : null, entryId: cmd.entryId || null };
  }
  const kind = cmd.kind;
  if (kind !== "edit" && kind !== "delete") return supplyFail("bad-command", "That change isn't recognized.");
  const next = clonePatient(patient);
  const med = next.meds.find(m => m && m.id === cmd.medId);
  if (!med) return supplyFail("no-med", "That medicine isn't on this list.");
  if (typeof med.stock !== "number" || !Number.isFinite(med.stock)) return supplyFail("not-tracked", "Supply isn't tracked for this medicine.");
  const entryId = cmd.entryId;
  const idx = next.stockLog.findIndex(e => e && e.medId === med.id && (e.id === entryId || (e.opId && e.opId === entryId)));
  if (idx < 0) return supplyFail("supply-missing", "That supply entry isn't there.");
  const entry = next.stockLog[idx];
  if (!isManualSupplyEntry(entry)) return supplyFail("dose-linked", "This line comes from a logged treatment. Change it from that treatment.");

  const oldDelta = supplyNum(entry.delta);
  let newDelta = oldDelta;
  if (kind === "delete") {
    next.stockLog.splice(idx, 1);
    newDelta = 0;
  } else {
    if (cmd.delta == null || cmd.delta === "" || !Number.isFinite(Number(cmd.delta))) return supplyFail("bad-command", "Enter the amount for this entry.");
    newDelta = round6(cmd.delta);
    if ((entry.reason === "refill" || entry.reason === "start") && newDelta < 0) return supplyFail("negative", "That amount can't be negative.");
    const atMs = new Date(cmd.at).getTime();
    if (!Number.isFinite(atMs)) return supplyFail("bad-command", "That time isn't valid.");
    if (atMs > now + 60000) return supplyFail("future", "That time hasn't happened yet.");
    const actor = cmd.actor || {};
    const note = String(cmd.note ?? entry.note ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 280);
    next.stockLog[idx] = {
      ...entry,
      delta: newDelta,
      at: new Date(atMs).toISOString(),
      note,
      editedAt: new Date(now).toISOString(),
      editedBy: labelOf(actor),
      editedByName: actor.name || "",
    };
  }
  med.stock = round6(med.stock + round6(newDelta - oldDelta));
  writeSupplyBalances(next.stockLog, med.id, med.stock);
  next.appliedOps.push(opId);
  if (next.appliedOps.length > MAX_OPS) next.appliedOps = next.appliedOps.slice(-MAX_OPS);
  return {
    ok: true,
    code: "applied",
    message: kind === "delete" ? "Supply entry deleted." : "Supply entry updated.",
    patient: next,
    stock: med.stock,
    entryId: entryId || null,
  };
}

// ---- shot / dose history ----
/** Injections are "shots"; every other type is counted as "doses". */
export function historyNoun(med) {
  const shot = normalizeMed(med || {}).type === "injection";
  const k = shot ? "shot" : "dose";
  return { shot, one: t("hist." + k + "_one"), many: t("hist." + k + "_other"), title: t("hist." + k + "Title") };
}
/** "1 shot", "3 doses". */
export const historyCount = (med, n) => { const w = historyNoun(med); return n + " " + (n === 1 ? w.one : w.many); };
/**
 * Every treatment actually taken for one medicine, from the dose log: scheduled and additional logs with status "taken".
 * Skipped doses don't count; removed logs are already gone from the log. Edited logs show the corrected amount.
 * Grouped by the local day it was taken, newest day first and newest shot first within a day.
 * @returns {{ total:number, days: Array<{ day:string, entries: Array<{ key:string, at:string, time:string, amount:string, extra:boolean, edited:boolean }> }> }}
 */
export function doseHistory(med, doses) {
  if (!med) return { total: 0, days: [] };
  const entries = [];
  for (const [key, d] of Object.entries(doses || {})) {
    if (!d || d.medId !== med.id || d.status !== "taken" || !d.at) continue;
    const when = new Date(d.at);
    if (isNaN(when.getTime())) continue;
    entries.push({ key, at: when.toISOString(), ms: when.getTime(), day: dayKey(when), time: hm(when), amount: administrationLabel(d, med), extra: !!d.extra, edited: !!d.editedAt });
  }
  entries.sort((a, b) => b.ms - a.ms || (a.key < b.key ? 1 : -1));
  const days = [];
  for (const { ms, day, ...e } of entries) {
    if (!days.length || days[days.length - 1].day !== day) days.push({ day, entries: [] });
    days[days.length - 1].entries.push(e);
  }
  return { total: entries.length, days };
}
