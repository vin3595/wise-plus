import { useEffect, useState } from "react";
import { api } from "../api";
import { formatPaise, inputToPaise } from "../money";
import { useSession } from "../session";
import { useBack } from "../useBack";
import { Button, Card, ErrorText, Field, Input, Select, useAction } from "../ui";

/** Customer dues (khata): who owes what, their statement, money received back, old balances. */
interface Row { id: string; phone: string; name: string | null; balance_paise: number; last: string | null }
interface Line { id: string; kind: string; date: string; text: string; debit_paise: number; credit_paise: number; balance_paise: number;
  voided: boolean; void_reason?: string | null; by: string | null }
interface Statement { id: string; phone: string; name: string | null; balance_paise: number; lines: Line[] }

const day = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "2-digit" });

export default function DuesTab() {
  const { can, me, deviceOutletId } = useSession();
  const manager = can("approve");
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState("");
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [n, setN] = useState(0);
  const [outlets, setOutlets] = useState<{ id: string; name: string }[]>([]);
  const [outlet, setOutlet] = useState(me?.outlet_id || deviceOutletId || "");
  useBack(!!open || adding, () => { setOpen(null); setAdding(false); });
  useEffect(() => {
    const t = setTimeout(() => api<{ customers: Row[]; total_owed_paise: number }>(`/dues?all=${all}${q ? `&q=${encodeURIComponent(q)}` : ""}`)
      .then((r) => { setRows(r.customers); setTotal(r.total_owed_paise); }).catch(() => setRows([])), 200);
    return () => clearTimeout(t);
  }, [q, all, n]);
  useEffect(() => { api<{ id: string; name: string }[]>("/tenant/outlets").then((o) => { setOutlets(o); setOutlet((x) => x || o[0]?.id || ""); }).catch(() => {}); }, []);
  const refresh = () => setN((x) => x + 1);

  return (
    <Card title={`Dues: ${formatPaise(total)} to collect`}>
      <div className="row">
        <Input style={{ flex: 1 }} placeholder="Find by mobile or name" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select value={all ? "all" : "owing"} onChange={(e) => setAll(e.target.value === "all")} aria-label="Which customers">
          <option value="owing">Owing money</option><option value="all">Everyone with an account</option>
        </Select>
        {manager && <Button onClick={() => setAdding(true)}>Add old balance</Button>}
      </div>
      <table className="table">
        <thead><tr><th>Customer</th><th className="num">Owes</th><th>Last entry</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="clickable" onClick={() => setOpen(r.id)}>
              <td>{r.name || "–"}<div className="muted small">{r.phone}</div></td>
              <td className={`num ${r.balance_paise > 0 ? "warn" : ""}`}><strong>{formatPaise(r.balance_paise)}</strong></td>
              <td className="small">{r.last ? day(r.last) : "–"}</td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={3} className="muted">
            Nobody owes anything. Bills paid with <strong>Credit</strong> at the counter appear here{manager ? ", and so do old balances you add" : ""}.
          </td></tr>}
        </tbody>
      </table>
      {adding && <OpeningDialog onClose={() => setAdding(false)} onSaved={(id) => { setAdding(false); refresh(); setOpen(id); }} />}
      {open && <StatementDialog id={open} outlet={outlet} outlets={outlets} setOutlet={setOutlet} manager={manager}
        onClose={() => { setOpen(null); refresh(); }} />}
    </Card>
  );
}

