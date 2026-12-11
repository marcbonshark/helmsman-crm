// Helmsman AI — in-app assistant for Nautical Comfort Consultants.
// Calls the Google Gemini API (generateContent + function calling). Every tool runs here, with the
// signed-in user's own Supabase auth, and is read-only: bookings and service logs come back as
// proposals that the user confirms in the app. The Gemini key lives only in the Edge Function secrets.
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

const PRIMARY_MODEL = "gemini-3.8-flash";
const FALLBACK_MODEL = "gemini-3.5-flash-lite";
const HOURLY_LIMIT = 20;
const MAX_TOOL_ROUNDS = 6;
const TZ = "America/New_York";
const GEMINI_BASE = Deno.env.get("GEMINI_BASE_URL") || "https://generativelanguage.googleapis.com"; // override only for local tests
const BUSY = "Assistant is busy — try again in a minute.";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ---------------- business rules (same as index.html) ----------------
const BIZ = "Nautical Comfort Consultants";
const RATES = { serviceCall: 250, includedHours: 0.5, halfHour: 95, taxRate: 0.06625 };
const SERVICE_TYPES = ["Annual A/C Tune-Up", "A/C Repair", "Ice Maker Repair", "Refrigeration Repair",
  "Refrigerant Recharge & Leak Detection", "Water Pump Repair", "Installation (Split/Self-contained)",
  "Spring Commissioning", "Fall Winterization"];
const SPRING = "Spring Commissioning", FALL = "Fall Winterization", TUNEUP = "Annual A/C Tune-Up", INSTALL = "Installation (Split/Self-contained)";
const UNIT_RESET_TYPES = new Set([TUNEUP, INSTALL]);
const AREA_TOWNS: Record<string, string[]> = {
  Local: ["belmar", "manasquan", "brielle", "point pleasant", "forked river"],
  North: ["atlantic highlands", "keyport"],
  South: ["barnegat", "cape may"],
};
const DEFAULT_TECH = "Ryan Kowalski";
const DAY_START = 8, DAY_END = 17;

const r2 = (n: number) => Math.round(Number((Number(n) * 100).toFixed(6))) / 100;
const halfUp = (h: unknown) => Math.ceil(Math.round(Math.max(0, Number(h) || 0) * 2 * 1e6) / 1e6) / 2;
function priceJob(p: { labor_hours?: unknown; travel_hours?: unknown; parts_cost?: unknown }, area: string) {
  const extraLabor = halfUp(Math.max(0, (Number(p.labor_hours) || 0) - RATES.includedHours));
  const travel = area === "Local" ? 0 : halfUp(p.travel_hours);
  const parts = r2(Math.max(0, Number(p.parts_cost) || 0));
  const laborCharge = extraLabor * 2 * RATES.halfHour;
  const travelCharge = travel * 2 * RATES.halfHour;
  const subtotal = r2(RATES.serviceCall + laborCharge + travelCharge + parts);
  const tax = r2(subtotal * RATES.taxRate);
  return { service_call: RATES.serviceCall, extra_labor_hours: extraLabor, labor_charge: laborCharge, travel_hours_billed: travel,
    travel_charge: travelCharge, parts, subtotal, tax, total: r2(subtotal + tax) };
}

// ---------------- dates (America/New_York) ----------------
const pad = (n: number) => String(n).padStart(2, "0");
function todayNY() {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return p; // YYYY-MM-DD
}
const d12 = (iso: string) => new Date(iso + "T12:00:00Z");
const isoOf = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const addDays = (iso: string, n: number) => { const d = d12(iso); d.setUTCDate(d.getUTCDate() + n); return isoOf(d); };
const addMonths = (iso: string, n: number) => {
  const [y, m, d] = iso.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1, 12));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last)); return isoOf(t);
};
const dow = (iso: string) => d12(iso).getUTCDay();
const isWeekend = (iso: string) => dow(iso) === 0 || dow(iso) === 6;
const daysBetween = (a: string, b: string) => Math.round((d12(b).getTime() - d12(a).getTime()) / 86400000);
const mondayOf = (iso: string) => { const d = dow(iso); return addDays(iso, d === 0 ? -6 : 1 - d); };
const fmtDate = (iso: string | null) => iso ? d12(iso).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" }) : "—";
const isISO = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(d12(s).getTime());
const timeToHours = (t: unknown) => { if (!t) return null; const m = String(t).match(/^(\d{1,2}):(\d{2})/); return m ? Number(m[1]) + Number(m[2]) / 60 : null; };
const fmtHour = (h: number) => { const hh = Math.floor(h), mm = Math.round((h - hh) * 60); return `${((hh + 11) % 12) + 1}:${pad(mm)} ${hh >= 12 ? "PM" : "AM"}`; };
const maxOf = (a: (string | null | undefined)[]) => (a.filter(Boolean) as string[]).sort().pop() || null;
const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
function seasonYears(today: string) { const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7)) - 1; return { spring: m >= 5 ? y + 1 : y, fall: m < 3 ? y - 1 : y }; }

// ---------------- shop data ----------------
type Row = Record<string, any>;
type Shop = { customers: Row[]; boats: Row[]; units: Row[]; records: Row[]; today: string; userText?: string };

async function loadShop(sb: SupabaseClient, today: string): Promise<Shop> {
  const [c, b, u, r] = await Promise.all([
    sb.from("customers").select("*").order("name"),
    sb.from("boats").select("*").order("name"),
    sb.from("units").select("*").order("created_at"),
    sb.from("service_records").select("*").order("service_date", { ascending: false }),
  ]);
  const err = c.error || b.error || u.error || r.error;
  if (err) throw new Error("Could not read shop data: " + err.message);
  return { customers: c.data!, boats: b.data!, units: u.data!, records: r.data!, today };
}
const recSubtotal = (r: Row) => Number(r.subtotal ?? r.cost ?? 0);
const recTotal = (r: Row) => Number(r.total ?? r.cost ?? 0);
const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, " ").trim();

