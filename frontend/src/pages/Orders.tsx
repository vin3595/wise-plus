import { useEffect, useMemo, useRef, useState } from "react";
import { api, newId } from "../api";
import { billOffline, goOffline, isOffline, prepare, quoteOffline, rememberMenu, rememberOutlets, savedMenu, savedOutlets, type OfflineResult } from "../offline";
import { OfflineBar, PrintOffline, useOffline } from "../components/Offline";
import { ORDER_TYPE_LABEL, usePolling } from "../hooks";
import { formatPaise, inputToPaise } from "../money";
import { QrImage } from "../qr";
import { useSession } from "../session";
import type { Bill, BillPreview, Order, OrderType, Outlet, OutletMenu, OutletMenuItem, OutletMenuVariant } from "../types";
import { Button, ErrorText, FoodDot, Input, Select, useAction } from "../ui";
import BillDialog from "../components/BillDialog";
import ShiftBar from "../components/ShiftBar";
import PendingOrders from "../components/PendingOrders";
import KotAutoPrinter from "../components/KotAutoPrinter";
import { HeldList, RecentBills, loadHeld, saveHeld, type Held } from "../components/CounterExtras";
import ApprovalDialog from "../components/ApprovalDialog";
import { PrintBill } from "../components/Receipt";
import UpiAuto, { UpiWatcher, type UpiReq } from "../components/UpiAuto";
import SplitMove from "../components/SplitMove";
import { cleanMobile, openCustomerScreen, useCounterScreen, type ScreenState } from "../counterScreen";
import CardAuto, { type CardReq } from "../components/CardAuto";
import { LoyaltyBox, type LoyaltyUse } from "../components/Loyalty";
import { CameraScan, looksScanned, useHandScanner } from "../barcode";
import { Car, MessageSquareText, ScanLine, User } from "lucide-react";

/** A short beep: good scan / not found (the counter is noisy, eyes are on the customer). */
function beep(ok: boolean) {
  try {
    const ctx = new AudioContext();
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.connect(g); g.connect(ctx.destination);
    o.frequency.value = ok ? 1200 : 300; g.gain.value = 0.15;
    o.start(); o.stop(ctx.currentTime + (ok ? 0.08 : 0.35));
  } catch { /* no sound */ }
}

interface CartLine {
  key: string;
  item: OutletMenuItem;
  variant: OutletMenuVariant;
  addonIds: string[];
  qty: number;
  offer?: { code: string; name: string; price_paise: number; needsOtp?: boolean; phone?: string; cust?: string | null; prepaid?: number };   // a scanned WhatsApp offer
}

const unitPrice = (l: CartLine) =>
  (l.offer ? l.offer.price_paise : l.variant.price_paise) + l.item.addon_groups.flatMap((g) => g.addons).filter((a) => a.id && l.addonIds.includes(a.id))
    .reduce((s, a) => s + a.price_paise, 0);
const short = (v: string) => v.replace(/\s*ML$/i, " ml").replace(/^Regular$/, "");
type PayMode = "cash" | "upi" | "card";

