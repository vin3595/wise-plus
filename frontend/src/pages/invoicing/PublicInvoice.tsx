import { useEffect, useState } from "react";
import { type Doc, DOC_CSS, docHtml, upiQr } from "./shared";

/** The invoice or quote a customer opens from the WhatsApp link: no sign-in, printable, with a UPI QR to pay. */
export default function PublicInvoice({ shareKey }: { shareKey: string }) {
  const [html, setHtml] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [title, setTitle] = useState("Invoice");
  useEffect(() => {
    fetch(`/api/public/invoice/${encodeURIComponent(shareKey)}`)
      .then(async (r) => { if (!r.ok) throw new Error("This link isn't valid any more. Ask the sender for a new one."); return r.json() as Promise<Doc>; })
      .then(async (d) => { setTitle(`${d.number} · ${d.seller.name}`); setHtml(docHtml(d, await upiQr(d))); })
      .catch((e) => setErr(e instanceof Error ? e.message : "Couldn't open the invoice"));
  }, [shareKey]);
  useEffect(() => { document.title = title; }, [title]);
  return (
    <div style={{ background: "#f3f4f6", minHeight: "100vh", padding: "8px 0" }}>
      <style>{DOC_CSS}</style>
      {err ? <p style={{ textAlign: "center", padding: 32 }}>{err}</p> : !html ? <p style={{ textAlign: "center", padding: 32 }}>Opening…</p> : (
        <>
          <p className="noprint" style={{ textAlign: "center" }}><button type="button" className="btn btn-primary" onClick={() => window.print()}>Download / print</button></p>
          <div dangerouslySetInnerHTML={{ __html: html }} />
        </>)}
    </div>
  );
}