function ctx(shop: Shop) {
  const cust = (id: string) => shop.customers.find((c) => c.id === id) || {};
  const boat = (id: string) => shop.boats.find((b) => b.id === id) || {};
  const unit = (id: string) => shop.units.find((u) => u.id === id) || {};
  const unitsOfBoat = (id: string) => shop.units.filter((u) => u.boat_id === id);
  const areaOfBoat = (b: Row) => cust(b.customer_id).service_area || "Local";
  const unitName = (u: Row) => `${u.location || u.unit_type} — ${`${u.brand || ""} ${u.model || ""}`.trim() || u.system_type || u.unit_type}`;
  const recView = (r: Row) => {
    const u = unit(r.unit_id), b = boat(u.boat_id), c = cust(b.customer_id);
    const s = timeToHours(r.start_time);
    return { record_id: r.id, date: r.service_date, day: fmtDate(r.service_date), status: r.status, service_type: r.service_type,
      time: r.status === "Scheduled" && s != null ? `${fmtHour(s)}–${fmtHour(s + (Number(r.duration_hours) || 4))}` : undefined,
      customer: c.name, boat: b.name, marina: b.marina, service_area: c.service_area || "Local", unit: unitName(u), tech: r.tech,
      work: r.work_done, parts: r.parts || undefined, labor_hours: Number(r.labor_hours) || 0, travel_hours: Number(r.travel_hours) || 0,
      parts_cost: Number(r.parts_cost) || 0, subtotal_before_tax: recSubtotal(r), tax: Number(r.tax ?? 0), total: recTotal(r) };
  };
  // Same due-date logic as the app: 12 months (or the unit's interval) after its last tune-up / installation,
  // or after the boat's last completed spring commissioning. Winterizations and repairs don't reset it.
  const enriched = () => {
    const springDone: Record<string, string> = {}, springBooked: Record<string, Row> = {};
    for (const r of shop.records) {
      if (r.service_type !== SPRING) continue;
      const bId = unit(r.unit_id).boat_id; if (!bId) continue;
      if (r.status === "Completed") springDone[bId] = maxOf([springDone[bId], r.service_date])!;
      else if (!springBooked[bId] || r.service_date < springBooked[bId].service_date) springBooked[bId] = r;
    }
    return shop.units.map((u) => {
      const b = boat(u.boat_id), c = cust(b.customer_id);
      const recs = shop.records.filter((r) => r.unit_id === u.id);
      const lastService = maxOf([...recs.filter((r) => r.status === "Completed" && UNIT_RESET_TYPES.has(r.service_type)).map((r) => r.service_date), springDone[u.boat_id]]);
      const nextDue = addMonths(lastService || u.install_date || shop.today, Number(u.service_interval_months) || 12);
      const diff = daysBetween(shop.today, nextDue);
      const own = recs.filter((r) => r.status === "Scheduled").sort((a, z) => a.service_date.localeCompare(z.service_date))[0];
      const scheduled = own || springBooked[u.boat_id] || null;
      return { u, b, c, lastService, nextDue, diff, scheduled,
        label: diff < 0 ? `Tune-up overdue ${-diff}d` : diff <= 30 ? `Tune-up due in ${diff}d` : `Tune-up due ${fmtDate(nextDue)}` };
    });
  };
  // Find boats by boat name, customer name, captain, or marina text.
  const findBoats = (q: unknown) => {
    const t = norm(q); if (!t) return [];
    const words = t.split(" ").filter((w) => w.length > 1 && !["the", "and", "boat", "for", "aboard", "on"].includes(w));
    const score = (b: Row) => {
      const c = cust(b.customer_id), bn = norm(b.name), cn = norm(c.name);
      if (bn === t || cn === t) return 100;
      if (bn && (t.includes(bn) || bn.includes(t))) return 90;
      if (cn && (t.includes(cn) || cn.includes(t))) return 80;
      const hay = `${bn} ${cn} ${norm(b.captain_name)}`;
      const hits = words.filter((w) => hay.includes(w)).length;
      return hits ? 40 + hits * 10 : 0;
    };
    const scored = shop.boats.map((b) => ({ b, s: score(b) })).filter((x) => x.s > 0).sort((a, z) => z.s - a.s);
    if (!scored.length) return [];
    return scored.filter((x) => x.s === scored[0].s).map((x) => x.b);
  };
  return { cust, boat, unit, unitsOfBoat, areaOfBoat, unitName, recView, enriched, findBoats };
}

// Typical port-to-port travel (median of completed jobs) at a marina, else in the service area.
function typicalTravel(shop: Shop, marina: string | null, area: string) {
  const C = ctx(shop);
  const done = shop.records.filter((r) => r.status === "Completed" && Number(r.travel_hours) > 0);
  const atMarina = marina ? done.filter((r) => C.boat(C.unit(r.unit_id).boat_id).marina === marina).map((r) => Number(r.travel_hours)) : [];
  if (atMarina.length) return { hours: median(atMarina)!, basis: `median of ${atMarina.length} past job(s) at ${marina}`, place: marina! };
  const inArea = done.filter((r) => C.areaOfBoat(C.boat(C.unit(r.unit_id).boat_id)) === area).map((r) => Number(r.travel_hours));
  if (inArea.length) return { hours: median(inArea)!, basis: `median of ${inArea.length} past ${area}-area job(s)`, place: `${area}-area jobs` };
  return null;
}
function typicalLabor(shop: Shop, serviceType: string) {
  const xs = shop.records.filter((r) => r.status === "Completed" && r.service_type === serviceType && Number(r.labor_hours) > 0).map((r) => Number(r.labor_hours));
  const m = median(xs);
  return m == null ? null : { hours: halfUp(m), basis: `median labor of ${xs.length} past ${serviceType} job(s)` };
}
function areaFromText(shop: Shop, text: unknown): { area: string; marina: string | null } | null {
  const t = norm(text); if (!t) return null;
  if (["local", "north", "south"].includes(t)) return { area: t[0].toUpperCase() + t.slice(1), marina: null };
  const C = ctx(shop);
  const b = shop.boats.find((b) => b.marina && (norm(b.marina).includes(t) || t.includes(norm(b.marina))));
  if (b) return { area: C.areaOfBoat(b), marina: b.marina };
  for (const [area, towns] of Object.entries(AREA_TOWNS)) if (towns.some((w) => t.includes(w))) {
    const m = shop.boats.find((b) => towns.some((w) => norm(b.marina).includes(w)));
    return { area, marina: m?.marina || null };
  }
  return null;
}
const pickType = (s: unknown) => {
  const t = norm(s); if (!t) return null;
  const exact = SERVICE_TYPES.find((x) => norm(x) === t); if (exact) return exact;
  if (/tune/.test(t)) return TUNEUP;
  if (/spring|commission|de-?winter/.test(t)) return SPRING;
  if (/winteri|fall/.test(t)) return FALL;
  if (/ice/.test(t)) return "Ice Maker Repair";
  if (/leak|recharge|refrigerant/.test(t)) return "Refrigerant Recharge & Leak Detection";
  if (/fridge|refrigerat|freezer/.test(t)) return "Refrigeration Repair";
  if (/pump/.test(t)) return "Water Pump Repair";
  if (/install/.test(t)) return INSTALL;
  if (/a\/?c|air|repair/.test(t)) return "A/C Repair";
  return null;
};

