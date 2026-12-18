import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { canPrintRaw, desktop, printNow, printRaw, printRawbt, rawbtOn, rawbtPaper, setRawbt, setRawbtPaper, setSharpBills, sharpBills, type DesktopPrinter, type DesktopSettings } from "../desktop";
import { billBytes, testBytes } from "../escpos";
import type { Bill } from "../types";
import { kotsHere, setKotsHere } from "../components/KotAutoPrinter";
import { Button, Card, ErrorText, Field, Select, Toggle } from "../ui";

const DOWNLOAD = "/download/EaseMyBill-Setup.exe";

/** Printers on this computer, for the Ease My Bill Windows app: bills and KOTs print with no dialog. */
export default function DevicePrinters() {
  const d = desktop();
  const [list, setList] = useState<DesktopPrinter[]>([]);
  const [s, setS] = useState<DesktopSettings>({});
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [kots, setKots] = useState(kotsHere());
  const [sharp, setSharp] = useState(sharpBills());
  useEffect(() => {
    if (!d) return;
    d.printers().then(setList).catch(() => undefined);
    d.settings().then(setS).catch(() => undefined);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (!d) {
    return (
      <div className="stack">
        <div className="page-head"><h1>Printing</h1></div>
        <RawbtCard />
        <Card title="Print bills with no print dialog">
          <p>Install <strong>Ease My Bill for Windows</strong> on the billing computer. It's EMB in its own window: pick your
            bill printer once and every bill (with its UPI QR) and KOT prints the moment you save. No dialog, no browser settings.</p>
          <p><a className="btn" href={DOWNLOAD} download>Download for Windows</a></p>
          <ol className="small">
            <li>Open the downloaded <strong>EaseMyBill-Setup.exe</strong>. If Windows says "protected your PC", tap <strong>More info › Run anyway</strong>.</li>
            <li>Ease My Bill opens. Sign in as usual.</li>
            <li>Come back to <strong>Settings › Printing</strong> in the app and pick your bill printer.</li>
          </ol>
          <p className="muted small">It updates itself: the app always opens the latest EMB. On an Android tablet, use Chrome as now.</p>
        </Card>
      </div>
    );
  }

  const save = async (next: DesktopSettings) => {
    setS(next);
    setError(null);
    if (await d.saveSettings(next)) { setSaved("Saved"); setTimeout(() => setSaved(null), 2000); } else setError("Couldn't save");
  };
  const test = async (kind: "bill" | "kot" = "bill") => {
    setTesting(true);
    setError(null);
    await new Promise((r) => setTimeout(r, 300));
    const err = kind === "kot" && canPrintRaw() ? await printRaw("kot", testBytes())
      : kind === "bill" && sharp && canPrintRaw() ? await printRaw("bill", billBytes(SAMPLE, "upi://pay?pa=test@upi&pn=Test&am=1", Number(s.paperMm) === 58 ? 58 : 80))
      : await printNow(kind);
    setTesting(false);
    if (err) setError(`Test didn't print: ${err}`); else setSaved("Test page sent to the printer");
  };
  const def = list.find((p) => p.isDefault);
  const opts = (
    <>
      <option value="">Windows default{def ? ` (${def.displayName})` : ""}</option>
      {list.map((p) => <option key={p.name} value={p.name}>{p.displayName}</option>)}
    </>
  );
  return (
    <div className="stack">
      <div className="page-head"><h1>Printing on this computer</h1></div>
      <Card title="Printers">
        <p className="muted small">Bills and KOTs print straight away, with no print dialog.</p>
        <Field label="Bill printer"><Select value={s.billPrinter || ""} onChange={(e) => save({ ...s, billPrinter: e.target.value || undefined })}>{opts}</Select></Field>
        <Field label="KOT printer (kitchen slips)"><Select value={s.kotPrinter || ""} onChange={(e) => save({ ...s, kotPrinter: e.target.value || undefined })}>
          <option value="">Same as the bill printer</option>
          {list.map((p) => <option key={p.name} value={p.name}>{p.displayName}</option>)}
        </Select></Field>
        <Toggle checked={kots} onChange={(v) => { setKots(v); setKotsHere(v); }}
          label="Print KOTs on this computer (while the order screen is open). Turn off if another PC or a network printer prints them" />
        {canPrintRaw() && <Toggle checked={sharp} onChange={(v) => { setSharp(v); setSharpBills(v); }}
          label="Sharp bills: print bills as printer text, like KOTs (clearer text and QR, cut right after the last line). Print a test bill after turning on" />}
        <Toggle checked={s.startWithWindows !== false} onChange={(v) => save({ ...s, startWithWindows: v })} label="Open Ease My Bill when the computer starts" />
        <div className="row"><Button variant="ghost" disabled={testing} onClick={() => test("bill")}>{testing ? "Printing…" : "Print a test bill"}</Button>
          <Button variant="ghost" disabled={testing} onClick={() => test("kot")}>Print a test KOT</Button>
          {saved && <span className="ok small">{saved}</span>}</div>
        <ErrorText error={error} />
        {!canPrintRaw() && <p className="warn small">Update the app for KOTs on text-only printers and no wasted paper: download it again from the button below and run it (it replaces this one).
          {" "}<a href="/download/EaseMyBill-Setup.exe" download>Download the new version</a></p>}
        {list.length === 0 && <p className="warn small">No printers found. Install the printer's Windows driver, then reopen this page.</p>}
      </Card>
      {testing && createPortal(<div id="print-root">
        <div className="receipt"><div className="r-center"><strong>Ease My Bill</strong></div><div className="r-center">Test print</div>
          <div className="r-center">{new Date().toLocaleString("en-IN")}</div><div className="r-center">If you can read this, this printer works.</div></div>
      </div>, document.body)}
    </div>
  );
}

const SAMPLE = {
  outlet: { brand: "Ease My Bill", legal_name: "Ease My Bill", name: "Test print", address: null, phone: null, gstin: null, fssai: null, footer: "If you can read this, sharp bills work.", logo_url: null },
  training: false, status: "paid", revision: 1, invoice_no: "TEST", created_at: new Date().toISOString(), token_no: 1, order_type: "takeaway",
  customer_name: null, customer_phone: null, customer_gstin: null, table_label: null, car_number: null, cashier_name: null,
  lines: [{ item_name: "Test item", variant_name: "Regular", qty: 1, gross_paise: 100, unit_paise: 100, addons_text: null, hsn_sac: null }],
  gross_paise: 100, discount_paise: 0, taxable_paise: 100, tax_summary: [], round_off_paise: 0, total_paise: 100,
  payments: [{ mode: "cash", amount_paise: 100 }],
} as unknown as Bill;


/** Android phone / tablet: print through the free RawBT app, straight to the bill printer with no dialog. */
function RawbtCard() {
  const [on, setOn] = useState(rawbtOn());
  const [mm, setMm] = useState(rawbtPaper());
  return (
    <Card title="Android: print with no dialog (RawBT)">
      <p>Install the free <strong>RawBT</strong> app from the Play Store, open it once, and connect your bill printer
        there (Bluetooth, USB or Wi-Fi). Then switch this on: every bill, with its UPI QR, goes straight to the printer.</p>
      <p><a className="btn" href="https://play.google.com/store/apps/details?id=ru.a402d.rawbtprinter" target="_blank" rel="noreferrer">Get RawBT</a></p>
      <Toggle checked={on} onChange={(v) => { setOn(v); setRawbt(v); }} label="Print bills through RawBT on this device" />
      {on && <>
        <Field label="Paper width">
          <Select value={String(mm)} onChange={(e) => { const v = e.target.value === "58" ? 58 : 80; setMm(v); setRawbtPaper(v); }}>
            <option value="80">80 mm (3 inch)</option>
            <option value="58">58 mm (2 inch)</option>
          </Select>
        </Field>
        <p><Button type="button" onClick={() => printRawbt(billBytes(SAMPLE, "upi://pay?pa=test@upi&pn=Test&am=1", mm))}>Print a test bill</Button></p>
      </>}
      <p className="muted small">This setting is for this device only. Turn it off to go back to the normal print screen.</p>
    </Card>
  );
}