/** Counter / captain screen: take an order, send it to the kitchen, and (for cashiers) settle it in one go. */
export default function Orders() {
  const { me, deviceOutletId, can, branding } = useSession();
  const [outlets, setOutlets] = useState<Outlet[]>([]);
  const [outletId, setOutletId] = useState(me?.outlet_id || deviceOutletId || "");
  const [menu, setMenu] = useState<OutletMenu | null>(null);
  const [cat, setCat] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [orderType, setOrderType] = useState<OrderType>("takeaway");
  const [table, setTable] = useState("");
  const [car, setCar] = useState("");
  const [customer, setCustomer] = useState("");
  const [notes, setNotes] = useState("");
  const [phone, setPhone] = useState("");
  const [declined, setDeclined] = useState(false);
  const [quote, setQuote] = useState<number | null>(null);
  const [quoteFailed, setQuoteFailed] = useState(false);
  const [quoteTry, setQuoteTry] = useState(0);
  // Cash is picked from the start: tap items, then Save & Print. Two taps for a bill.
  const [payMode, setPayMode] = useState<PayMode>("cash");
  const [tendered, setTendered] = useState("");
  const [addingTo, setAddingTo] = useState<Order | null>(null);
  const [picking, setPicking] = useState<OutletMenuItem | null>(null);
  const [sent, setSent] = useState<Order | null>(null);
  const [billing, setBilling] = useState<Order | null>(null);
  const [heldOrder, setHeldOrder] = useState<string | null>(null);
  // Billing needs an open shift: check before anything is sent, so no order or token number is used up
  const [shiftOpen, setShiftOpen] = useState<boolean | null>(null);
  const shiftRef = useRef<HTMLDivElement>(null);
  const needShift = () => {
    if (shiftOpen !== false || !off.online) return false;
    setError("Open your shift first (tap Open shift at the top), then bill.");
    shiftRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    return true;
  };   // the order opened by "Other…": its kitchen slip waits
  const [printing, setPrinting] = useState<Bill | null>(null);
  const [offlinePrint, setOfflinePrint] = useState<OfflineResult | null>(null);
  const [offlineDone, setOfflineDone] = useState<Bill | null>(null);
  const off = useOffline();
  const rewardOf = useRef(0);
  const [upiAuto, setUpiAuto] = useState<{ enabled: boolean; provider: string | null; card_enabled?: boolean }>({ enabled: false, provider: null });
  const [cardReq, setCardReq] = useState<CardReq | null>(null);
  const [terminals, setTerminals] = useState<{ id: string; name: string; is_active: boolean }[]>([]);
  const [pickTerminal, setPickTerminal] = useState<Order | null>(null);
  const lastCard = useRef<{ customer: { name: string | null; phone: string | null; declined: boolean }; loyalty: LoyaltyUse | null }>({ customer: { name: null, phone: null, declined: true }, loyalty: null });
  const termKey = `wise.card_terminal.${outletId}`;
  const myTerminal = () => { try { const t = localStorage.getItem(termKey); return terminals.find((x) => x.id === t && x.is_active) ? t : null; } catch { return null; } };
  const [upiReq, setUpiReq] = useState<UpiReq | null>(null);
  const [loy, setLoy] = useState<LoyaltyUse>({ points_paise: 0, use_reward: false });
  const [loyAmount, setLoyAmount] = useState(0);   // paise off for the points/reward chosen
  const loyalty = loy.points_paise || loy.use_reward ? loy : null;
  const [refresh, setRefresh] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const { busy, error, setError, run } = useAction();

  const outlet = outlets.find((o) => o.id === outletId);
  // The outlet decides which order types the counter takes and which one each new order starts on.
  const allowedTypes: OrderType[] = outlet?.order_types?.length ? outlet.order_types : ["dine_in", "takeaway", "delivery"];
  const startType: OrderType = outlet && allowedTypes.includes(outlet.default_order_type) ? outlet.default_order_type : allowedTypes.includes("takeaway") ? "takeaway" : allowedTypes[0];
  useEffect(() => { setOrderType(startType); }, [outletId, startType]);
  const catColor = (id: string) => menu?.categories.find((c) => c.id === id)?.color || null;
  const canBill = can("billing") && !addingTo;

  useEffect(() => {
    api<Outlet[]>("/tenant/outlets").then((o) => { rememberOutlets(o); return o; })
      .catch((e) => { if (!isOffline(e)) throw e; goOffline(); return savedOutlets(); })
      .then((o) => { setOutlets(o); setOutletId((c) => c || o[0]?.id || ""); });
  }, []);
  // "Sold out" mode: tapping a tile marks it sold out for today (or back on), for every counter, kiosk and QR menu.
  const [soldMode, setSoldMode] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  // The bill panel fills the screen below the top bars, so Save & Print never drops off the bottom.
  useEffect(() => {
    const fit = () => { const el = document.querySelector<HTMLElement>(".pos.pp"); if (el) el.style.setProperty("--pos-top", `${Math.max(0, el.getBoundingClientRect().top + window.scrollY)}px`); };
    fit(); const t = setTimeout(fit, 400);
    window.addEventListener("resize", fit);
    return () => { clearTimeout(t); window.removeEventListener("resize", fit); };
  });
  const toggleSold = async (item: OutletMenuItem, v: OutletMenuVariant) => {
    try {
      await api(`/menu/outlets/${outletId}/sold-out`, { body: { variant_ids: [v.variant_id], sold_out: !v.sold_out } });
      setMenu((m) => m && { ...m, items: m.items.map((i) => i.item_id !== item.item_id ? i : { ...i, variants: i.variants.map((x) => x.variant_id === v.variant_id ? { ...x, sold_out: !v.sold_out } : x) }) });
    } catch (e) { setError(e instanceof Error ? e.message : "Couldn't change it"); }
  };
  usePolling(async () => {
    if (!outletId || !off.online) return;
    const m = await api<OutletMenu>(`/menu/outlets/${outletId}`);
    rememberMenu(outletId, m);
    setMenu((cur) => (cur ? { ...m } : cur));
  }, 300000, [outletId, off.online], { outletId, topics: ["menu"] });
  useEffect(() => {
    if (!outletId) return;
    api<OutletMenu>(`/menu/outlets/${outletId}`).then((m) => { rememberMenu(outletId, m); return m; })
      .catch((e) => { const m = savedMenu(outletId); if (!isOffline(e) || !m) throw e; goOffline(); return m; })
      .then((m) => { setMenu(m); setCat(m.categories[0]?.id ?? null); });
    // Keep this counter's offline pack (own bill series, GST rates, bill header) up to date.
    if (can("billing")) void prepare(outletId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outletId]);
  useEffect(() => { if (can("billing")) api<{ enabled: boolean; provider: string | null; card_enabled?: boolean }>("/upi/enabled").then(setUpiAuto).catch(() => {}); }, [can]);
  useEffect(() => { if (upiAuto.card_enabled && outletId) api<typeof terminals>(`/outlets/${outletId}/card-terminals`).then(setTerminals).catch(() => setTerminals([])); }, [upiAuto.card_enabled, outletId]);
  // "/" jumps to search from anywhere on the screen.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName)) { e.preventDefault(); searchRef.current?.focus(); }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);

  const lines = () => cart.map((l) => ({ variant_id: l.variant.variant_id, qty: l.qty, addon_ids: l.addonIds, ...(l.offer ? { offer_code: l.offer.code } : {}) }));

  /** A hand scanner, the camera, or a code typed into search: an item's barcode, or a customer's WhatsApp offer QR. */
  const [camera, setCamera] = useState(false);
  async function scanned(raw: string) {
    const code = raw.trim();
    if (!code || !menu) return;
    setError(null);
    const find = (variantId: string) => {
      for (const it of menu.items) { const v = it.variants.find((x) => x.variant_id === variantId); if (v) return { it, v }; }
      return null;
    };
    const local = menu.items.flatMap((it) => it.variants.map((v) => ({ it, v }))).find(({ v }) => v.barcode === code);
    if (local) { addLine(local.it, local.v); beep(true); return; }
    try {
      const r = await api<{ kind: string; variant_id?: string; code?: string; offer?: string; price_paise?: number; name?: string; needs_otp?: boolean; phone?: string; cust_name?: string | null; prepaid_paise?: number }>(
        `/barcodes/lookup?code=${encodeURIComponent(code)}&outlet_id=${outletId}`);
      const hit = r.variant_id ? find(r.variant_id) : null;
      if (r.kind === "offer" && hit) {
        if (cart.some((l) => l.offer?.code === r.code)) { setError("This offer code is already on the bill"); beep(false); return; }
        setSent(null);
        setCart((c) => [...c, { key: `offer|${r.code}`, item: hit.it, variant: hit.v, addonIds: [], qty: 1, offer: { code: r.code!, name: r.offer!, price_paise: r.price_paise!, needsOtp: !!r.needs_otp, phone: r.phone, cust: r.cust_name, prepaid: r.prepaid_paise || 0 } }]);
        if (r.phone && !phone && !declined) { setPhone(r.phone); if (r.cust_name && !customer) setCustomer(r.cust_name); }   // the bill goes to them
        beep(true);
      } else if (r.kind === "variant" && hit) { addLine(hit.it, hit.v); beep(true); }
      else if (r.kind === "stock") { setError(`${r.name} is a stock item, not on the menu`); beep(false); }
      else { setError("That item isn't on this outlet's menu"); beep(false); }
    } catch (e) {
      setError(isOffline(e) ? "Offer codes need the internet. Item barcodes still work offline." : e instanceof Error ? e.message : "Couldn't read that code");
      beep(false);
    }
  }
  useHandScanner((c) => void scanned(c), !!menu && can("kot_send"));
  const otpPending = cart.some((l) => l.offer?.needsOtp);
  const verified = (code: string) => setCart((c) => c.map((l) => (l.offer?.code === code ? { ...l, offer: { ...l.offer, needsOtp: false } } : l)));
  // Total with GST for the pay buttons, refreshed as the cart changes.
  useEffect(() => {
    if (!cart.length || !outletId) { setQuote(null); return; }
    if (!off.online) { setQuote(quoteOffline(cart)); return; }
    setQuote(null); setQuoteFailed(false);
    const t = setTimeout(() => {
      api<{ total_paise: number }>("/orders/quote", { body: { outlet_id: outletId, items: lines(), discount_paise: loyAmount } })
        .then((q) => setQuote(q.total_paise))
        .catch((e) => { if (isOffline(e)) { goOffline(); setQuote(quoteOffline(cart)); } else { setQuote(null); setQuoteFailed(true); } });
    }, 150);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cart, outletId, off.online, loyAmount, quoteTry]);

  const shown = useMemo(() => {
    if (!menu) return [];
    const q = search.trim().toLowerCase();
    if (!q) return menu.items.filter((i) => i.category_id === cat);
    const code = menu.items.filter((i) => (i.short_code || "").toLowerCase() === q);
    return [...code, ...menu.items.filter((i) => !code.includes(i) && (i.name.toLowerCase().includes(q) || (i.short_code || "").toLowerCase().startsWith(q)))];
  }, [menu, cat, search]);

  function addLine(item: OutletMenuItem, variant: OutletMenuVariant, addonIds: string[] = []) {
    if (soldMode) { void toggleSold(item, variant); return; }
    if (variant.sold_out) { setError(`${item.name}${item.variants.length > 1 ? ` (${variant.name})` : ""} is sold out today. Tap "Sold out" to bring it back.`); return; }
    const key = `${variant.variant_id}|${[...addonIds].sort().join(",")}`;
    setSent(null);
    setOfflineDone(null);
    setCart((c) => {
      const hit = c.find((l) => l.key === key);
      return hit ? c.map((l) => (l.key === key ? { ...l, qty: l.qty + 1 } : l)) : [...c, { key, item, variant, addonIds, qty: 1 }];
    });
  }
  const setQty = (key: string, qty: number) => setCart((c) => (qty <= 0 ? c.filter((l) => l.key !== key)
    : c.map((l) => (l.key === key ? { ...l, qty: l.offer ? 1 : qty } : l))));
  const subtotal = cart.reduce((s, l) => s + unitPrice(l) * l.qty, 0);
  const count = cart.reduce((s, l) => s + l.qty, 0);

  function resetCart() {
    setCart([]); setTable(""); setCar(""); setCustomer(""); setNotes(""); setPhone(""); setDeclined(false); setOrderType(startType);
    setAddingTo(null); setPayMode("cash"); setTendered(""); setNoteOpen(false); setOpen({}); setRefresh((n) => n + 1); setLoy({ points_paise: 0, use_reward: false }); setLoyAmount(0);
  }

  // Hold: park this cart on the device, serve the next customer, bring it back later.
  const [held, setHeld] = useState<Held<CartLine>[]>([]);
  const [showHeld, setShowHeld] = useState(false);
  const [showRecent, setShowRecent] = useState(false);
  const [billQ, setBillQ] = useState("");   // "Bill no" box: opens that bill (or bills for a mobile number)
  const [open, setOpen] = useState<{ name?: boolean; car?: boolean }>({});
  // Next invoice number and the last bill, shown under Dine-in / Takeaway / Delivery.
  const [nums, setNums] = useState<{ next: string | null; last: { id: string; invoice_no: string; total_paise: number } | null } | null>(null);
  useEffect(() => {
    if (!outletId || !off.online || !can("billing")) { setNums(null); return; }
    let live = true;
    api<typeof nums>(`/outlets/${outletId}/bill-numbers`).then((n) => { if (live) setNums(n); }).catch(() => undefined);
    return () => { live = false; };
  }, [outletId, off.online, refresh, printing]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setHeld(outletId ? loadHeld<CartLine>(outletId) : []); }, [outletId]);
  const keepHeld = (h: Held<CartLine>[]) => { setHeld(h); saveHeld(outletId, h); };
  function holdCart() {
    if (!cart.length || addingTo) return;
    const n = held.length + 1;
    const label = customer || (table && `Table ${table}`) || (car && `Car ${car}`) || phone || `Hold ${n}`;
    keepHeld([{ id: newId(), at: Date.now(), lines: cart, total: subtotal, label,
      state: { orderType, table, car, customer, notes, phone, declined } }, ...held]);
    resetCart();
  }
  function resumeHeld(h: Held<CartLine>) {
    const rest = held.filter((x) => x.id !== h.id);
    if (cart.length && !addingTo) {   // swap: what's on screen goes on hold in its place
      const label = customer || (table && `Table ${table}`) || (car && `Car ${car}`) || phone || `Hold ${held.length + 1}`;
      rest.unshift({ id: newId(), at: Date.now(), lines: cart, total: subtotal, label, state: { orderType, table, car, customer, notes, phone, declined } });
    }
    keepHeld(rest);
    const st = h.state as { orderType: OrderType; table: string; car: string; customer: string; notes: string; phone: string; declined: boolean };
    setAddingTo(null); setCart(h.lines);
    setOrderType(allowedTypes.includes(st.orderType) ? st.orderType : startType);
    setTable(st.table || ""); setCar(st.car || ""); setCustomer(st.customer || ""); setNotes(st.notes || ""); setNoteOpen(!!st.notes);
    setPhone(st.phone || ""); setDeclined(!!st.declined); setShowHeld(false);
  }

  async function placeOrder(id = newId(), hold = false): Promise<Order> {
    return addingTo
      ? api<Order>(`/orders/${addingTo.id}/items`, { body: { items: lines() } })
      : api<Order>("/orders", { body: { id, outlet_id: outletId, order_type: orderType, table_label: table || null,
          car_number: car || null, customer_name: customer || null, notes: notes || null, items: lines(), hold } });
  }

  /** "Other…" (split, part payment, discount, pay later): open the bill screen first. The kitchen slip is held
   *  until the bill is saved; closing the screen without saving drops the order and keeps the cart. */
  function holdAndBill() {
    if (needShift()) return;
    if (otpPending) { setError("Check the customer first: Send OTP on the offer item and enter the code they got"); return; }
    run(async () => {
      const order = await placeOrder(newId(), true);
      setHeldOrder(order.id);
      setBilling(order);
    });
  }
  function closeBilling() {
    const id = heldOrder;
    setBilling(null);
    setHeldOrder(null);
    if (id) void api(`/orders/${id}/drop-held`, { method: "POST" }).catch(() => {}).finally(() => setRefresh((n) => n + 1));
  }

  function send(thenBill = false) {
    if (otpPending) { setError("Check the customer first: Send OTP on the offer item and enter the code they got"); return; }
    run(async () => {
      const order = await placeOrder();
      setSent(order);
      resetCart();
      if (thenBill) setBilling(order);
    });
  }

  /** One tap: send to the kitchen and settle the whole bill in cash / UPI / card. */
  /** The box didn't answer: bill on this counter, print the bill and kitchen slips here, upload later. */
  function settleOffline(mode: PayMode, triedOrderId: string | null) {
    if (cart.some((l) => l.offer)) { setError("Offer codes can't be checked without the internet. Remove the offer item to bill offline."); return; }
    const r = billOffline({ cart, madeBy: { id: me!.user.id, name: me!.user.name }, orderType, table: orderType === "dine_in" ? table || null : null,
      car: orderType === "takeaway" ? car || null : null, customerName: customer || null, notes: notes || null, phone: phone || null,
      declined, mode, triedOrderId });
    resetCart();
    setOfflinePrint(r);
  }

  function settle(mode: PayMode) {
    if (orderType === "dine_in" && !table && !off.online) { setError("Pick a table for dine-in orders"); return; }
    if (!off.online) { run(async () => settleOffline(mode, null)); return; }
    run(async () => {
      const orderId = newId();
      let order: Order;
      try {
        order = await placeOrder(orderId, !addingTo);   // held: the kitchen gets it only once the bill is saved
      } catch (e) {
        if (!isOffline(e)) throw e;
        goOffline();
        settleOffline(mode, orderId);
        return;
      }
      setSent(order);
      const pv = await api<BillPreview>("/bills/preview", { body: { order_id: order.id, loyalty: loyalty ? { ...loyalty, phone } : null } });
      try {
        const bill = await api<Bill>("/bills", { body: { id: newId(), order_id: order.id, loyalty,
          customer: { name: customer || null, phone: declined ? null : phone, declined },
          payments: pv.total_paise - (pv.prepaid_paise || 0) > 0 ? [{ mode, amount_paise: pv.total_paise - (pv.prepaid_paise || 0), reference: null }] : [] } });
        resetCart();
        showBill(bill);
        setRefresh((n) => n + 1);
      } catch (e) {
        // the bill didn't save (no shift open, PIN needed…): nothing went to the kitchen yet. Finish it in the
        // full screen; closing that screen drops the order and keeps the cart.
        if (!addingTo) setHeldOrder(order.id); else resetCart();
        setBilling(order);
        throw e;
      }
    });
  }
  /** UPI that confirms itself: send the order, show this bill's own QR, the bill prints when the money lands. */
  function upiAutoPay() {
    run(async () => {
      const order = await placeOrder(newId(), !addingTo);   // goes to the kitchen when the QR request starts
      setSent(order);
      try {
        const req = await api<UpiReq>("/upi/requests", { body: { order_id: order.id, bill_id: newId(), loyalty, customer: { name: customer || null, phone: declined ? null : phone, declined } } });
        resetCart();
        setUpiReq(req);
      } catch (e) {
        if (!addingTo) setHeldOrder(order.id); else resetCart();
        setBilling(order); // nothing in the kitchen yet; take UPI on the outlet QR in the full dialog
        throw e;
      }
    });
  }
  /** Card machine linked: send the order, push the amount to this counter's machine, bill when approved. */
  function cardAutoPay(existing?: Order) {
    run(async () => {
      const order = existing ?? (await placeOrder(newId(), !addingTo));   // to the kitchen when the machine is asked
      if (!existing) setSent(order);
      if (!existing) lastCard.current = { customer: { name: customer || null, phone: declined ? null : phone, declined }, loyalty };
      const tid = myTerminal();
      if (!tid) { if (!existing) resetCart(); setPickTerminal(order); return; }
      try {
        const req = await api<CardReq>("/card/requests", { body: { order_id: order.id, bill_id: newId(), terminal_id: tid, ...lastCard.current } });
        if (!existing) resetCart();
        setCardReq(req);
      } catch (e) {
        if (!existing && !addingTo) setHeldOrder(order.id); else if (!existing) resetCart();
        setBilling(order);
        throw e;
      }
    });
  }
  /** The second tap: kitchen slip, bill and print in one go with the payment picked below the total. */
  /** eBill & Save: the bill goes to the customer on WhatsApp/SMS and nothing prints. */
  const ebillOnly = useRef(false);
  const [ebillNote, setEbillNote] = useState<string | null>(null);
  const showBill = (b: Bill) => {
    if (ebillOnly.current) {
      ebillOnly.current = false;
      setEbillNote(`Bill ${b.invoice_no} saved. E-bill sent to ${b.customer_phone ? "XXXXXX" + b.customer_phone.slice(-4) : "the customer"}, nothing printed.`);
    } else { setEbillNote(null); setPrinting(b); }
  };
  function ebillAndSave() {
    if (declined || !/^\d{10}$/.test((phone || "").replace(/\D/g, "").slice(-10))) { setError("Enter the customer's mobile number to send the e-bill"); return; }
    if (!off.online) { setError("E-bills need the internet. Use Save & Print"); return; }
    if (outlet && !outlet.wa_bills) { setError("WhatsApp bills are off for this outlet, so nothing would be sent. Turn them on in Settings › Outlets, or use Save & Print"); return; }
    saveAndPrint(true);
  }
  function saveAndPrint(ebill = false) {
    ebillOnly.current = ebill;
    if (otpPending) { setError("Check the customer first: Send OTP on the offer item and enter the code they got"); return; }
    if (!cart.length || busy) return;
    if (needShift()) return;
    if (prepaid > 0) return settle(payMode);   // part (or all) paid online already: just the rest
    if (payMode === "upi" && upiAuto.enabled && off.online) return upiAutoPay();
    if (payMode === "card" && upiAuto.card_enabled && off.online && terminals.length) return cardAutoPay();
    settle(payMode);
  }
  const keys = useRef({ saveAndPrint, kot: () => { if (cart.length && !busy && off.online) send(false); } });
  keys.current = { saveAndPrint, kot: () => { if (cart.length && !busy && off.online) send(false); } };
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "F2" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) { e.preventDefault(); keys.current.saveAndPrint(false); }
      else if (e.key === "F4") { e.preventDefault(); keys.current.kot(); }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);
  const billed = (b: Bill) => { if (heldOrder) { setHeldOrder(null); resetCart(); } setBilling(null); setPrinting(b); setRefresh((n) => n + 1); };
  const billedHere = (b: Bill) => { setBilling(null); showBill(b); setRefresh((n) => n + 1); };   // bills started with Save & Print / eBill & Save

  const fullTotal = quote ?? subtotal;
  const prepaid = Math.min(fullTotal, cart.reduce((s, l) => s + (l.offer?.prepaid || 0), 0));   // WhatsApp offers paid online
  const total = fullTotal - prepaid;   // what's left to collect
  const given = inputToPaise(tendered || "0") ?? 0;
  const presets = [...new Set([total, Math.ceil(total / 10000) * 10000, 50000, 100000, 200000].filter((p) => p >= total))].slice(0, 4);
  const upiLink = outlet?.upi_vpa && total > 0
    ? `upi://pay?pa=${encodeURIComponent(outlet.upi_vpa)}&pn=${encodeURIComponent(outlet.upi_payee_name || outlet.name)}&am=${(total / 100).toFixed(2)}&cu=INR`
    : null;

  // The customer screen (second monitor): shows the cart and the QR, and asks the customer for their number.
  const [thanks, setThanks] = useState<ScreenState["thanks"]>(null);
  useEffect(() => {
    if (!printing) return;
    setThanks({ amount_paise: printing.total_paise, token_no: printing.token_no, sms: !!printing.customer_phone });
    const t = setTimeout(() => setThanks(null), 7000);
    return () => clearTimeout(t);
  }, [printing]);
  // The keypad shows on the customer screen only when the cashier asks; otherwise the screen can't be touched.
  const [asking, setAsking] = useState(false);
  const [ads, setAds] = useState<ScreenState["ads"]>([]);
  useEffect(() => { if (!cart.length || declined || cleanMobile(phone)) setAsking(false); }, [cart.length, declined, phone]);
  const screenState: ScreenState = {
    brand: { app_name: branding?.app_name || "Welcome", logo_url: branding?.logo_url || null, primary_color: branding?.primary_color || "#138996", outlet: outlet?.name || "" },
    // While a UPI QR is out the cart is already cleared: show the bill it is for.
    lines: cart.length || !upiReq?.slip ? cart.map((l) => ({ name: l.item.name + (short(l.variant.name) ? ` (${short(l.variant.name)})` : ""), qty: l.qty, amount_paise: unitPrice(l) * l.qty }))
      : upiReq.slip.lines.map((l) => ({ name: l.item_name + (short(l.variant_name) ? ` (${short(l.variant_name)})` : ""), qty: l.qty, amount_paise: l.gross_paise })),
    total_paise: cart.length ? total : upiReq?.slip ? upiReq.slip.total_paise : 0,
    discount_paise: cart.length ? loyAmount : upiReq?.slip ? upiReq.slip.discount_paise : 0,
    ask: asking && canBill && cart.length > 0 && !declined && !upiReq,
    phone: cleanMobile(phone) || "", name: customer,
    qr: upiReq && upiReq.status === "waiting" && upiReq.upi_string ? { upi: upiReq.upi_string, amount_paise: upiReq.amount_paise }
      : payMode === "upi" && upiLink && cart.length ? { upi: upiLink, amount_paise: total } : null,
    thanks: cart.length ? null : thanks,
    ads,
  };
  const screenOn = useCounterScreen(screenState, (m) => {
    if (m.t === "customer") { setPhone(m.phone); if (m.name) setCustomer(m.name); setDeclined(false); setError(null); setAsking(false); }
    else if (m.t === "skip") { setDeclined(true); setAsking(false); }
    else if (m.t === "timeout") { setAsking(false); setError("The customer didn't enter a number. Ask again, type it, or tap No number."); }
  });
  // Ads for this outlet's customer screen: fetched when a screen is connected, refreshed every 10 minutes.
  useEffect(() => {
    if (!screenOn || !outletId || !off.online) return;
    let live = true;
    const load = () => api<ScreenState["ads"]>(`/outlets/${outletId}/ads`).then((a) => { if (live) setAds(a); }).catch(() => undefined);
    load();
    const t = setInterval(load, 600000);
    return () => { live = false; clearInterval(t); };
  }, [screenOn, outletId, off.online]);

  return (
    <>
    {can("billing") && <OfflineBar />}
    {outletId && can("billing") && off.online && <div ref={shiftRef}><ShiftBar key={`${outletId}-${refresh}`} outletId={outletId} compact onChange={(sh) => setShiftOpen(!!sh)} /></div>}
    <div className="pos pp">
      <div className="pos-menu">
        {outletId && off.online && <PendingOrders outletId={outletId} onBilled={billed} />}
        <div className="pos-search">
          {!me?.outlet_id && outlets.length > 1 && (
            <Select value={outletId} onChange={(e) => { setOutletId(e.target.value); setCart([]); }}>
              {outlets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </Select>
          )}
          <input ref={searchRef} className="input search" placeholder="Search, short code, or scan" value={search} data-scan="self"
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && looksScanned(search)) { void scanned(search); setSearch(""); return; }
              if (e.key === "Enter" && shown[0]) { addLine(shown[0], shown[0].variants[0]); setSearch(""); }
              if (e.key === "Escape") setSearch("");
            }} />
          <kbd className="hint">/</kbd>
          <button className="icon-btn scan-btn" onClick={() => setCamera(true)} aria-label="Scan with the camera" title="Scan a barcode or a customer's offer QR"><ScanLine size={20} /></button>
          <span className="tool-sep" aria-hidden />
          {off.online && outletId && can("billing") && (
            <input className="input bill-find" placeholder="Bill no" aria-label="Open a bill by its number or the customer's mobile" value={billQ}
              onChange={(e) => setBillQ(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && billQ.trim()) { setShowRecent(true); } if (e.key === "Escape") setBillQ(""); }} />
          )}
          {held.length > 0 && <button className="choice sold-toggle held-btn" onClick={() => setShowHeld(true)} aria-label={`${held.length} on hold`}>Held <span className="badge">{held.length}</span></button>}
          {off.online && outletId && can("billing") && <button className="choice sold-toggle" onClick={() => setShowRecent(true)} title="Today's last bills: reprint or edit">Recent</button>}
          {off.online && <button className={`choice sold-toggle ${soldMode ? "on" : ""}`} aria-pressed={soldMode} onClick={() => setSoldMode(!soldMode)}
            title="Tap items to mark them sold out for today">{soldMode ? "Done" : "Sold out"}</button>}
        </div>
        {camera && <CameraScan onClose={() => setCamera(false)} onScan={(c) => { setCamera(false); void scanned(c); }} />}
        {soldMode && <p className="sold-hint">Tap an item (or size) to mark it sold out for today. Tap again to bring it back. Kiosk and QR menu update at once.</p>}
        <div className="pos-cats">
          {menu?.categories.map((c) => (
            <button key={c.id} className={!search && cat === c.id ? "active" : ""} style={{ ["--cat" as string]: c.color || "var(--brand)" }}
              onClick={() => { setCat(c.id); setSearch(""); }}>{c.name}</button>
          ))}
        </div>
        <div className="pos-grid">
          {shown.map((i) => {
            const multi = i.variants.length > 1;
            const mine = cart.filter((l) => l.item.item_id === i.item_id);
            const inCart = mine.reduce((s, l) => s + l.qty, 0);
            const last = mine[mine.length - 1];
            return (
              <div key={i.item_id} className={`tile ${i.variants.every((v) => v.sold_out) ? "sold" : ""} ${soldMode ? "sold-mode" : ""} ${inCart ? "in-cart" : ""}`} style={{ ["--cat" as string]: catColor(i.category_id) || "var(--brand)" }}>
                <button className="tile-main" onClick={() => addLine(i, i.variants[0])}>
                  {i.variants.every((v) => v.sold_out) && <span className="sold-tag">Sold out</span>}
                  <span className="tile-name"><FoodDot type={i.food_type} /> {i.name}</span>
                  {!multi && <span className="tile-price">{formatPaise(i.variants[0].price_paise)}</span>}
                  {i.short_code && <span className="tile-code">{i.short_code}</span>}
                </button>
                {multi && (
                  <div className="tile-sizes">
                    {i.variants.map((v) => (
                      <button key={v.variant_id} className={v.sold_out ? "sold" : ""} onClick={() => addLine(i, v)} aria-label={v.sold_out ? `${i.name} ${v.name}, sold out` : undefined}>
                        <span>{short(v.name)}</span><strong>{v.sold_out ? "Sold out" : formatPaise(v.price_paise)}</strong>
                      </button>
                    ))}
                  </div>
                )}
                {i.addon_groups.length > 0 && <button className="tile-addons" onClick={() => setPicking(i)}>+ Add-ons</button>}
                {inCart > 0 && !soldMode && (
                  <div className="tile-step">
                    <button onClick={() => setQty(last.key, last.qty - 1)} aria-label={`One less ${i.name}`}>−</button>
                    <span>{inCart}</span>
                    <button onClick={() => addLine(last.item, last.variant, last.addonIds)} aria-label={`One more ${i.name}`}>+</button>
                  </div>
                )}
              </div>
            );
          })}
          {menu && shown.length === 0 && <p className="muted">{search ? "No item matches that." : "No items here yet. Add them under Menu."}</p>}
        </div>
      </div>

      {/* Phones: the bill stays one tap away at the bottom of the screen. */}
      {cart.length > 0 && (
        <div className="cart-jump">
          <button className="cj-view" onClick={() => document.querySelector(".pos-cart")?.scrollIntoView({ behavior: "smooth", block: "start" })}>
            <span>{count} item{count === 1 ? "" : "s"} · View bill</span><strong>{formatPaise(total)}</strong>
          </button>
          {canBill && !addingTo && (
            <button className="cj-save" disabled={busy || !outletId || (payMode === "cash" && given > 0 && given < total)} onClick={() => saveAndPrint(false)}>
              Save &amp; Print<small>{payMode === "cash" ? "Cash" : payMode === "upi" ? "UPI" : "Card"}</small>
            </button>
          )}
        </div>
      )}
      <aside className="pos-cart">
        {addingTo ? (
          <div className="banner">Adding to token #{addingTo.token_no}{addingTo.table_label ? `, table ${addingTo.table_label}` : ""} <button className="link" onClick={() => setAddingTo(null)}>Cancel</button></div>
        ) : (
          <>
            {allowedTypes.length > 1 && <div className="seg">
              {allowedTypes.map((t) => (
                <button key={t} className={orderType === t ? "active" : ""} onClick={() => setOrderType(t)}>{ORDER_TYPE_LABEL[t]}</button>
              ))}
            </div>}
            {allowedTypes.length === 1 && <p className="small muted only-type">{ORDER_TYPE_LABEL[allowedTypes[0]]} orders</p>}
            {nums && (nums.next || nums.last) && (
              <div className="bill-nums">
                {nums.next && <span>Bill no <strong>{nums.next}</strong></span>}
                {nums.last && <button className="link small" title="Print or edit the last bill" onClick={() => { setBillQ(nums.last!.invoice_no); setShowRecent(true); }}>
                  Last: {nums.last.invoice_no} · {formatPaise(nums.last.total_paise)}</button>}
              </div>
            )}
            <div className="cart-meta">
              {orderType === "dine_in" && <Input placeholder="Table, e.g. T4" value={table} onChange={(e) => setTable(e.target.value.toUpperCase())} />}
              {canBill && <Input inputMode="tel" placeholder="Customer mobile" aria-label="Customer mobile, optional" value={phone}
                onChange={(e) => { setPhone(e.target.value); if (e.target.value) setDeclined(false); }} />}
              {orderType === "takeaway" && (outlet?.car_number_required || open.car || car) && (
                <Input placeholder={outlet?.car_number_required ? "Car number (required)" : "Car number"} value={car} autoFocus={open.car && !car}
                  onChange={(e) => setCar(e.target.value.toUpperCase())} />
              )}
              {(open.name || customer) && <Input placeholder="Customer name" value={customer} autoFocus={open.name && !customer} onChange={(e) => setCustomer(e.target.value)} />}
              {(noteOpen || notes) && <Input className="input meta-wide" placeholder="Note for the kitchen" aria-label="Note for the kitchen" value={notes} autoFocus={noteOpen && !notes} onChange={(e) => setNotes(e.target.value)} />}
            </div>
            <div className="meta-chips">
              {!customer && !open.name && <button className="meta-chip" onClick={() => setOpen({ ...open, name: true })}><User size={16} aria-hidden /> Name</button>}
              {orderType === "takeaway" && !outlet?.car_number_required && !car && !open.car && <button className="meta-chip" onClick={() => setOpen({ ...open, car: true })}><Car size={16} aria-hidden /> Car no</button>}
              {!notes && !noteOpen && <button className="meta-chip" onClick={() => setNoteOpen(true)}><MessageSquareText size={16} aria-hidden /> Kitchen note</button>}
            </div>
          </>
        )}
        <div className="cart-head" aria-hidden><span>Items</span><span>Qty</span><span>Price</span></div>
        <ul className="cart-lines">
          {cart.map((l) => (
            <li key={l.key}>
              <div className="grow">
                <span className="cart-name">{l.item.name}</span>{short(l.variant.name) && <span className="cart-size"> {short(l.variant.name)}</span>}
                {l.offer && <div className="offer-tag">🎁 {l.offer.name} · {l.offer.code} <s className="muted">{formatPaise(l.variant.price_paise)}</s>
                  {!!l.offer.prepaid && <span className="paid-online"> · Paid online ✓</span>}</div>}
                {l.offer?.phone && <div className="offer-who">👤 {l.offer.cust || "Customer"} · {l.offer.phone.replace(/^(\d{5})(\d{5})$/, "$1 $2")}</div>}
                {l.offer?.needsOtp && <OfferOtp code={l.offer.code} phone={l.offer.phone || ""} outletId={outletId} onDone={() => verified(l.offer!.code)} />}
                {l.addonIds.length > 0 && <div className="muted small">+ {l.item.addon_groups.flatMap((g) => g.addons).filter((a) => a.id && l.addonIds.includes(a.id)).map((a) => a.name).join(", ")}</div>}
              </div>
              <div className="qty-ctl">
                <button onClick={() => setQty(l.key, l.qty - 1)} aria-label={`One less ${l.item.name}`}>−</button>
                <span>{l.qty}</span>
                <button onClick={() => setQty(l.key, l.qty + 1)} aria-label={`One more ${l.item.name}`}>+</button>
              </div>
              <span className="price">{formatPaise(unitPrice(l) * l.qty)}</span>
            </li>
          ))}
          {cart.length === 0 && <li className="cart-empty">No items yet. Tap an item on the left.</li>}
        </ul>
        {/* With nothing in the bill, the open orders (pay-later, tables) fill this space so they can be billed. */}
        {outletId && off.online && cart.length === 0 && <ActiveOrders key={refresh} outletId={outletId} onAdd={(o) => { setAddingTo(o); setSent(null); }}
          onBill={can("billing") ? setBilling : undefined} tables={outlet?.table_labels || []} />}

        <div className="cart-foot">
        {canBill && cart.length > 0 && !addingTo && (
          <div className="cust-row">
            {screenOn
              ? (!cleanMobile(phone) && (asking
                  ? <p className="muted small cs-status"><span className="dot-pulse" aria-hidden /> Customer is typing on their screen… <button className="link" onClick={() => setAsking(false)}>Stop</button></p>
                  : <span className="cs-ask-wrap">
                      {declined && <span className="muted small cs-status">Customer skipped the number.</span>}
                      <button className="link small cs-ask" onClick={() => { setError(null); setDeclined(false); setAsking(true); }}>{declined ? "Ask again on their screen" : "Ask customer on their screen"}</button>
                    </span>))
              : <button className="link small" onClick={openCustomerScreen}>Open customer screen</button>}
          </div>
        )}
        {canBill && cart.length > 0 && !declined && off.online && !addingTo && <LoyaltyBox phone={phone} gross={subtotal} value={loy} onInfo={(l) => { rewardOf.current = l ? l.reward_paise : 0; }} onChange={(u) => {
          setLoy(u);
          // the reward is worth at most the bill; the server checks again when billing
          setLoyAmount(u.points_paise + (u.use_reward ? Math.min(rewardOf.current, subtotal) : 0));
        }} />}
        {prepaid > 0 && <div className="cart-prepaid"><span>Paid online (WhatsApp offer)</span><span>−{formatPaise(prepaid)}</span></div>}
        <div className="cart-total">
          <span>{prepaid > 0 ? "To collect" : null}{prepaid > 0 ? null : count ? `${count} item${count === 1 ? "" : "s"}` : "Total"}{count > 0 && <small>{quote !== null ? " incl. GST" : quoteFailed ? " + GST" : " adding GST…"}</small>}
            {count > 0 && quote === null && quoteFailed && <> <button className="link small" onClick={() => setQuoteTry((n) => n + 1)}>Try again</button></>}</span>
          <strong className={count > 0 && quote === null ? "pending-total" : ""}>{formatPaise(total)}</strong>
        </div>

        {canBill && !addingTo && (
          <div className="pay-modes" role="radiogroup" aria-label="Payment">
            {(["cash", "upi", "card"] as PayMode[]).map((m) => (
              <button key={m} role="radio" aria-checked={payMode === m} className={`pay-mode pay-${m} ${payMode === m ? "on" : ""}`} onClick={() => setPayMode(m)}>
                <span className="radio" aria-hidden />{m === "cash" ? "Cash" : m === "upi" ? "UPI" : "Card"}
              </button>
            ))}
            <button className="pay-mode pay-more" disabled={busy || cart.length === 0 || !outletId || !off.online} onClick={holdAndBill}
              title="Discount, split payment, pay later or a company bill. Nothing goes to the kitchen until you save the bill.">Other…</button>
          </div>
        )}
        {canBill && cart.length > 0 && !addingTo && payMode === "cash" && (
          <div className="tender">
            <div className="presets">
              {presets.filter((p) => p !== total).slice(0, 3).map((p) => <button key={p} className={given === p ? "on" : ""} onClick={() => setTendered(given === p ? "" : String(p / 100))}>{formatPaise(p)}</button>)}
              <Input inputMode="decimal" placeholder="Cash given" aria-label="Cash given (optional)" value={tendered} onChange={(e) => setTendered(e.target.value)} />
            </div>
            {given > 0 && <p className={given >= total ? "change" : "error"}>{given >= total ? <>Return <strong>{formatPaise(given - total)}</strong></> : `Short by ${formatPaise(total - given)}`}</p>}
          </div>
        )}
        {canBill && cart.length > 0 && !addingTo && payMode === "upi" && !(upiAuto.enabled && off.online) && (
          <div className="tender upi">
            {upiLink ? <QrImage text={upiLink} size={150} label="UPI QR for this bill" /> : <p className="muted small">Add the outlet's UPI ID under Outlets to show a QR here.</p>}
            <p className="muted small">Print once the money shows on your phone.</p>
          </div>
        )}
        <ErrorText error={error} />
        <div className="send-row">
          {!off.online && <p className="muted small grow">{canBill ? "No internet: Cash, UPI and Card bills still work. Discounts, split bills and pay-later come back with the internet." : "No internet. Take the order on paper or send it to the billing counter."}</p>}
          {canBill && !addingTo && (
            <Button className="save-print grow" disabled={busy || cart.length === 0 || !outletId || (payMode === "cash" && given > 0 && given < total)} onClick={() => saveAndPrint(false)}
              title="Sends the order to the kitchen, settles the bill and prints it (F2)">
              Save &amp; Print{cart.length > 0 && <span className="sp-amt"> {formatPaise(total)}</span>}
            </Button>
          )}
          {canBill && !addingTo && off.online && (
            <Button variant="ghost" className="ebill-btn" disabled={busy || cart.length === 0 || !outletId || (payMode === "cash" && given > 0 && given < total)} onClick={ebillAndSave}
              title="Settles the bill and sends it to the customer's mobile on WhatsApp. Nothing prints (saves paper)">
              eBill &amp; Save
            </Button>
          )}
          {!addingTo && <Button variant="ghost" className="hold-btn" disabled={cart.length === 0} onClick={holdCart}
            title="Put this order aside and serve the next customer">Hold</Button>}
          {off.online && (
            <Button variant={canBill && !addingTo ? "ghost" : "primary"} className={`kot-only ${canBill && !addingTo ? "" : "grow"}`} disabled={busy || cart.length === 0 || !outletId} onClick={() => send(false)}
              title="Sends the order to the kitchen; bill it later from Open orders (F4)">
              {addingTo ? "Send added items" : canBill ? "KOT" : "Send to kitchen"}
            </Button>
          )}
        </div>
        </div>
        {offlineDone && cart.length === 0 && (
          <div className="sent">Bill <strong>{offlineDone.invoice_no}</strong>, token <strong>#{offlineDone.token_no}</strong> printed with its kitchen slips. Hand the slips to the kitchen.</div>
        )}
        {ebillNote && cart.length === 0 && <div className="sent">{ebillNote}</div>}
        {sent && (
          <div className="sent">
            {sent.merged_into_existing ? <>Added to table {sent.table_label}'s open order, token <strong>#{sent.token_no}</strong></> :
              <>Token <strong>#{sent.token_no}</strong> sent to {sent.kots.filter((k) => k.status === "new").map((k) => k.prep_area_name).join(" and ")}</>}
          </div>
        )}
      </aside>

      {picking && <VariantPicker item={picking} onClose={() => setPicking(null)} onPick={(v, a) => { addLine(picking, v, a); setPicking(null); }} />}
      {billing && <BillDialog order={billing} outlet={outlet} onClose={closeBilling} onBilled={billed}
        upiAuto={upiAuto.enabled && off.online} onUpiRequest={(r) => { if (heldOrder) { setHeldOrder(null); resetCart(); } setBilling(null); setUpiReq(r); }} />}
      {printing && <PrintBill bill={printing} onDone={() => setPrinting(null)} />}
      {outlet && <KotAutoPrinter printKey={outlet.print_key || ""} enabled={!!outlet.print_kots} />}
      {showHeld && <HeldList held={held} onResume={resumeHeld} onClose={() => setShowHeld(false)}
        onDrop={(h) => { const rest = held.filter((x) => x.id !== h.id); keepHeld(rest); if (!rest.length) setShowHeld(false); }} />}
      {showRecent && outletId && <RecentBills outletId={outletId} q={billQ.trim()} isManager={can("approve")} onClose={() => { setShowRecent(false); setBillQ(""); }} onPrint={(b) => { setShowRecent(false); setBillQ(""); setPrinting(b); }} />}
      {cardReq && <CardAuto request={cardReq} onBilled={(b) => { setCardReq(null); billedHere(b); }} onClose={() => { setCardReq(null); setRefresh((n) => n + 1); }}
        onRetry={() => { const o = cardReq.order_id; setCardReq(null); cardAutoPay({ id: o } as Order); }} />}
      {pickTerminal && (
        <div className="modal-back" onClick={() => setPickTerminal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Which card machine is at this counter?</h2>
            <p className="muted small">Asked once on this device. Change it later by clearing it under Setup &gt; Payments.</p>
            <div className="chips">{terminals.filter((t) => t.is_active).map((t) => <button key={t.id} className="choice big" onClick={() => {
              try { localStorage.setItem(termKey, t.id); } catch { /* */ }
              const o = pickTerminal; setPickTerminal(null); cardAutoPay(o);
            }}>{t.name}</button>)}</div>
          </div>
        </div>
      )}
      {upiReq && <UpiAuto request={upiReq} onBilled={(b) => { setUpiReq(null); billedHere(b); }} onClose={() => { setUpiReq(null); setRefresh((n) => n + 1); }}
        onLater={() => { setUpiReq(null); setRefresh((n) => n + 1); }} />}
      {upiAuto.enabled && outletId && can("billing") && <UpiWatcher outletId={outletId} hideId={upiReq?.id} onPrint={(b) => setPrinting(b)} />}
      {offlinePrint && <PrintOffline result={offlinePrint} onDone={() => { setOfflineDone(offlinePrint.bill); setOfflinePrint(null); }} />}
    </div>
    </>
  );
}

function VariantPicker({ item, onPick, onClose }: { item: OutletMenuItem; onClose: () => void;
  onPick: (v: OutletMenuVariant, addonIds: string[]) => void }) {
  const [variant, setVariant] = useState(item.variants[0]);
  const [addons, setAddons] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  function toggle(groupMax: number, groupIds: string[], id: string) {
    setAddons((cur) => {
      if (cur.includes(id)) return cur.filter((x) => x !== id);
      const inGroup = cur.filter((x) => groupIds.includes(x));
      const next = groupMax === 1 ? [...cur.filter((x) => !groupIds.includes(x)), id] : inGroup.length >= groupMax ? cur : [...cur, id];
      return next;
    });
  }
  function confirm() {
    for (const g of item.addon_groups) {
      const n = g.addons.filter((a) => a.id && addons.includes(a.id)).length;
      if (n < g.min_select) { setError(`Pick at least ${g.min_select} from ${g.name}`); return; }
    }
    onPick(variant, addons);
  }
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>{item.name}</h2>
        <div className="chips">
          {item.variants.map((v) => (
            <button key={v.variant_id} className={`choice ${v.variant_id === variant.variant_id ? "on" : ""}`} onClick={() => setVariant(v)}>
              {v.name} · {formatPaise(v.price_paise)}
            </button>
          ))}
        </div>
        {item.addon_groups.map((g) => {
          const ids = g.addons.map((a) => a.id!).filter(Boolean);
          return (
            <div key={g.id}>
              <h3>{g.name} <span className="muted small">{g.min_select ? `pick ${g.min_select}–${g.max_select}` : `up to ${g.max_select}`}</span></h3>
              <div className="chips">
                {g.addons.filter((a) => a.is_active).map((a) => (
                  <button key={a.id} className={`choice ${a.id && addons.includes(a.id) ? "on" : ""}`} onClick={() => a.id && toggle(g.max_select, ids, a.id)}>
                    {a.name}{a.price_paise ? ` +${formatPaise(a.price_paise)}` : ""}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
        <ErrorText error={error} />
        <div className="row">
          <Button onClick={confirm}>Add</Button>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
        </div>
      </div>
    </div>
  );
}

const STATUS_LABEL = { pending: "Waiting", new: "Sent", preparing: "Preparing", ready: "Ready", completed: "Done", cancelled: "Cancelled" } as const;

function ActiveOrders({ outletId, onAdd, onBill, tables }: { outletId: string; onAdd: (o: Order) => void; onBill?: (o: Order) => void; tables: string[] }) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [changing, setChanging] = useState<{ order: Order; mode: "split" | "move" } | null>(null);
  const [q, setQ] = useState("");
  const [cancelling, setCancelling] = useState<Order | null>(null);
  const { error, run } = useAction();
  const query = /^\d{1,3}$/.test(q.trim()) ? `&token=${q.trim()}` : q.trim() ? `&car=${encodeURIComponent(q.trim())}` : "";
  usePolling(async () => setOrders(await api<Order[]>(`/orders?outlet_id=${outletId}${query}`)), 5000, [outletId, query], { outletId, topics: ["orders", "bills"] });
  return (
    <div className="active-orders">
      <h3>Open orders</h3>
      <Input placeholder="Find by token or car number (last 4 digits)" value={q} onChange={(e) => setQ(e.target.value)} />
      <ErrorText error={error} />
      <ul>
        {orders.map((o) => (
          <li key={o.id} className={`order-row st-${o.status}`}>
            <span className="token">#{o.token_no}</span>
            <span className="grow">
              {o.order_type === "dine_in" ? `Table ${o.table_label}` : o.car_number ? `Car ${o.car_number}` : ORDER_TYPE_LABEL[o.order_type]}
              <span className="muted small"> · {o.kots.map((k) => `${k.prep_area_name}: ${k.status}`).join(" · ")}</span>
            </span>
            <span className={`status-pill st-${o.status}`}>{o.status === "completed" && !o.invoice_no ? "Served · not billed" : STATUS_LABEL[o.status]}</span>
            {o.invoice_no ? <span className="badge">Billed</span> : <>
              <button className="link" onClick={() => onAdd(o)}>Add</button>
              {onBill && <button className="link" onClick={() => onBill(o)}>Bill</button>}
              {onBill && o.kots.flatMap((k) => k.lines).length > 0 && <button className="link" onClick={() => setChanging({ order: o, mode: "split" })}>Split</button>}
              {o.order_type === "dine_in" && <button className="link" onClick={() => setChanging({ order: o, mode: "move" })}>Move</button>}
              <button className="link danger" onClick={() => setCancelling(o)}>Cancel</button>
            </>}
            {o.status === "ready" && (
              <button className="link" onClick={() => run(async () => {
                await api(`/orders/${o.id}/complete`, { method: "POST" });
                setOrders((list) => (o.invoice_no ? list.filter((x) => x.id !== o.id) : list.map((x) => (x.id === o.id ? { ...x, status: "completed" } : x))));
              })}>{o.order_type === "dine_in" ? "Served" : "Handed over"}</button>
            )}
          </li>
        ))}
        {orders.length === 0 && <li className="muted">No open orders.</li>}
      </ul>
      {changing && <SplitMove order={changing.order} mode={changing.mode} tables={tables} onClose={() => setChanging(null)}
        onDone={async () => { setChanging(null); setOrders(await api<Order[]>(`/orders?outlet_id=${outletId}${query}`)); }} />}
      {cancelling && (
        <ApprovalDialog title={`Cancel token #${cancelling.token_no}? The kitchen will stop making it.`} onClose={() => setCancelling(null)}
          onSubmit={async (reason, pin) => {
            await api(`/orders/${cancelling.id}/cancel`, { body: { reason, manager_pin: pin } });
            setOrders((l) => l.filter((x) => x.id !== cancelling.id));
          }} />
      )}
    </div>
  );
}


/** An offer that needs the customer checked: a code goes to their WhatsApp, they read it out, the cashier types it. */
function OfferOtp({ code, phone, outletId, onDone }: { code: string; phone: string; outletId: string; onDone: () => void }) {
  const [sent, setSent] = useState(false);
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async (path: string, body?: unknown) => {
    setBusy(true); setErr(null);
    try { await api(`/offers/codes/${code}/${path}?outlet_id=${outletId}`, body ? { body } : { method: "POST" }); return true; }
    catch (e) { setErr(e instanceof Error ? e.message : "Try again"); return false; }
    finally { setBusy(false); }
  };
  return (
    <div className="offer-otp">
      {!sent ? (
        <button className="btn btn-small" disabled={busy} onClick={async () => { if (await go("otp")) setSent(true); }}>Send OTP to …{phone.slice(-4)}</button>
      ) : (
        <span className="row">
          <input className="input otp-in" inputMode="numeric" maxLength={6} autoFocus value={otp} placeholder="OTP" aria-label="OTP the customer got"
            onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))} onKeyDown={async (e) => { if (e.key === "Enter" && otp.length >= 4 && await go("verify", { otp })) onDone(); }} />
          <button className="btn btn-small" disabled={busy || otp.length < 4} onClick={async () => { if (await go("verify", { otp })) onDone(); }}>Verify</button>
          <button className="link small" disabled={busy} onClick={() => go("otp")}>Resend</button>
        </span>)}
      {err && <div className="error small">{err}</div>}
    </div>
  );
}
