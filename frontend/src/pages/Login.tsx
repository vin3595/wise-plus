import { useMemo, useEffect, useState } from "react";
import { api } from "../api";
import { useSession } from "../session";
import type { TokenOut } from "../types";
import { Button, ErrorText, Field, Input, Select, useAction } from "../ui";
import { EmbMark, PoweredBy, SupportLine } from "../components/Brand";
import { GoogleButton, useGoogleLogin } from "../components/GoogleButton";

type Mode = "staff" | "owner";

export default function Login() {
  const { branding, deviceOutletId } = useSession();
  const [mode, setMode] = useState<Mode>(deviceOutletId ? "staff" : "owner");
  if (!branding) return null;
  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-logo">
          {branding.logo_url ? <img src={branding.logo_url} alt={branding.name} /> : <EmbMark size={68} />}
          <h1>{branding.app_name}</h1>
        </div>
        <div className="tabs">
          <button className={mode === "staff" ? "active" : ""} onClick={() => setMode("staff")}>Staff PIN</button>
          <button className={mode === "owner" ? "active" : ""} onClick={() => setMode("owner")}>Owner / manager</button>
        </div>
        {mode === "staff" ? <PinLogin /> : <OtpLogin />}
        <DeviceFooter />
        <SupportLine />
      </div>
      {branding.show_powered_by && <PoweredBy />}
    </div>
  );
}

function DeviceFooter() {
  const { forgetRestaurant, loginId } = useSession();
  return (
    <p className="muted center small">
      Restaurant ID: <strong>{loginId}</strong> ·{" "}
      <button className="link" onClick={forgetRestaurant}>Use a different restaurant</button>
    </p>
  );
}

function OtpLogin() {
  const { loginId, signedIn } = useSession();
  const g = useGoogleLogin(signedIn);
  const [identifier, setIdentifier] = useState("");
  const [otp, setOtp] = useState("");
  const [sent, setSent] = useState<{ sent_to: string; dev_otp: string | null } | null>(null);
  const { busy, error, run } = useAction();

  if (!sent) {
    return (
      <form onSubmit={(e) => {
        e.preventDefault();
        run(async () => setSent(await api("/auth/otp/request", { body: { login_id: loginId, identifier } })));
      }}>
        <Field label="Gmail or mobile number">
          <Input value={identifier} onChange={(e) => setIdentifier(e.target.value)} inputMode="email" autoFocus required />
        </Field>
        <ErrorText error={error} />
        <Button disabled={busy}>Send code</Button>
        <GoogleButton onCredential={(c) => g.go(c, loginId || undefined)} />
        {g.picker}
        <ErrorText error={g.error} />
      </form>
    );
  }
  return (
    <form onSubmit={(e) => {
      e.preventDefault();
      run(async () => signedIn(await api<TokenOut>("/auth/otp/verify", { body: { login_id: loginId, identifier, otp } })));
    }}>
      <p className="muted">If that account exists, we sent a 6-digit code to {sent.sent_to}.</p>
      {sent.dev_otp && <p className="dev-note">Development mode code: <strong>{sent.dev_otp}</strong></p>}
      <Field label="Code">
        <Input value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))}
          inputMode="numeric" autoComplete="one-time-code" autoFocus required />
      </Field>
      <ErrorText error={error} />
      <Button disabled={busy || otp.length !== 6}>Sign in</Button>
      <button type="button" className="link" disabled={busy} onClick={() => { setOtp("");
        run(async () => setSent(await api("/auth/otp/request", { body: { login_id: loginId, identifier } }))); }}>Send a new code</button>
      {" · "}
      <button type="button" className="link" onClick={() => { setSent(null); setOtp(""); }}>Change number or email</button>
    </form>
  );
}

function PinLogin() {
  const { loginId, deviceOutletId, setDeviceOutlet, signedIn } = useSession();
  const [outlets, setOutlets] = useState<{ id: string; name: string }[]>([]);
  const [pin, setPin] = useState("");
  // digits in a new order on every visit, so a watcher can't read a PIN off finger positions
  const keys = useMemo(() => {
    const d = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"], r = new Uint32Array(10);
    crypto.getRandomValues(r);
    for (let x = 9; x > 0; x--) { const y = r[x] % (x + 1); [d[x], d[y]] = [d[y], d[x]]; }
    return d;
  }, []);
  const { busy, error, run, setError } = useAction();

  useEffect(() => {
    api<{ id: string; name: string }[]>(`/auth/outlets?login_id=${encodeURIComponent(loginId || "")}`)
      .then(setOutlets)
      .catch((e) => setError(e.message));
  }, [loginId, setError]);

  const outletName = outlets.find((o) => o.id === deviceOutletId)?.name;

  function press(d: string) {
    if (busy) return;
    const next = (pin + d).slice(0, 6);
    setPin(next);
    if (next.length === 6) go(next);   // 6 digits: signs in at once. An old 4-digit PIN: tap OK.
  }
  function go(p: string) {
    if (busy || p.length < 4) return;
    run(async () => {
      try {
        await signedIn(await api<TokenOut>("/auth/pin", { body: { login_id: loginId, outlet_id: deviceOutletId, pin: p } }));
      } finally {
        setPin("");
      }
    });
  }

  if (!deviceOutletId) {
    return (
      <div>
        <p className="muted">Which outlet is this device at? This is saved on the device.</p>
        <Field label="Outlet">
          <Select defaultValue="" onChange={(e) => e.target.value && setDeviceOutlet(e.target.value)}>
            <option value="" disabled>Choose outlet</option>
            {outlets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </Select>
        </Field>
        {outlets.length === 0 && <p className="muted small">No outlets yet. The owner can add one after signing in.</p>}
        <ErrorText error={error} />
      </div>
    );
  }

  return (
    <div className="pin-login">
      <p className="muted center">
        {outletName || "Outlet"} · <button className="link" onClick={() => setDeviceOutlet(null)}>change</button>
      </p>
      <div className="pin-dots" aria-label={`${pin.length} of 6 digits entered`}>
        {[0, 1, 2, 3, 4, 5].map((i) => <span key={i} className={i < pin.length ? "on" : ""} />)}
      </div>
      <ErrorText error={error} />
      <div className="pin-pad">
        {keys.slice(0, 9).map((d) => <button key={d} onClick={() => press(d)}>{d}</button>)}
        <button onClick={() => setPin("")} aria-label="Clear">C</button>
        <button onClick={() => press(keys[9])}>{keys[9]}</button>
        <button onClick={() => setPin(pin.slice(0, -1))} aria-label="Delete">⌫</button>
      </div>
      {pin.length === 4 && <button className="btn btn-block" onClick={() => go(pin)}>OK (old 4-digit PIN)</button>}
    </div>
  );
}