// Only trust travel / labor numbers the user actually gave; the model must not fill them in itself.
const userGave = (shop: Shop, kind: "travel" | "labor") => {
  const t = shop.userText || "";
  return kind === "travel" ? /travel|drive|driving|run (up|down|over)|port[- ]to[- ]port|trip/i.test(t)
    : /labou?r|on[- ]site|\d\s*(hrs?|hours?)\b/i.test(t);
};
const hrsTxt = (h: number) => `${h} hr${h === 1 ? "" : "s"}`;
const travelNote = (h: number, place: string) => `I used ${hrsTxt(h)} travel — the usual for ${place}. Tell me if it's different.`;
const laborNote = (h: number, type: string, basis: boolean) => basis ? `I used ${hrsTxt(h)} labor — typical for ${type} jobs. Tell me if it's different.` : `I used ${hrsTxt(h)} labor (the service-call minimum). Tell me if it's different.`;

// ---------------- tools ----------------
const S = (type: string, description?: string, extra: Record<string, unknown> = {}) => ({ type, ...(description ? { description } : {}), ...extra });
const TOOL_DECLS = [
  { name: "search_data", description: "Read-only search of the shop's data. Use for any question about customers, boats, units, service history, scheduled jobs, revenue, or who is due/overdue. Tune-up and season status are computed exactly like the app's Reminders page.",
    parameters: S("OBJECT", undefined, { properties: {
      topic: S("STRING", "What to look up", { enum: ["tuneup_status", "season_status", "customers", "service_records"] }),
      text: S("STRING", "Optional filter: customer, boat, captain or marina name"),
      due_filter: S("STRING", "tuneup_status only", { enum: ["overdue", "due_30_days", "due_90_days", "all"] }),
      season: S("STRING", "season_status only", { enum: ["spring", "fall"] }),
      only_unbooked: S("BOOLEAN", "season_status only: boats with no booking for that season"),
      status: S("STRING", "service_records only", { enum: ["Scheduled", "Completed"] }),
      service_type: S("STRING", "service_records only", { enum: SERVICE_TYPES }),
      service_area: S("STRING", "Filter by service area", { enum: ["Local", "North", "South"] }),
      date_from: S("STRING", "service_records only, YYYY-MM-DD inclusive"),
      date_to: S("STRING", "service_records only, YYYY-MM-DD inclusive"),
      limit: S("INTEGER", "Max rows (default 25)"),
    }, required: ["topic"] }) },
  { name: "draft_message", description: "Draft a text or email to a customer (never sends). Returns the customer's contact info and a draft the user can copy or open in their own phone/email.",
    parameters: S("OBJECT", undefined, { properties: {
      customer_or_boat: S("STRING", "Customer or boat name"),
      channel: S("STRING", "", { enum: ["text", "email"] }),
      purpose: S("STRING", "", { enum: ["tuneup_due", "spring_commissioning", "fall_winterization", "appointment_confirmation", "custom"] }),
      body: S("STRING", "For purpose=custom: the message text you wrote, using only facts from the shop's data"),
    }, required: ["customer_or_boat", "channel", "purpose"] }) },
  { name: "estimate_job", description: "Price a job with NCC's rates. Always use this for any price; never do the math yourself. If travel hours aren't given for a North/South job, it uses the shop's typical travel for that marina/area and says so.",
    parameters: S("OBJECT", undefined, { properties: {
      service_type: S("STRING", "", { enum: SERVICE_TYPES }),
      labor_hours: S("NUMBER", "Total labor hours on site, exactly as the user said (first 0.5 hr is included in the service call). Omit if the user didn't give it."),
      parts_cost: S("NUMBER", "Parts at cost, dollars"),
      travel_hours: S("NUMBER", "Port-to-port travel hours, only if the user said them (North/South only). Omit otherwise; the tool uses the usual travel for that marina."),
      location: S("STRING", "Town, marina, or service area (Local/North/South)"),
      customer_or_boat: S("STRING", "Customer or boat name, if the job is for a known boat"),
    }, required: ["service_type"] }) },
  { name: "timesheet_summary", description: "Hours and billable $ per tech for completed jobs in a date range — the same numbers as the Schedule & Timesheet page. Hours = labor + travel. Billable = job totals before NJ sales tax.",
    parameters: S("OBJECT", undefined, { properties: {
      date_from: S("STRING", "YYYY-MM-DD inclusive"), date_to: S("STRING", "YYYY-MM-DD inclusive"), tech: S("STRING", "Optional tech name"),
    }, required: ["date_from", "date_to"] }) },
  { name: "propose_booking", description: "Prepare (never save) a scheduled job. The user must press Confirm in the app to book it. Picks the right unit and a free time slot if not given.",
    parameters: S("OBJECT", undefined, { properties: {
      customer_or_boat: S("STRING", "Customer or boat name"),
      unit: S("STRING", "Optional unit (e.g. 'salon', 'master', 'ice maker')"),
      service_type: S("STRING", "", { enum: SERVICE_TYPES }),
      date: S("STRING", "YYYY-MM-DD (resolve relative dates first)"),
      start_time: S("STRING", "Optional HH:MM, 24h"),
      duration_hours: S("NUMBER", "Optional slot length, default 4"),
      labor_hours: S("NUMBER", "Optional planned labor hours, only if the user said them"), travel_hours: S("NUMBER", "Optional travel hours, only if the user said them"), parts_cost: S("NUMBER", "Optional parts cost"),
      tech: S("STRING", `Optional, default ${DEFAULT_TECH}`), notes: S("STRING", "Optional work planned"),
    }, required: ["customer_or_boat", "service_type", "date"] }) },
  { name: "propose_service_log", description: "Prepare (never save) a completed-service record. If the unit has a matching scheduled job it proposes completing that job. The user must press Confirm in the app.",
    parameters: S("OBJECT", undefined, { properties: {
      customer_or_boat: S("STRING", "Customer or boat name"), unit: S("STRING", "Optional unit"),
      service_type: S("STRING", "", { enum: SERVICE_TYPES }), date: S("STRING", "YYYY-MM-DD, default today"),
      work_done: S("STRING", "What was done"), labor_hours: S("NUMBER", "Labor hours on site"), travel_hours: S("NUMBER", "Travel hours"),
      parts_cost: S("NUMBER", "Parts at cost"), parts: S("STRING", "Parts description"), tech: S("STRING", `Optional, default ${DEFAULT_TECH}`),
    }, required: ["customer_or_boat", "service_type", "work_done", "labor_hours"] }) },
];