function OpeningDialog({ onClose, onSaved }: { onClose: () => void; onSaved: (id: string) => void }) {
  const [f, setF] = useState({ phone: "", name: "", amount: "", date: "", note: "" });
  const [bulk, setBulk] = useState(false);
  const [text, setText] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v });
  const save = () => run(async () => {
    const r = await api<{ id: string }>("/dues/opening", { body: { phone: f.phone, name: f.name || null, amount_paise: inputToPaise(f.amount) ?? 0,
      on_date: f.date || null, note: f.note || null } });
    onSaved(r.id);
  });
  // Paste from Excel / WhatsApp: one customer per line, "mobile, name, amount" (tabs or commas)
  const saveMany = () => run(async () => {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let ok = 0;
    const bad: string[] = [];
    for (const l of lines) {
      const parts = l.split(/\t|,/).map((x) => x.trim());
      const phone = parts.find((p) => p.replace(/\D/g, "").length >= 10) || "";
      const amt = [...parts].reverse().find((p) => /^₹?\s*[\d,]+(\.\d+)?$/.test(p) && p !== phone) || "";
      const name = parts.find((p) => p !== phone && p !== amt) || "";
      const paise = inputToPaise(amt.replace(/[₹,\s]/g, ""));
      if (!phone || !paise) { bad.push(l); continue; }
      try { await api("/dues/opening", { body: { phone, name: name || null, amount_paise: paise } }); ok++; } catch { bad.push(l); }
    }
    setDone(`${ok} added.${bad.length ? ` Not added (check mobile and amount): ${bad.join(" · ")}` : ""}`);
    if (!bad.length) setText("");
  });
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="page-head"><h2>Old balance</h2><button className="link" onClick={onClose}>Close</button></div>
        <p className="muted small">What a customer already owed before you started billing on the app. Enter it once; their credit bills and payments add up from here.</p>
        <div className="row"><button className={`link ${!bulk ? "on" : ""}`} onClick={() => setBulk(false)}>One customer</button>
          <button className={`link ${bulk ? "on" : ""}`} onClick={() => setBulk(true)}>Paste a list</button></div>
        {!bulk ? <>
          <div className="grid2">
            <Field label="Mobile"><Input inputMode="tel" value={f.phone} onChange={(e) => set("phone", e.target.value)} autoFocus /></Field>
            <Field label="Name"><Input value={f.name} onChange={(e) => set("name", e.target.value)} /></Field>
            <Field label="Owes (₹)"><Input inputMode="decimal" value={f.amount} onChange={(e) => set("amount", e.target.value)} /></Field>
            <Field label="As on date" hint="Leave empty for today"><Input type="date" value={f.date} onChange={(e) => set("date", e.target.value)} /></Field>
          </div>
          <Field label="Note (optional)"><Input value={f.note} placeholder="e.g. from the old register" onChange={(e) => set("note", e.target.value)} /></Field>
          <ErrorText error={error} />
          <Button disabled={busy || f.phone.replace(/\D/g, "").length < 10 || !inputToPaise(f.amount || "0")} onClick={save}>Save old balance</Button>
        </> : <>
          <Field label="One customer per line: mobile, name, amount" hint="Copy the columns from Excel and paste here. Example: 9829012345, Ramesh, 1250">
            <textarea className="input" rows={8} value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
          <ErrorText error={error} />
          {done && <p className="small">{done}</p>}
          <Button disabled={busy || !text.trim()} onClick={saveMany}>{busy ? "Adding…" : "Add all"}</Button>
        </>}
      </div>
    </div>
  );
}

