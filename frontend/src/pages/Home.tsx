import { AskBox } from "../components/AskBox";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../api";
import { formatPaise } from "../money";
import { useSession } from "../session";
import { Card } from "../ui";
import CashAlerts from "../components/CashAlerts";
import OwnerAlerts from "../components/OwnerAlerts";
import PushToggle from "../components/PushToggle";
import LoginIdLine from "../components/LoginIdLine";

type Today = { bills: number; sales_paise: number; avg_bill_paise: number; cancelled_bills: number; discount_paise: number };

/** Today's numbers first: what the owner opens the app to see. */
function TodayCard() {
  const [t, setT] = useState<Today | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const load = () => api<Today>("/reports/summary").then((x) => { if (live) { setT(x); setFailed(false); } }).catch(() => live && setFailed(true));
    load();
    const id = setInterval(load, 60000);
    return () => { live = false; clearInterval(id); };
  }, []);
  return (
    <Card title="Today">
      {failed && !t ? <p className="muted">Couldn't load today's numbers. They'll appear when the connection is back.</p>
        : !t ? <p className="muted" role="status">Loading today's sales…</p>
        : t.bills === 0 ? <p className="muted">No bills yet today. Sales show here as soon as the first bill is settled.</p>
        : (
          <div className="today">
            <div><span>Sales</span><strong>{formatPaise(t.sales_paise)}</strong></div>
            <div><span>Bills</span><strong>{t.bills}</strong></div>
            <div><span>Average bill</span><strong>{formatPaise(t.avg_bill_paise)}</strong></div>
            <div><span>Discounts</span><strong>{formatPaise(t.discount_paise)}</strong></div>
            {t.cancelled_bills > 0 && <div><span>Cancelled</span><strong>{t.cancelled_bills}</strong></div>}
          </div>
        )}
      <p className="small"><Link to="/reports">All reports</Link></p>
    </Card>
  );
}

export default function Home() {
  const { me, can } = useSession();
  if (!me) return null;
  const trialDays = me.tenant.trial_ends_at
    ? Math.max(0, Math.ceil((new Date(me.tenant.trial_ends_at).getTime() - Date.now()) / 86400000))
    : null;
  return (
    <div className="stack">
      <div>
        <h1 style={{ marginBottom: 2 }}>Hello, {me.user.name.split(" ")[0]}</h1>
        <LoginIdLine />
      </div>
      {me.tenant.plan === "trial" && trialDays !== null && (
        <div className="banner info">Free trial: {trialDays} day{trialDays === 1 ? "" : "s"} left.</div>
      )}
      {me.tenant.status === "read_only" && <div className="banner warn">Subscription expired. The app is read-only.</div>}
      <PushToggle compact />
      {can("reports.view") && <AskBox />}
      <Attention />
      {can("reports.view") && <TodayCard />}
      {can("approve") && <OwnerAlerts quietWhenEmpty={false} />}
      <CashAlerts onHome />
    </div>
  );
}


/** What needs you today: bills to check, dearer buys, bills due, overdue customers, sheets, expiring lots. */
function Attention() {
  const [list, setList] = useState<{ key: string; text: string; link: string; tone: string }[]>([]);
  const navigate = useNavigate();
  useEffect(() => { api<typeof list>("/home/attention").then(setList).catch(() => setList([])); }, []);
  if (!list.length) return null;
  return (
    <Card title="Needs you">
      <ul className="attention">
        {list.map((a) => (
          <li key={a.key} className={a.tone}><button type="button" className="link" onClick={() => navigate(a.link)}>{a.text} ›</button></li>))}
      </ul>
    </Card>
  );
}