type ToolOut = { result: unknown; action?: Row };

function resolveBoat(shop: Shop, q: unknown): { boat?: Row; error?: string; options?: string[] } {
  const C = ctx(shop);
  const boats = C.findBoats(q);
  if (!boats.length) return { error: `No customer or boat matching "${q}" in the shop's data.` };
  if (boats.length > 1) return { error: `"${q}" matches more than one boat — ask which one.`, options: boats.map((b) => `${b.name} (${C.cust(b.customer_id).name})`) };
  return { boat: boats[0] };
}
function pickUnit(shop: Shop, boat: Row, unitText: unknown, serviceType: string) {
  const C = ctx(shop);
  const us = C.unitsOfBoat(boat.id);
  if (!us.length) return { error: `${boat.name} has no units on file.` };
  const t = norm(unitText);
  if (t) {
    const hit = us.filter((u) => norm(`${u.location} ${u.unit_type} ${u.system_type} ${u.brand} ${u.model}`).includes(t) || t.includes(norm(u.location)));
    if (hit.length === 1) return { unit: hit[0] };
    if (!hit.length) return { error: `No unit matching "${unitText}" on ${boat.name}.`, options: us.map(C.unitName) };
  }
  const ac = us.filter((u) => u.unit_type === "AC");
  if (serviceType === "Ice Maker Repair") { const x = us.find((u) => u.unit_type === "Ice maker"); if (x) return { unit: x }; }
  if (serviceType === "Refrigeration Repair") { const x = us.find((u) => u.unit_type === "Refrigeration"); if (x) return { unit: x }; }
  if (serviceType === TUNEUP && ac.length) {
    // Prefer an A/C unit that isn't already booked for a tune-up, most overdue first.
    const en = C.enriched().filter((e) => e.u.boat_id === boat.id && e.u.unit_type === "AC");
    const free = en.filter((e) => !shop.records.some((r) => r.unit_id === e.u.id && r.status === "Scheduled" && r.service_type === TUNEUP));
    const pick = (free.length ? free : en).sort((a, z) => a.diff - z.diff)[0];
    return { unit: pick.u, note: ac.length > 1 ? `${boat.name} has ${ac.length} A/C units; picked the ${pick.u.location} unit (${pick.label}${free.length < en.length ? "; the other is already booked" : ""}).` : undefined };
  }
  return { unit: ac[0] || us[0] };
}