function StatementDialog({ id, outlet, outlets, setOutlet, manager, onClose }: { id: string; outlet: string; outlets: { id: string; name: string }[];
  setOutlet: (v: string) => void; manager: boolean; onClose: () => void }) {
  const [s, setS] = useState<Statement | null>(null);
  const [amt, setAmt] = useState("");
  const [mode, setMode] = useState("cash");
  const [note, setNote] = useState("");
  const [fix, setFix] = useState({ amount: "", note: "", less: true });
  const [msg, setMsg] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const load = () => api<Statement>(`/dues/${id}`).then(setS);
  useEffect(() => { load(); }, [id]);
  if (!s) return null;
  const receive = () => run(async () => {
    const paise = inputToPaise(amt) ?? 0;
    await api(`/dues/${id}/receive`, { body: { amount_paise: paise, mode, outlet_id: outlet, note: note || null } });
    setMsg(`${formatPaise(paise)} received${mode === "cash" ? " and added to the drawer" : ""}.`);
    setAmt(""); setNote(""); await load();
  });
  const adjust = () => run(async () => {
    const p = inputToPaise(fix.amount) ?? 0;
    await api(`/dues/${id}/adjust`, { body: { amount_paise: fix.less ? -p : p, note: fix.note } });
    setFix({ amount: "", note: "", less: true }); await load();
  });
  const undo = (lineId: string) => run(async () => {
    const reason = window.prompt("Why undo this entry?");
    if (!reason || reason.trim().length < 3) return;
    await api(`/dues/entries/${lineId}/void`, { body: { reason } });
    await load();
  });
  const share = () => {
    const recent = s.lines.filter((l) => !l.voided).slice(-8).map((l) =>
      `${day(l.date)}  ${l.text}  ${l.debit_paise ? "+" + formatPaise(l.debit_paise) : "−" + formatPaise(l.credit_paise)}`).join("\n");
    const text = `Namaste ${s.name || ""},\nYour account with us:\n${recent}\n\nBalance due: ${formatPaise(s.balance_paise)}\nThank you.`;
    window.open(`https://wa.me/91${s.phone}?text=${encodeURIComponent(text)}`, "_blank");
  };
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="page-head"><h2>{s.name || s.phone}</h2><button className="link" onClick={onClose}>Close</button></div>
        <p>{s.phone} · <strong className={s.balance_paise > 0 ? "warn" : ""}>Owes {formatPaise(s.balance_paise)}</strong>
          {" "}<button className="link" onClick={share}>Send statement on WhatsApp</button></p>
        <table className="table">
          <thead><tr><th>Date</th><th>Entry</th><th className="num">+ Owes</th><th className="num">− Paid</th><th className="num">Balance</th>{manager && <th />}</tr></thead>
          <tbody>
            {s.lines.map((l) => (
              <tr key={l.id} className={l.voided ? "muted strike" : ""}>
                <td className="small">{day(l.date)}</td>
                <td>{l.text}{l.voided && <div className="small">Undone: {l.void_reason}</div>}{l.by && <div className="muted small">{l.by}</div>}</td>
                <td className="num">{l.debit_paise ? formatPaise(l.debit_paise) : ""}</td>
                <td className="num">{l.credit_paise ? formatPaise(l.credit_paise) : ""}</td>
                <td className="num">{l.voided ? "" : formatPaise(l.balance_paise)}</td>
                {manager && <td>{!l.voided && l.kind !== "bill" && <button className="link small" onClick={() => undo(l.id)}>Undo</button>}</td>}
              </tr>
            ))}
            {s.lines.length === 0 && <tr><td colSpan={6} className="muted">No entries yet.</td></tr>}
          </tbody>
        </table>

        {s.balance_paise > 0 && <>
          <h3>Money received</h3>
          <div className="grid2">
            <Field label="Amount (₹)"><Input inputMode="decimal" value={amt} placeholder={(s.balance_paise / 100).toFixed(0)} onChange={(e) => setAmt(e.target.value)} /></Field>
            <Field label="Paid by"><Select value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="cash">Cash (goes into the drawer)</option><option value="upi">UPI</option><option value="card">Card</option><option value="bank">Bank transfer</option>
            </Select></Field>
            {outlets.length > 1 && <Field label="At"><Select value={outlet} onChange={(e) => setOutlet(e.target.value)}>
              {outlets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</Select></Field>}
            <Field label="Note (optional)"><Input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
          </div>
          <div className="row">
            <Button disabled={busy || !inputToPaise(amt || "0") || !outlet} onClick={receive}>Save payment</Button>
            <button className="link" onClick={() => setAmt((s.balance_paise / 100).toFixed(2))}>Full {formatPaise(s.balance_paise)}</button>
          </div>
        </>}
        {msg && <p className="ok small">{msg}</p>}

        {manager && <>
          <h3>Correction</h3>
          <div className="row">
            <Select value={fix.less ? "less" : "more"} onChange={(e) => setFix({ ...fix, less: e.target.value === "less" })} aria-label="Correction direction">
              <option value="less">Owes less by</option><option value="more">Owes more by</option>
            </Select>
            <Input inputMode="decimal" placeholder="₹" value={fix.amount} onChange={(e) => setFix({ ...fix, amount: e.target.value })} />
          </div>
          <Input placeholder="Why (e.g. rounded off, wrong entry)" value={fix.note} onChange={(e) => setFix({ ...fix, note: e.target.value })} />
          <Button variant="ghost" disabled={busy || fix.note.trim().length < 3 || !inputToPaise(fix.amount || "0")} onClick={adjust}>Save correction</Button>
        </>}
        <ErrorText error={error} />
      </div>
    </div>
  );
}
