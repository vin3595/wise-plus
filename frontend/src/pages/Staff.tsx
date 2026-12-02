import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { formatPaise, inputToPaise, paiseToInput } from "../money";
import { useBack } from "../useBack";
import { Button, Card, ErrorText, Field, Input, Select, Toggle, useAction } from "../ui";

interface Summary {
  month: string | null; salary_due_paise: number; advances_paise: number; paid_paise: number; opening_paise: number; balance_paise: number;
  days_in_month?: number; days_counted?: number; month_over?: boolean; days_worked?: number; per_day_paise?: number; leaves?: number; paid_leaves_used?: number; unpaid_leaves?: number;
  unused_leaves?: number; base_paise?: number; bonus_paise?: number; salary_paise?: number; present_dates?: string[]; leave_dates?: string[];
  typed?: boolean; notes?: string | null;
}
interface Person {
  id: string; name: string; alias: string | null; phone: string | null; outlet_id: string | null; monthly_salary_paise: number;
  working_days: number; paid_leaves: number; bonus_paise: number; upi_id: string | null; joined_on: string | null;
  opening_paise: number; opening_on: string | null; notes: string | null; active: boolean;
}
interface Row extends Person { summary: Summary; all_time: Summary }
interface Txn { id: string; month: string; kind: "advance" | "salary"; amount_paise: number; method: string; paid_on: string; reference: string | null; note: string | null; sheet_id: string | null }
interface Detail extends Person { summary: Summary; all_time: Summary; txns: Txn[] }
interface Bonus { year: number; total_paise: number; staff: { staff_id: string; name: string; bonus_each_paise: number; months: string[]; total_paise: number }[] }

const thisMonth = () => new Date().toISOString().slice(0, 7);
const monthName = (m: string) => new Date(m + "-01T00:00:00").toLocaleDateString("en-IN", { month: "long", year: "numeric" });
const shift = (m: string, by: number) => { const d = new Date(m + "-01T00:00:00"); d.setMonth(d.getMonth() + by); return d.toISOString().slice(0, 7); };
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const days = (n: number | undefined) => (n === undefined ? "" : Number.isInteger(n) ? String(n) : n.toFixed(1));
const METHOD: Record<string, string> = { cash: "Cash", upi: "UPI", bank: "Bank", cheque: "Cheque" };

/** Money › Staff: who works here, their attendance (from daily sheets or typed), salary worked out the EMB way,
 *  advances and salary paid, payslips, and the full-attendance bonus. */