function runTool(name: string, args: Row, shop: Shop): ToolOut {
  const C = ctx(shop);
  const today = shop.today;
  switch (name) {
    case "search_data": {
      const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 60);
      const t = norm(args.text);
      const matchText = (b: Row, c: Row) => !t || [b.name, c.name, b.marina, b.captain_name].some((x) => norm(x).includes(t));
      const areaOk = (c: Row) => !args.service_area || (c.service_area || "Local") === args.service_area;
      if (args.topic === "tuneup_status") {
        const f = args.due_filter || "all";
        const rows = C.enriched().filter((e) => matchText(e.b, e.c) && areaOk(e.c))
          .filter((e) => f === "overdue" ? e.diff < 0 : f === "due_30_days" ? e.diff >= 0 && e.diff <= 30 : f === "due_90_days" ? e.diff >= 0 && e.diff <= 90 : true)
          .sort((a, z) => a.diff - z.diff);
        return { result: { today, count: rows.length, rows: rows.slice(0, limit).map((e) => ({
          customer: e.c.name, phone: e.c.phone, boat: e.b.name, marina: e.b.marina, unit: C.unitName(e.u), status: e.label,
          last_tuneup_or_commissioning: e.lastService || "none on record", next_due: e.nextDue,
          booked: e.scheduled ? `${e.scheduled.service_type} on ${e.scheduled.service_date}` : "not booked" })) } };
      }
      if (args.topic === "season_status") {
        const { spring, fall } = seasonYears(today);
        const season = args.season === "fall" ? "fall" : "spring";
        const type = season === "spring" ? SPRING : FALL, yr = season === "spring" ? spring : fall;
        const rows = shop.boats.map((b) => {
          const ids = new Set(C.unitsOfBoat(b.id).map((u) => u.id));
          const recs = shop.records.filter((r) => ids.has(r.unit_id) && r.service_type === type);
          const booked = recs.filter((r) => r.service_date.startsWith(String(yr))).sort((a, z) => a.service_date.localeCompare(z.service_date))[0];
          const last = maxOf(recs.filter((r) => r.status === "Completed").map((r) => r.service_date));
          const c = C.cust(b.customer_id);
          return { b, c, hasUnits: ids.size > 0, row: { customer: c.name, phone: c.phone, boat: b.name, marina: b.marina, service_area: c.service_area || "Local",
            [`${season}_${yr}`]: booked ? `${booked.status} ${booked.service_date}` : "not booked", last_done: last || "never with us" }, booked };
        }).filter((x) => matchText(x.b, x.c) && areaOk(x.c) && (!args.only_unbooked || !x.booked));
        return { result: { season: `${season} ${yr}`, count: rows.length, rows: rows.slice(0, limit).map((x) => x.row) } };
      }
      if (args.topic === "customers") {
        const rows = shop.customers.map((c) => ({ c, boats: shop.boats.filter((b) => b.customer_id === c.id) }))
          .filter((x) => areaOk(x.c) && (!t || norm(x.c.name).includes(t) || x.boats.some((b) => matchText(b, x.c))));
        return { result: { count: rows.length, rows: rows.slice(0, limit).map(({ c, boats }) => ({
          customer: c.name, phone: c.phone, email: c.email, service_area: c.service_area || "Local", notes: c.notes || undefined,
          boats: boats.map((b) => ({ boat: b.name, make_model: b.make_model, length_ft: b.length_ft, marina: b.marina, slip: b.slip,
            captain: b.captain_name, captain_phone: b.captain_phone, key_location: b.key_location,
            units: C.unitsOfBoat(b.id).map((u) => ({ unit: C.unitName(u), system_type: u.system_type, btu: u.btu, refrigerant: u.refrigerant, installed: u.install_date })) })) })) } };
      }
      if (args.topic === "service_records") {
        const rows = shop.records.map(C.recView).filter((v) => {
          const b = shop.boats.find((x) => x.name === v.boat) || {};
          return (!t || [v.customer, v.boat, v.marina].some((x) => norm(x).includes(t)) || norm(b.captain_name).includes(t))
            && (!args.status || v.status === args.status) && (!args.service_type || v.service_type === args.service_type)
            && (!args.service_area || v.service_area === args.service_area)
            && (!isISO(args.date_from) || v.date >= args.date_from) && (!isISO(args.date_to) || v.date <= args.date_to);
        }).sort((a, z) => args.status === "Scheduled" ? a.date.localeCompare(z.date) : z.date.localeCompare(a.date));
        const done = rows.filter((r) => r.status === "Completed");
        return { result: { count: rows.length, completed_totals: { jobs: done.length, subtotal_before_tax: r2(done.reduce((s, r) => s + r.subtotal_before_tax, 0)),
          tax: r2(done.reduce((s, r) => s + r.tax, 0)), total: r2(done.reduce((s, r) => s + r.total, 0)) }, rows: rows.slice(0, limit) } };
      }
      return { result: { error: "Unknown topic" } };
    }

    case "draft_message": {
      const rb = resolveBoat(shop, args.customer_or_boat);
      if (!rb.boat) return { result: rb };
      const b = rb.boat, c = C.cust(b.customer_id);
      const first = (String(c.name || "").split(/\s|&/)[0]) || "there";
      const { spring, fall } = seasonYears(today);
      let body = "", subject = "";
      if (args.purpose === "tuneup_due") {
        // Most overdue unit on the boat that isn't already booked (else the most overdue unit).
        const ens = C.enriched().filter((e) => e.u.boat_id === b.id);
        const open = ens.filter((e) => !e.scheduled);
        const due = (open.length ? open : ens).sort((a, z) => a.diff - z.diff)[0];
        if (!due) return { result: { error: `${b.name} has no units on file.` } };
        const what = due.u.unit_type === "AC" ? "annual A/C tune-up" : "annual service";
        const when = due.diff < 0 ? `is overdue for its ${what}` : `is due for its ${what} on ${fmtDate(due.nextDue)}`;
        body = `Hi ${first}, it's ${BIZ}. The ${due.u.location ? due.u.location + " " : ""}${due.u.unit_type === "AC" ? "A/C" : String(due.u.unit_type).toLowerCase()} aboard ${b.name} ${when}. Want us to get you on the schedule?`;
        subject = `${b.name}: ${what} ${due.diff < 0 ? "overdue" : "coming due"}`;
      } else if (args.purpose === "spring_commissioning") {
        body = `Hi ${first}, it's ${BIZ}. We're filling the ${spring} spring commissioning schedule. Want us to lock in a date for ${b.name}${b.marina ? " at " + b.marina : ""} before the season rush?`;
        subject = `${spring} spring commissioning for ${b.name}`;
      } else if (args.purpose === "fall_winterization") {
        body = `Hi ${first}, it's ${BIZ}. ${b.name} isn't on our ${fall} fall winterization list yet. Want us to winterize the A/C and water systems before the freeze?`;
        subject = `Fall winterization for ${b.name}`;
      } else if (args.purpose === "appointment_confirmation") {
        const ids = new Set(C.unitsOfBoat(b.id).map((u) => u.id));
        const next = shop.records.filter((r) => ids.has(r.unit_id) && r.status === "Scheduled" && r.service_date >= today).sort((a, z) => a.service_date.localeCompare(z.service_date))[0];
        if (!next) return { result: { error: `${b.name} has no upcoming scheduled job to confirm.` } };
        const v = C.recView(next);
        body = `Hi ${first}, it's ${BIZ} confirming your ${v.service_type.toLowerCase()} for ${b.name} at ${b.marina} on ${fmtDate(v.date)}${v.time ? `, ${v.time}` : ""}. Estimate ${"$" + v.total.toFixed(2)} incl. NJ tax. Reply here if you need to change it.`;
        subject = `Confirmed: ${v.service_type} on ${fmtDate(v.date)}`;
      } else {
        body = String(args.body || "").trim();
        if (!body) return { result: { error: "For a custom message, write the body yourself and pass it as 'body'." } };
        subject = `${BIZ} — ${b.name}`;
      }
      if (args.channel === "email") body = `${body.replace(new RegExp(`^Hi ([^,]+), it's ${BIZ}\\. `), "Hi $1,\n\n")}\n\nThanks,\n${BIZ}`;
      const draft = { customer: c.name, boat: b.name, channel: args.channel === "email" ? "email" : "text", to: args.channel === "email" ? c.email : c.phone,
        subject: args.channel === "email" ? subject : undefined, body };
      if (!draft.to) return { result: { error: `${c.name} has no ${args.channel === "email" ? "email" : "phone"} on file.`, draft } };
      return { result: { draft, note: "Shown to the user as a draft card with Copy / Open buttons. Not sent." }, action: { type: "draft", ...draft } };
    }

    case "estimate_job": {
      const type = pickType(args.service_type) || TUNEUP;
      let area: string | null = null, marina: string | null = null, boatName: string | undefined, customer: string | undefined;
      if (args.customer_or_boat) {
        const rb = resolveBoat(shop, args.customer_or_boat);
        if (!rb.boat) return { result: rb };
        area = C.areaOfBoat(rb.boat); marina = rb.boat.marina; boatName = rb.boat.name; customer = C.cust(rb.boat.customer_id).name;
      } else if (args.location) {
        const a = areaFromText(shop, args.location);
        if (!a) return { result: { error: `Don't know which service area "${args.location}" is in. NCC areas: Local (Belmar, Manasquan, Brielle, Point Pleasant, Forked River), North (Atlantic Highlands, Keyport), South (Barnegat, Cape May). Ask the user.` } };
        area = a.area; marina = a.marina;
      }
      if (!area) return { result: { error: "Need a location, service area, or boat to know whether travel applies. Ask the user." } };
      const assumptions: string[] = [];
      const say: string[] = [];
      let labor = args.labor_hours != null && userGave(shop, "labor") ? Number(args.labor_hours) : null;
      if (labor == null) { const tl = typicalLabor(shop, type); labor = tl?.hours ?? RATES.includedHours; const n = laborNote(labor, type, !!tl); say.push(n); assumptions.push(n + (tl ? ` (${tl.basis})` : "")); }
      let travel = area === "Local" ? 0 : (args.travel_hours != null && userGave(shop, "travel") ? Number(args.travel_hours) : null);
      if (area !== "Local" && travel == null) {
        const tt = typicalTravel(shop, marina, area);
        if (!tt) return { result: { error: `No travel history for ${marina || area}. Ask the user how many port-to-port travel hours.` } };
        travel = tt.hours; const n = travelNote(travel, tt.place); say.push(n); assumptions.push(`${n} (${tt.basis})`);
      }
      if (area === "Local") assumptions.push("Local area: no travel charge.");
      const p = priceJob({ labor_hours: labor, travel_hours: travel, parts_cost: args.parts_cost }, area);
      const est = { service_type: type, customer, boat: boatName, marina: marina || undefined, service_area: area,
        labor_hours: Number(labor), travel_hours: area === "Local" ? 0 : Number(travel), parts_cost: p.parts, ...p, assumptions };
      return { result: { ...est, say_to_user: say }, action: { type: "estimate", ...est } };
    }

    case "timesheet_summary": {
      if (!isISO(args.date_from) || !isISO(args.date_to)) return { result: { error: "date_from and date_to must be YYYY-MM-DD" } };
      const jobs = shop.records.filter((r) => r.status === "Completed" && r.service_date >= args.date_from && r.service_date <= args.date_to
        && (!args.tech || norm(r.tech || "Unassigned") === norm(args.tech) || norm(r.tech).split(" ")[0] === norm(args.tech) || norm(r.tech).includes(norm(args.tech)))).sort((a, z) => a.service_date.localeCompare(z.service_date));
      const sum = (l: Row[]) => {
        const labor = l.reduce((s, r) => s + (Number(r.labor_hours) || 0), 0), travel = l.reduce((s, r) => s + (Number(r.travel_hours) || 0), 0);
        return { labor_hours: labor, travel_hours: travel, total_hours: labor + travel, jobs_completed: l.length,
          billable_before_tax: r2(l.reduce((s, r) => s + recSubtotal(r), 0)), tax: r2(l.reduce((s, r) => s + Number(r.tax || 0), 0)), total: r2(l.reduce((s, r) => s + recTotal(r), 0)) };
      };
      const by: Record<string, Row[]> = {};
      for (const r of jobs) (by[(r.tech || "").trim() || "Unassigned"] ||= []).push(r);
      const scheduledInRange = shop.records.filter((r) => r.status === "Scheduled" && r.service_date >= args.date_from && r.service_date <= args.date_to).length;
      return { result: { date_from: args.date_from, date_to: args.date_to, techs: Object.keys(by).sort().map((t) => ({ tech: t, ...sum(by[t]),
        jobs: by[t].map((r) => { const v = C.recView(r); return { date: v.date, customer: v.customer, boat: v.boat, service_type: v.service_type, labor_hours: v.labor_hours, travel_hours: v.travel_hours, billable: v.subtotal_before_tax }; }) })),
        totals: sum(jobs), scheduled_not_yet_completed_in_range: scheduledInRange,
        note: "Only completed jobs count. Hours = labor + travel. Billable = before NJ sales tax." } };
    }

    case "propose_booking":
    case "propose_service_log": {
      const isLog = name === "propose_service_log";
      const type = pickType(args.service_type);
      if (!type) return { result: { error: `Unknown service type "${args.service_type}". Valid: ${SERVICE_TYPES.join(", ")}` } };
      const rb = resolveBoat(shop, args.customer_or_boat);
      if (!rb.boat) return { result: rb };
      const b = rb.boat, c = C.cust(b.customer_id), area = c.service_area || "Local";
      const pu = pickUnit(shop, b, args.unit, type);
      if (!pu.unit) return { result: pu };
      const u = pu.unit;
      const date = isISO(args.date) ? args.date : isLog ? today : null;
      if (!date) return { result: { error: "Need a date as YYYY-MM-DD. Resolve relative dates against today first." } };
      const warnings: string[] = [], assumptions: string[] = [];
      if (pu.note) assumptions.push(pu.note);
      if (!isLog && date < today) return { result: { error: `${date} is in the past; bookings must be today or later.` } };
      if (isLog && date > today) return { result: { error: `${date} is in the future; a service log is for work already done. Use propose_booking instead.` } };
      if (isWeekend(date)) warnings.push(`${fmtDate(date)} is a ${["Sunday", "", "", "", "", "", "Saturday"][dow(date)]} — outside NCC service hours (Mon–Fri, 8am–5pm).`);

      const say: string[] = [];
      let labor = args.labor_hours != null && userGave(shop, "labor") ? Number(args.labor_hours) : null;
      let travel = args.travel_hours != null && userGave(shop, "travel") ? Number(args.travel_hours) : null;
      if (labor == null) { const tl = typicalLabor(shop, type); labor = tl?.hours ?? RATES.includedHours; const n = laborNote(labor, type, !!tl); say.push(n); assumptions.push(n + (tl ? ` (${tl.basis})` : "")); }
      if (area === "Local") travel = 0;
      else if (travel == null) {
        const tt = typicalTravel(shop, b.marina, area); travel = tt?.hours ?? 0;
        const n = tt ? travelNote(travel, tt.place) : `No travel history for ${b.marina}, so travel is 0 for now. Tell me the port-to-port hours.`;
        say.push(n); assumptions.push(tt ? `${n} (${tt.basis})` : n);
      }
      const price = priceJob({ labor_hours: labor, travel_hours: travel, parts_cost: args.parts_cost }, area);

      const record: Row = { unit_id: u.id, service_type: type, service_date: date, tech: String(args.tech || DEFAULT_TECH),
        work_done: String(args.notes || args.work_done || type), labor_hours: Number(labor) || 0, travel_hours: area === "Local" ? 0 : Number(travel) || 0,
        parts_cost: price.parts, subtotal: price.subtotal, tax: price.tax, total: price.total, cost: price.total,
        status: isLog ? "Completed" : "Scheduled" };
      if (isLog && args.parts) record.parts = String(args.parts);
      let completes: Row | null = null;

      if (!isLog) {
        const dur = Math.min(Math.max(Number(args.duration_hours) || 4, 1), 9);
        const sameDay = shop.records.filter((r) => r.service_date === date && r.status === "Scheduled");
        const overlaps = (s: number) => sameDay.filter((r) => { const rs = timeToHours(r.start_time) ?? DAY_START; const re = rs + (Number(r.duration_hours) || 4); return rs < s + dur && s < re; });
        let start = timeToHours(args.start_time);
        if (start == null) {
          const slots = [DAY_START, DAY_START + 1, 12, 13].filter((s) => s + dur <= DAY_END);
          start = slots.find((s) => !overlaps(s).length) ?? DAY_START;
          if (sameDay.length) assumptions.push(`Picked ${fmtHour(start)} — ${sameDay.length} other job(s) already that day.`);
        }
        if (start < DAY_START) warnings.push(`Starts at ${fmtHour(start)}, before the 8:00 AM start of service hours.`);
        if (start + dur > DAY_END) warnings.push(`Ends at ${fmtHour(start + dur)}, after service hours end at 5:00 PM.`);
        const clash = overlaps(start);
        if (clash.length) warnings.push(`Overlaps ${clash.map((r) => { const v = C.recView(r); return `${v.customer} (${v.time})`; }).join(", ")}.`);
        const dupe = shop.records.find((r) => r.unit_id === u.id && r.status === "Scheduled" && r.service_type === type);
        if (dupe) warnings.unshift(`This unit already has a scheduled ${type} on ${fmtDate(dupe.service_date)}.`);
        record.start_time = `${pad(Math.floor(start))}:${pad(Math.round((start % 1) * 60))}`;
        record.duration_hours = dur;
      } else {
        completes = shop.records.filter((r) => r.unit_id === u.id && r.status === "Scheduled" && r.service_type === type)
          .sort((a, z) => Math.abs(daysBetween(date, a.service_date)) - Math.abs(daysBetween(date, z.service_date)))[0] || null;
        if (completes) assumptions.push(`Completes the ${type} that was scheduled for ${fmtDate(completes.service_date)} instead of adding a new record.`);
      }

      const s = timeToHours(record.start_time);
      const display = { customer: c.name, phone: c.phone, boat: b.name, marina: b.marina, slip: b.slip, service_area: area, unit: C.unitName(u),
        date, date_label: fmtDate(date), time: !isLog && s != null ? `${fmtHour(s)}–${fmtHour(s + record.duration_hours)}` : undefined,
        service_type: type, tech: record.tech, work: record.work_done, estimate: price };
      const action = { type: isLog ? "service_log" : "booking", record, completes_record_id: completes?.id || null, display, warnings, assumptions };
      return { result: { proposal: { ...display, warnings, assumptions }, warnings_to_mention_first: warnings, say_to_user: say,
        note: "Shown to the user as a confirmation card. NOT saved until they press Confirm." }, action };
    }
  }
  return { result: { error: `Unknown tool ${name}` } };
}

