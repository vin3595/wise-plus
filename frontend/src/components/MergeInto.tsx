import { useState } from "react";
import { Button, ErrorText, Select, useAction } from "../ui";

/** "Merge a duplicate into this one": pick the other one, see what happens, confirm. */
export default function MergeInto({ keepName, what, options, effect, onMerge }: {
  keepName: string; what: string; options: { id: string; name: string }[]; effect: string;
  onMerge: (fromId: string) => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState("");
  const { busy, error, run } = useAction();
  if (!options.length) return null;
  if (!open) return <button className="link small" onClick={() => setOpen(true)}>Merge a duplicate {what} into this one</button>;
  const other = options.find((o) => o.id === from);
  return (
    <div className="merge-box">
      <Select value={from} onChange={(e) => setFrom(e.target.value)} aria-label={`The duplicate ${what}`}>
        <option value="">Pick the duplicate {what}…</option>
        {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </Select>
      {other && <p className="small">"{other.name}" will be removed and {effect} move to "{keepName}". This can't be undone.</p>}
      <ErrorText error={error} />
      <div className="row">
        <Button variant="danger" disabled={!other || busy} onClick={() => run(async () => { await onMerge(from); setOpen(false); setFrom(""); })}>
          {busy ? "Merging…" : "Merge"}
        </Button>
        <Button variant="ghost" onClick={() => { setOpen(false); setFrom(""); }}>Cancel</Button>
      </div>
    </div>
  );
}