export default function Staff() {
  const [month, setMonth] = useState(thisMonth());
  const [data, setData] = useState<{ staff: Row[]; totals: Record<string, number>; days_in_month: number } | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  useBack(!!open, () => setOpen(null));
  const [form, setForm] = useState<Person | "new" | null>(null);
  useBack(!!form, () => setForm(null));
  const [bonus, setBonus] = useState<Bonus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outlets, setOutlets] = useState<{ id: string; name: string }[]>([]);

  const load = useCallback(() => {
    api<{ staff: Row[]; totals: Record<string, number>; days_in_month: number }>(`/staff?month=${month}${showAll ? "&all=true" : ""}`)
      .then((d) => { setData(d); setError(null); }).catch((e) => setError(e instanceof Error ? e.message : "Couldn't load staff"));
  }, [month, showAll]);
  useEffect(load, [load]);
  useEffect(() => { api<{ id: string; name: string }[]>("/tenant/outlets").then(setOutlets).catch(() => setOutlets([])); }, []);

  if (form) return <StaffForm person={form === "new" ? null : form} outlets={outlets} onDone={() => { setForm(null); load(); }} />;
  if (open) return <PersonView id={open} month={month} setMonth={setMonth} onBack={() => { setOpen(null); load(); }} onEdit={(p) => setForm(p)} />;

  const t = data?.totals;
  return (
    <div className="stack">
      <div className="page-head">
        <h1>Staff &amp; salary</h1>
        <Button onClick={() => setForm("new")}>Add staff</Button>
      </div>
      <MonthBar month={month} setMonth={setMonth} />
      <ErrorText error={error} />
      {t && (
        <div className="stats">
          <div className="stat"><span>Salary due</span><strong>{formatPaise(t.salary_due_paise)}</strong></div>
          <div className="stat"><span>Advances</span><strong>{formatPaise(t.advances_paise)}</strong></div>
          <div className="stat"><span>Salary paid</span><strong>{formatPaise(t.paid_paise)}</strong></div>
          <div className="stat"><span>Still to pay</span><strong>{formatPaise(t.balance_paise)}</strong></div>
        </div>
      )}
      <Card title={`${monthName(month)}`} actions={<Toggle checked={showAll} onChange={setShowAll} label="Show people who left" />}>
        {!data ? <p className="muted">Loading…</p> : data.staff.length === 0 ? (
          <div className="empty">
            <p>No staff yet. Add the people who work here: their salary, paid leaves and full-attendance bonus.</p>
            <p className="muted small">Saved daily sheets then mark everyone present except those written as absent, and advances on the sheet are recorded here.</p>
          </div>
        ) : (
          <table className="table">
            <thead><tr><th>Name</th><th className="num">Days worked</th><th className="num">Salary</th><th className="num">Advances</th><th className="num">Paid</th><th className="num">Still to pay</th><th /></tr></thead>
            <tbody>
              {data.staff.map((r) => (
                <tr key={r.id} className={r.active ? "" : "muted"}>
                  <td><button className="link" onClick={() => setOpen(r.id)}>{r.name}</button>{!r.active && <span className="muted small"> · left</span>}</td>
                  <td className="num">{days(r.summary.days_worked)} / {r.summary.days_counted ?? data.days_in_month}{r.summary.typed ? "" : r.summary.present_dates?.length ? " ✓" : ""}</td>
                  <td className="num">{formatPaise(r.summary.salary_due_paise)}</td>
                  <td className="num">{formatPaise(r.summary.advances_paise)}</td>
                  <td className="num">{formatPaise(r.summary.paid_paise)}</td>
                  <td className="num"><strong>{formatPaise(r.summary.balance_paise)}</strong></td>
                  <td className="actions"><button className="link" onClick={() => setOpen(r.id)}>Open</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted small">✓ = days counted from saved daily sheets. Days with no sheet count as leave, so save every day's sheet or type the days in.</p>
      </Card>
      <Card title="Full-attendance bonus" actions={<button className="link" onClick={() => api<Bonus>(`/staff/bonus?year=${month.slice(0, 4)}`).then(setBonus)}>{bonus ? "Refresh" : "Show"}</button>}>
        {!bonus ? <p className="muted small">Who earned the no-leave bonus each month this year, and what it cost.</p> : (
          <>
            <p><strong>{formatPaise(bonus.total_paise)}</strong> paid as bonus in {bonus.year}.</p>
            <table className="table">
              <thead><tr><th>Name</th><th>Months earned</th><th className="num">Total</th></tr></thead>
              <tbody>{bonus.staff.map((b) => (
                <tr key={b.staff_id}><td>{b.name}</td><td>{b.months.length ? b.months.map((m) => monthName(m).split(" ")[0].slice(0, 3)).join(", ") : "—"}</td><td className="num">{formatPaise(b.total_paise)}</td></tr>
              ))}</tbody>
            </table>
          </>
        )}
      </Card>
    </div>
  );
}

function MonthBar({ month, setMonth }: { month: string; setMonth: (m: string) => void }) {
  return (
    <div className="row wrap">
      <Button variant="ghost" onClick={() => setMonth(shift(month, -1))} aria-label="Previous month">‹</Button>
      <Input type="month" value={month} max={thisMonth()} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" style={{ maxWidth: 190 }} />
      <Button variant="ghost" disabled={month >= thisMonth()} onClick={() => setMonth(shift(month, 1))} aria-label="Next month">›</Button>
    </div>
  );
}

function StaffForm({ person, outlets, onDone }: { person: Person | null; outlets: { id: string; name: string }[]; onDone: () => void }) {
  const [f, setF] = useState({
    name: person?.name || "", alias: person?.alias || "", phone: person?.phone || "", outlet_id: person?.outlet_id || "",
    salary: person ? paiseToInput(person.monthly_salary_paise) : "", working_days: String(person?.working_days ?? 30),
    paid_leaves: String(person?.paid_leaves ?? 0), bonus: person ? paiseToInput(person.bonus_paise) : "", upi_id: person?.upi_id || "",
    joined_on: person?.joined_on || "", opening: person ? paiseToInput(Math.abs(person.opening_paise)) : "", opening_dir: (person?.opening_paise ?? 0) < 0 ? "they" : "we",
    opening_on: person?.opening_on || "", notes: person?.notes || "", active: person?.active ?? true,
  });
  const { busy, error, run } = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = () => run(async () => {
    const op = inputToPaise(f.opening || "0") ?? 0;
    const body = {
      name: f.name, alias: f.alias || null, phone: f.phone || null, outlet_id: f.outlet_id || null,
      monthly_salary_paise: inputToPaise(f.salary || "0") ?? 0, working_days: Number(f.working_days) || 30, paid_leaves: Number(f.paid_leaves) || 0,
      bonus_paise: inputToPaise(f.bonus || "0") ?? 0, upi_id: f.upi_id || null, joined_on: f.joined_on || null,
      opening_paise: f.opening_dir === "they" ? -op : op, opening_on: f.opening_on || null, notes: f.notes || null, active: f.active,
    };
    await api(person ? `/staff/${person.id}` : "/staff", { method: person ? "PUT" : "POST", body });
    onDone();
  });
  return (
    <div className="stack">
      <h1>{person ? `Edit ${person.name}` : "Add staff"}</h1>
      <Card>
        <div className="form-grid">
          <Field label="Name"><Input value={f.name} onChange={set("name")} autoFocus /></Field>
          <Field label="Name on the daily sheet" hint="If the sheet writes it differently, e.g. Ramu for Ramesh"><Input value={f.alias} onChange={set("alias")} /></Field>
          <Field label="Monthly salary (₹)"><Input inputMode="decimal" value={f.salary} onChange={set("salary")} /></Field>
          <Field label="Contract days a month" hint="Salary ÷ these days = pay per day. Usually 30"><Input inputMode="numeric" value={f.working_days} onChange={set("working_days")} /></Field>
          <Field label="Paid leaves a month" hint="Leaves up to this are paid; more are cut"><Input inputMode="numeric" value={f.paid_leaves} onChange={set("paid_leaves")} /></Field>
          <Field label="Full-attendance bonus (₹)" hint="Added in a month with no leave at all"><Input inputMode="decimal" value={f.bonus} onChange={set("bonus")} /></Field>
          <Field label="Phone"><Input inputMode="tel" value={f.phone} onChange={set("phone")} /></Field>
          <Field label="UPI ID"><Input value={f.upi_id} onChange={set("upi_id")} /></Field>
          {outlets.length > 1 && (
            <Field label="Works at"><Select value={f.outlet_id} onChange={set("outlet_id")}><option value="">All outlets</option>{outlets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</Select></Field>
          )}
          <Field label="Joined on"><Input type="date" value={f.joined_on} onChange={set("joined_on")} /></Field>
          <Field label="Balance from before (₹)" hint="Salary still owed, or an advance not yet recovered, from before you started here">
            <div className="row nowrap"><Input inputMode="decimal" value={f.opening} onChange={set("opening")} />
              <Select value={f.opening_dir} onChange={set("opening_dir")}><option value="we">We owe them</option><option value="they">They owe us</option></Select></div>
          </Field>
          <Field label="Notes"><Input value={f.notes} onChange={set("notes")} /></Field>
        </div>
        {person && <Toggle checked={f.active} onChange={(v) => setF({ ...f, active: v })} label="Still working here" />}
        <ErrorText error={error} />
        <div className="row"><Button disabled={busy || !f.name.trim()} onClick={save}>{busy ? "Saving…" : "Save"}</Button><Button variant="ghost" onClick={onDone}>Cancel</Button></div>
      </Card>
    </div>
  );
}

function PersonView({ id, month, setMonth, onBack, onEdit }: { id: string; month: string; setMonth: (m: string) => void; onBack: () => void; onEdit: (p: Person) => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [n, setN] = useState(0);
  const [pay, setPay] = useState<{ kind: "advance" | "salary"; amount: string; method: string; paid_on: string; note: string } | null>(null);
  const [daysIn, setDaysIn] = useState("");
  const { busy, error, run } = useAction();
  useEffect(() => { api<Detail>(`/staff/${id}?month=${month}`).then((x) => { setD(x); setDaysIn(days(x.summary.days_worked)); }); }, [id, month, n]);
  const reload = () => setN((x) => x + 1);
  const s = d?.summary;
  const leave = useMemo(() => new Set(s?.leave_dates || []), [s]);
  const present = useMemo(() => new Set(s?.present_dates || []), [s]);
  if (!d || !s) return <p className="muted">Loading…</p>;

  const dim = s.days_in_month || 30;
  const toggleLeave = (iso: string) => run(async () => {
    const next = new Set(leave);
    if (next.has(iso)) next.delete(iso); else next.add(iso);
    await api(`/staff/${id}/months/${month}`, { method: "PUT", body: { leave_dates: [...next] } });
    reload();
  });
  const saveDays = () => run(async () => { await api(`/staff/${id}/months/${month}`, { method: "PUT", body: { days_worked: Number(daysIn) } }); reload(); });
  const fromSheets = () => run(async () => { await api(`/staff/${id}/months/${month}`, { method: "PUT", body: { from_sheets: true } }); reload(); });
  const savePay = () => run(async () => {
    await api(`/staff/${id}/txns`, { body: { kind: pay!.kind, amount_paise: inputToPaise(pay!.amount) ?? 0, method: pay!.method, paid_on: pay!.paid_on, month, note: pay!.note || null } });
    setPay(null); reload();
  });
  const remove = (t: Txn) => run(async () => { await api(`/staff/txns/${t.id}`, { method: "DELETE" }); reload(); });

  return (
    <div className="stack">
      <div className="page-head">
        <h1>{d.name}</h1>
        <div className="row"><Button variant="ghost" onClick={() => printPayslip(d, month)}>Payslip</Button><Button variant="ghost" onClick={() => onEdit(d)}>Edit</Button></div>
      </div>
      <MonthBar month={month} setMonth={setMonth} />
      <div className="stats">
        <div className="stat"><span>Salary for {monthName(month).split(" ")[0]}</span><strong>{formatPaise(s.salary_due_paise)}</strong></div>
        <div className="stat"><span>Advances</span><strong>{formatPaise(s.advances_paise)}</strong></div>
        <div className="stat"><span>Paid</span><strong>{formatPaise(s.paid_paise)}</strong></div>
        <div className="stat"><span>Still to pay this month</span><strong>{formatPaise(s.balance_paise)}</strong></div>
      </div>
      <ErrorText error={error} />
      <Card title="Attendance">
        <p className="small">{days(s.days_worked)} of {s.days_counted ?? dim} days worked{s.month_over === false ? " so far" : ""}{s.typed ? " (typed in)" : present.size ? ` (from ${present.size + leave.size} saved daily sheet${present.size + leave.size === 1 ? "" : "s"})` : ""}. Tap a day to mark it as leave, or tap again to undo.</p>
        <div className="cal">
          {Array.from({ length: dim }, (_, i) => {
            const iso = `${month}-${String(i + 1).padStart(2, "0")}`;
            const st = leave.has(iso) ? "leave" : present.has(iso) ? "present" : s.typed ? "present" : "none";
            return <button key={iso} className={`cal-day ${st}`} disabled={busy || iso > today()} onClick={() => toggleLeave(iso)} aria-label={`${i + 1}: ${st}`}>{i + 1}</button>;
          })}
        </div>
        <p className="muted small"><span className="cal-key present" /> present <span className="cal-key leave" /> leave <span className="cal-key none" /> no sheet yet</p>
        <div className="row wrap">
          <Field label="Or type the days worked"><Input inputMode="decimal" value={daysIn} onChange={(e) => setDaysIn(e.target.value)} style={{ maxWidth: 110 }} /></Field>
          <Button variant="ghost" disabled={busy || daysIn === days(s.days_worked) || !(Number(daysIn) >= 0)} onClick={saveDays}>Save days</Button>
          {s.typed && <Button variant="ghost" disabled={busy} onClick={fromSheets}>Count from daily sheets again</Button>}
        </div>
      </Card>
      <Card title="How the salary is worked out">
        <table className="table kv">
          <tbody>
            <tr><td>Monthly salary</td><td className="num">{formatPaise(d.monthly_salary_paise)}</td></tr>
            <tr><td>Per day (÷ {d.working_days})</td><td className="num">{formatPaise(s.per_day_paise || 0)}</td></tr>
            <tr><td>Days worked</td><td className="num">{days(s.days_worked)}</td></tr>
            <tr><td>Leaves taken</td><td className="num">{days(s.leaves)}</td></tr>
            <tr><td>Paid leaves used (of {d.paid_leaves})</td><td className="num">{days(s.paid_leaves_used)}</td></tr>
            <tr><td>Unpaid leaves</td><td className="num">{days(s.unpaid_leaves)}</td></tr>
            <tr><td>Earned</td><td className="num">{formatPaise(s.base_paise || 0)}</td></tr>
            <tr><td>Full-attendance bonus</td><td className="num">{formatPaise(s.bonus_paise || 0)}</td></tr>
            <tr className="total"><td><strong>Salary</strong></td><td className="num"><strong>{formatPaise(s.salary_due_paise)}</strong></td></tr>
          </tbody>
        </table>
      </Card>
      <Card title="Money paid" actions={!pay && (
        <div className="row"><Button variant="ghost" onClick={() => setPay({ kind: "advance", amount: "", method: "cash", paid_on: today(), note: "" })}>Advance</Button>
          <Button onClick={() => setPay({ kind: "salary", amount: s.balance_paise > 0 ? paiseToInput(s.balance_paise) : "", method: d.upi_id ? "upi" : "cash", paid_on: today(), note: "" })}>Pay salary</Button></div>)}>
        {pay && (
          <div className="stack">
            <div className="form-grid">
              <Field label={pay.kind === "advance" ? "Advance (₹)" : `Salary for ${monthName(month)} (₹)`}><Input inputMode="decimal" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} autoFocus /></Field>
              <Field label="Paid by"><Select value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })}>{Object.entries(METHOD).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
              <Field label="Date"><Input type="date" value={pay.paid_on} max={today()} onChange={(e) => setPay({ ...pay, paid_on: e.target.value })} /></Field>
              <Field label="Note"><Input value={pay.note} onChange={(e) => setPay({ ...pay, note: e.target.value })} /></Field>
            </div>
            {pay.method === "upi" && d.upi_id && <p className="small">UPI ID: <strong>{d.upi_id}</strong></p>}
            <div className="row"><Button disabled={busy || !(inputToPaise(pay.amount) ?? 0)} onClick={savePay}>Save</Button><Button variant="ghost" onClick={() => setPay(null)}>Cancel</Button></div>
          </div>
        )}
        {d.txns.length === 0 ? <p className="muted small">Nothing paid for this month yet.</p> : (
          <table className="table">
            <thead><tr><th>Date</th><th>What</th><th>Paid by</th><th className="num">Amount</th><th /></tr></thead>
            <tbody>{d.txns.map((t) => (
              <tr key={t.id}>
                <td>{new Date(t.paid_on + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" })}</td>
                <td>{t.kind === "advance" ? "Advance" : "Salary"}{t.sheet_id ? " · daily sheet" : ""}{t.note ? ` · ${t.note}` : ""}</td>
                <td>{METHOD[t.method] || t.method}</td>
                <td className="num">{formatPaise(t.amount_paise)}</td>
                <td className="actions">{!t.sheet_id && <button className="link danger" disabled={busy} onClick={() => remove(t)}>Delete</button>}</td>
              </tr>))}
            </tbody>
          </table>
        )}
        <p className="small">All months together{d.opening_paise ? " (with the balance from before)" : ""}: <strong>{d.all_time.balance_paise >= 0 ? `${formatPaise(d.all_time.balance_paise)} still to pay` : `${formatPaise(-d.all_time.balance_paise)} paid ahead`}</strong></p>
      </Card>
      <Button variant="ghost" onClick={onBack}>‹ All staff</Button>
    </div>
  );
}

/** A clean payslip in a new window, ready to print or save as PDF. */
function printPayslip(d: Detail, month: string) {
  const s = d.summary;
  const r = (l: string, v: string, b = false) => `<tr${b ? ' class="b"' : ""}><td>${l}</td><td>${v}</td></tr>`;
  const esc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Payslip ${esc(d.name)} ${month}</title><style>
    body{font-family:system-ui,sans-serif;max-width:560px;margin:24px auto;color:#111}h1{font-size:20px;margin:0}h2{font-size:14px;margin:18px 0 6px;text-transform:uppercase;color:#555}
    table{width:100%;border-collapse:collapse}td{padding:6px 0;border-bottom:1px solid #eee}td:last-child{text-align:right;font-variant-numeric:tabular-nums}
    tr.b td{font-weight:700;border-top:2px solid #111}.muted{color:#666;font-size:12px}@media print{button{display:none}}</style></head><body>
    <h1>Salary payslip · ${esc(monthName(month))}</h1><p class="muted">${esc(d.name)}${d.phone ? " · " + esc(d.phone) : ""}${d.joined_on ? " · joined " + d.joined_on : ""}</p>
    <h2>Attendance</h2><table>${r("Days in month", String(s.days_in_month))}${r("Days worked", days(s.days_worked))}${r("Leaves taken", days(s.leaves))}
    ${r(`Paid leaves used (of ${d.paid_leaves})`, days(s.paid_leaves_used))}${r("Unpaid leaves", days(s.unpaid_leaves))}</table>
    <h2>Earnings</h2><table>${r("Monthly salary", formatPaise(d.monthly_salary_paise))}${r(`Per day (÷ ${d.working_days})`, formatPaise(s.per_day_paise || 0))}
    ${r("Earned", formatPaise(s.base_paise || 0))}${r("Full-attendance bonus", formatPaise(s.bonus_paise || 0))}${r("Salary", formatPaise(s.salary_due_paise), true)}</table>
    <h2>Paid</h2><table>${r("Advances", formatPaise(s.advances_paise))}${r("Salary paid", formatPaise(s.paid_paise))}${r(s.balance_paise >= 0 ? "Still to pay" : "Paid ahead", formatPaise(Math.abs(s.balance_paise)), true)}</table>
    <p class="muted">Made with Ease My Bill</p><button onclick="print()">Print</button></body></html>`;
  const w = window.open("", "_blank");
  if (w) { w.document.write(html); w.document.close(); }
}