// ---------------- Gemini ----------------
let liveModel: string | null = null; // remembered per warm instance after the first successful call

class GeminiError extends Error { constructor(public status: number, public body: string) { super(`Gemini ${status}: ${body.slice(0, 300)}`); } }
// Low thinking keeps answers fast (Gemini 3 thinks at "high" by default). If a model rejects the setting, retry without it.
let thinkingOk = true;
async function callGemini(model: string, key: string, payload: Row) {
  const send = async (body: Row) => {
    const t0 = Date.now();
    const res = await fetch(`${GEMINI_BASE}/v1beta/models/${model}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(model === PRIMARY_MODEL ? 30_000 : 45_000),
    }).catch((e) => { console.warn(`gemini ${model} failed after ${Date.now() - t0}ms: ${e.name}`); throw e; });
    const text = await res.text();
    let meta = "";
    try { const d = JSON.parse(text); const u = d.usageMetadata || {}; meta = ` in=${u.promptTokenCount} think=${u.thoughtsTokenCount ?? 0} out=${u.candidatesTokenCount} finish=${d.candidates?.[0]?.finishReason}`; } catch { /* error body */ }
    console.log(`gemini ${model} ${res.status} ${Date.now() - t0}ms${meta}`);
    return { res, text };
  };
  const gen = { maxOutputTokens: 2048, ...(thinkingOk ? { thinkingConfig: { thinkingLevel: "low" } } : {}) };
  let r = await send({ ...payload, generationConfig: gen });
  if (thinkingOk && r.res.status === 400 && /thinking/i.test(r.text)) { thinkingOk = false; r = await send({ ...payload, generationConfig: { maxOutputTokens: 2048 } }); }
  if (!r.res.ok) throw new GeminiError(r.res.status, r.text);
  return JSON.parse(r.text);
}
// Billing / permission / model-not-available errors → try the fallback model. A 429 that says the free-tier
// limit is 0 means the model isn't on the free tier at all, so that falls back too.
const shouldFallback = (e: GeminiError) =>
  e.status === 403 || e.status === 404 || e.status === 402 ||
  (e.status === 400 && /billing|permission|not found|not supported|unsupported|FAILED_PRECONDITION|free tier/i.test(e.body)) ||
  (e.status === 429 && /limit:\s*0\b|billing|free tier.*not/i.test(e.body));

// Overloaded (503/500) or too slow: retry this one request on the fallback model, without switching the default.
const isOverload = (e: unknown) => (e instanceof GeminiError && (e.status === 503 || e.status === 500)) || (e as Error)?.name === "TimeoutError";

async function generate(key: string, payload: Row, force?: string): Promise<{ data: any; model: string }> {
  if (force) return { data: await callGemini(force, key, payload), model: force };
  const order = liveModel ? [liveModel, ...(liveModel === PRIMARY_MODEL ? [FALLBACK_MODEL] : [])] : [PRIMARY_MODEL, FALLBACK_MODEL];
  let last: unknown;
  for (const m of order) {
    try { const data = await callGemini(m, key, payload); liveModel = m; return { data, model: m }; }
    catch (e) {
      last = e;
      if (e instanceof GeminiError && m === PRIMARY_MODEL && shouldFallback(e)) { console.warn(`model ${m} unavailable (${e.status}); falling back`); continue; }
      throw e;
    }
  }
  throw last;
}

function systemPrompt(today: string) {
  const ws = mondayOf(today);
  const { spring, fall } = seasonYears(today);
  return `You are Helmsman AI, the in-app assistant for ${BIZ}, a Jersey Shore (NJ) marine A/C & refrigeration service shop. You help the owner/tech run the shop from inside the Helmsman app.

Today is ${fmtDate(today)} (${today}) in America/New_York. This week runs Mon ${ws} to Sun ${addDays(ws, 6)}; last week ${addDays(ws, -7)} to ${addDays(ws, -1)}; this month ${today.slice(0, 7)}. Resolve relative dates ("next Tuesday", "tomorrow", "this week") against today before calling tools; "next <weekday>" means the first such weekday after today. Upcoming spring commissioning season = ${spring}; current fall winterization season = ${fall}.

Rates (the estimate tools apply these in code — never do price math yourself, always call estimate_job or a propose_ tool):
- $250 service call, includes the first 0.5 hr of labor
- $95 per additional half hour of labor
- $95 per half hour of port-to-port travel, North and South areas only (Local = no travel)
- Parts at cost; 6.625% NJ sales tax on the whole job
- Service hours Mon–Fri 8am–5pm
Service areas: Local (Belmar, Manasquan, Brielle, Point Pleasant, Forked River), North (Atlantic Highlands, Keyport), South (Barnegat, Cape May).
Service types: ${SERVICE_TYPES.join("; ")}.

Rules:
- Answer only from the shop's data (via tools) and these rates. If data is missing, say so. Never invent customers, boats, numbers, phone numbers, or dates.
- Use search_data for questions about customers, due dates, history or schedule; timesheet_summary for hours/billable; estimate_job for prices; draft_message for texts/emails.
- To book or log work, call propose_booking / propose_service_log. They do NOT save: the user confirms on a card. Say "Confirm below to book it" — never claim it's booked or saved.
- You cannot send messages; draft_message makes a draft the user sends themselves.
- If a name matches several boats or nothing, ask a short follow-up question.
- Keep answers short: a sentence or two, or a compact bulleted list (max ~8 items, then say how many more). Use $ with cents for money. No tables. Mention assumptions the tools report (e.g. typical travel).
- When a tool result has say_to_user lines, include each one in your reply word for word. Never change labor, travel or parts numbers the user gave, and never make up ones they didn't give — leave them out of the tool call and the tool fills in the shop's usual numbers.
- When a proposal has warnings_to_mention_first (for example "This unit already has a scheduled ... on ..."), state them at the start of your reply, before asking the user to confirm.
- Labor the user gives is total time on site; say it back as given (e.g. "2 hrs labor"), not as the billed extra half hours.`;
}

// ---------------- handler ----------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  // 1) Require a real signed-in user (the anon/publishable key alone is rejected).
  const auth = req.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  if (!token) return json({ error: "Please sign in to use the assistant." }, 401);
  const url = Deno.env.get("SUPABASE_URL")!, anon = Deno.env.get("SUPABASE_ANON_KEY")!;
  const sb = createClient(url, anon, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false, autoRefreshToken: false } });
  const { data: userData, error: userErr } = await sb.auth.getUser(token);
  const user = userData?.user;
  if (userErr || !user || (user as Row).is_anonymous) return json({ error: "Please sign in to use the assistant." }, 401);

  const key = Deno.env.get("Gemini_API_KEY") ?? Deno.env.get("GEMINI_API_KEY");
  if (!key) return json({ error: "The assistant isn't configured yet (missing Gemini key)." }, 500);

  let body: Row;
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const msgs = Array.isArray(body.messages) ? body.messages.slice(-16) : [];
  const contents = msgs.filter((m: Row) => m && typeof m.text === "string" && m.text.trim())
    .map((m: Row) => ({ role: m.role === "model" ? "model" : "user", parts: [{ text: String(m.text).slice(0, 2000) }] }));
  if (!contents.length || contents[contents.length - 1].role !== "user") return json({ error: "Ask me something first." }, 400);

  // 2) 20 requests per hour per user.
  const since = new Date(Date.now() - 3600_000).toISOString();
  const { count, error: cntErr } = await sb.from("assistant_usage").select("id", { count: "exact", head: true }).eq("user_id", user.id).gte("created_at", since);
  if (cntErr) return json({ error: "Assistant unavailable right now." }, 500);
  if ((count ?? 0) >= HOURLY_LIMIT) {
    const { data: oldest } = await sb.from("assistant_usage").select("created_at").eq("user_id", user.id).gte("created_at", since).order("created_at").limit(1);
    const mins = oldest?.[0] ? Math.max(1, Math.ceil((new Date(oldest[0].created_at).getTime() + 3600_000 - Date.now()) / 60000)) : 60;
    return json({ error: `You've hit the limit of ${HOURLY_LIMIT} assistant requests per hour. Try again in about ${mins} min.` }, 429);
  }
  await sb.from("assistant_usage").insert({ user_id: user.id, model: liveModel || PRIMARY_MODEL });

  try {
    const today = todayNY();
    const shop = await loadShop(sb, today);
    shop.userText = contents.filter((c: Row) => c.role === "user").map((c: Row) => c.parts[0].text).join("\n");
    const actions: Row[] = [];
    const payload: Row = {
      systemInstruction: { parts: [{ text: systemPrompt(today) }] },
      contents: [...contents],
      tools: [{ functionDeclarations: TOOL_DECLS }],
    };
    let model = "", force: string | undefined;
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      let gen;
      try { gen = await generate(key, payload, force); }
      catch (e) {
        if (force || !isOverload(e)) throw e;
        // Start this question over on the fallback model (thought signatures don't carry across models).
        console.warn(`primary overloaded (${(e as Error).name === "TimeoutError" ? "timeout" : (e as GeminiError).status}); answering with ${FALLBACK_MODEL}`);
        force = FALLBACK_MODEL; payload.contents = [...contents]; actions.length = 0; round = -1; continue;
      }
      const { data, model: m } = gen;
      model = m;
      const cand = data.candidates?.[0];
      const parts: Row[] = cand?.content?.parts || [];
      const calls = parts.filter((p) => p.functionCall);
      if (!calls.length || round === MAX_TOOL_ROUNDS) {
        const reply = parts.filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text).join("").trim();
        return json({ reply: reply || (cand?.finishReason === "SAFETY" ? "I can't help with that one." : "Sorry — I couldn't come up with an answer. Try rephrasing."), actions, model });
      }
      // Echo the model's turn back verbatim (keeps Gemini thought signatures), then answer each call.
      payload.contents.push(cand.content);
      const responses = calls.map((p) => {
        const { name, args = {}, id } = p.functionCall;
        let out: ToolOut;
        try { out = runTool(name, args, shop); } catch (e) { out = { result: { error: `Tool failed: ${(e as Error).message}` } }; }
        if (out.action) actions.push(out.action);
        return { functionResponse: { name, ...(id ? { id } : {}), response: { result: out.result } } };
      });
      payload.contents.push({ role: "user", parts: responses });
    }
    return json({ reply: "Sorry — that took too many steps. Try a simpler question.", actions, model });
  } catch (e) {
    if (e instanceof GeminiError) {
      console.error("gemini error", e.status, e.body.slice(0, 500));
      if (e.status === 429 || e.status === 503) return json({ error: BUSY }, 429);
      return json({ error: "The assistant couldn't reach Google Gemini right now. Try again shortly." }, 502);
    }
    if ((e as Error).name === "TimeoutError") return json({ error: BUSY }, 504);
    console.error("assistant error", (e as Error).message);
    return json({ error: "Something went wrong in the assistant. The rest of Helmsman still works." }, 500);
  }
});
