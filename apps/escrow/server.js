/**
 * Escrow / Hold-and-release — backend.
 *
 * Self-contained: reads the merchant's paid Inkress orders (orders:read) and
 * maintains its OWN escrow ledger — each paid order can be placed on hold and
 * then released, refunded, or disputed, with a full audit trail. No core
 * payment changes: this is a workflow/ledger layer the merchant's team acts on
 * (per romario: hold-and-release is the app's responsibility, not core's). The
 * Inkress access token never leaves this server.
 *
 *   GET  /api/overview              KPIs (held/released/refunded $ + counts) + recent events
 *   GET/POST /api/config            auto-hold toggle + default hold window (days)
 *   POST /api/sync                  paid orders → new holds (idempotent per order)
 *   GET  /api/holds?state=          ledger, filterable by state
 *   GET  /api/holds/:id             one hold + its event history
 *   POST /api/holds/:id/release     release funds (held|disputed → released)
 *   POST /api/holds/:id/refund      refund (held|disputed → refunded)
 *   POST /api/holds/:id/dispute     flag a dispute (held → disputed)
 *   POST /api/holds/release-due     bulk-release every hold past its window
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { mountAppCore } from "@inkress/apps-core";
import { openPg } from "@inkress/apps-core/pgdb";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";

for (const k of ["OAUTH_CLIENT_ID", "OAUTH_CLIENT_SECRET", "INKRESS_API_BASE"]) {
  if (!process.env[k]) {
    console.error(`[escrow] Missing env: ${k}`);
    process.exit(1);
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS config (
  merchant_id bigint PRIMARY KEY,
  enabled     boolean NOT NULL DEFAULT true,
  auto_hold   boolean NOT NULL DEFAULT true,
  hold_days   integer NOT NULL DEFAULT 7,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS holds (
  id            bigserial PRIMARY KEY,
  merchant_id   bigint NOT NULL,
  order_ref     text NOT NULL,
  customer_ref  text,
  customer_name text,
  contact       text,
  amount        numeric NOT NULL DEFAULT 0,
  currency      text NOT NULL DEFAULT 'JMD',
  state         text NOT NULL DEFAULT 'held',
  hold_until    date,
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz
);
CREATE TABLE IF NOT EXISTS events (
  id          bigserial PRIMARY KEY,
  merchant_id bigint NOT NULL,
  hold_id     bigint NOT NULL,
  kind        text NOT NULL,
  note        text,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS holds_order_uidx ON holds (merchant_id, order_ref);
CREATE INDEX IF NOT EXISTS holds_state_idx ON holds (merchant_id, state);
CREATE INDEX IF NOT EXISTS events_hold_idx ON events (hold_id, at DESC);
`;

const app = express();
const core = mountAppCore(app, {
  clientId: process.env.OAUTH_CLIENT_ID,
  clientSecret: process.env.OAUTH_CLIENT_SECRET,
  apiBaseUrl: process.env.INKRESS_API_BASE,
  frameAncestors: process.env.FRAME_ANCESTORS,
  staticDir: path.join(__dirname, "dist"),
});
app.use(express.json());
const db = await openPg("escrow", SCHEMA);

const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : d;
};
const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : d;
};
// Inkress order status codes: 3=paid, 4=confirmed, 9=completed.
const PAID = new Set([3, 4, 9]);
const isPaid = (o) => PAID.has(Number(o.status));
const custName = (c) =>
  [c?.first_name, c?.last_name].filter(Boolean).join(" ") || c?.username || c?.email || "Customer";

async function getConfig(mid) {
  let c = await db.one("SELECT * FROM config WHERE merchant_id=$1", [mid]);
  if (!c) {
    await db.run("INSERT INTO config (merchant_id) VALUES ($1) ON CONFLICT DO NOTHING", [mid]);
    c = await db.one("SELECT * FROM config WHERE merchant_id=$1", [mid]);
  }
  return c;
}

async function logEvent(cx, mid, holdId, kind, note) {
  await cx.query("INSERT INTO events (merchant_id, hold_id, kind, note) VALUES ($1,$2,$3,$4)", [mid, holdId, kind, note || null]);
}

app.get("/api/overview", core.requireSession, async (req, res) => {
  try {
    const mid = req.session.merchantId;
    const config = await getConfig(mid);
    const stats = await db.one(
      `SELECT
         (SELECT count(*) FROM holds WHERE merchant_id=$1 AND state='held') AS held,
         (SELECT coalesce(sum(amount),0) FROM holds WHERE merchant_id=$1 AND state='held') AS held_amount,
         (SELECT count(*) FROM holds WHERE merchant_id=$1 AND state='held' AND hold_until <= current_date) AS due,
         (SELECT count(*) FROM holds WHERE merchant_id=$1 AND state='released') AS released,
         (SELECT coalesce(sum(amount),0) FROM holds WHERE merchant_id=$1 AND state='released' AND resolved_at > now() - interval '30 days') AS released_30d,
         (SELECT count(*) FROM holds WHERE merchant_id=$1 AND state='refunded') AS refunded,
         (SELECT count(*) FROM holds WHERE merchant_id=$1 AND state='disputed') AS disputed`,
      [mid],
    );
    const recent = await db.q(
      `SELECT e.kind, e.note, e.at, h.order_ref, h.customer_name, h.amount, h.currency
         FROM events e JOIN holds h ON h.id=e.hold_id
        WHERE e.merchant_id=$1 ORDER BY e.at DESC LIMIT 12`,
      [mid],
    );
    res.json({ config, stats, recent });
  } catch (err) {
    res.status(500).json({ error: "overview_failed", message: err?.message });
  }
});

app.get("/api/config", core.requireSession, async (req, res) => {
  res.json({ config: await getConfig(req.session.merchantId) });
});
app.post("/api/config", core.requireSession, async (req, res) => {
  const mid = req.session.merchantId;
  await getConfig(mid);
  const b = req.body || {};
  await db.run(
    "UPDATE config SET enabled=$2, auto_hold=$3, hold_days=$4, updated_at=now() WHERE merchant_id=$1",
    [mid, b.enabled !== false, b.auto_hold !== false, Math.min(180, Math.max(0, int(b.hold_days, 7)))],
  );
  res.json({ config: await getConfig(mid) });
});

app.post("/api/sync", core.requireSession, async (req, res) => {
  try {
    const mid = req.session.merchantId;
    const cfg = await getConfig(mid);
    if (!cfg.enabled || !cfg.auto_hold) return res.json({ created: 0, skipped: "auto-hold off" });
    const fallbackCur = req.session.merchant?.currency_code || "JMD";
    const r = await core.callInkress(req.session, "orders?limit=200&order=id desc").catch(() => null);
    const orders = r?.result?.entries || r?.result || [];
    let created = 0;
    for (const o of orders) {
      if (!isPaid(o)) continue;
      const ref = String(o.id ?? o.code ?? "");
      if (!ref) continue;
      const c = o.customer || {};
      const row = await db.one(
        `INSERT INTO holds (merchant_id, order_ref, customer_ref, customer_name, contact, amount, currency, state, hold_until)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'held', current_date + ($8 || ' days')::interval)
         ON CONFLICT (merchant_id, order_ref) DO NOTHING RETURNING id`,
        [mid, ref, String(c.id ?? o.customer_id ?? ""), custName(c), c.phone || c.email || null,
         num(o.total ?? o.amount, 0), o.currency_code || fallbackCur, String(cfg.hold_days)],
      );
      if (row) {
        await db.run("INSERT INTO events (merchant_id, hold_id, kind, note) VALUES ($1,$2,'held',$3)", [mid, row.id, `Order ${ref} placed on hold`]);
        created += 1;
      }
    }
    res.json({ created });
  } catch (err) {
    res.status(502).json({ error: "sync_failed", message: err?.message });
  }
});

app.get("/api/holds", core.requireSession, async (req, res) => {
  const mid = req.session.merchantId;
  const state = (req.query.state || "").toString();
  const states = ["held", "released", "refunded", "disputed"];
  let where = "merchant_id=$1";
  const params = [mid];
  if (states.includes(state)) {
    where += " AND state=$2";
    params.push(state);
  }
  const rows = await db.q(
    `SELECT *, (state='held' AND hold_until <= current_date) AS due
       FROM holds WHERE ${where}
      ORDER BY (state='held') DESC, created_at DESC LIMIT 300`,
    params,
  );
  res.json({ holds: rows });
});

app.get("/api/holds/:id", core.requireSession, async (req, res) => {
  const mid = req.session.merchantId;
  const id = int(req.params.id, 0);
  const hold = await db.one("SELECT * FROM holds WHERE id=$1 AND merchant_id=$2", [id, mid]);
  if (!hold) return res.status(404).json({ error: "not_found" });
  const events = await db.q("SELECT kind, note, at FROM events WHERE hold_id=$1 ORDER BY at DESC", [id]);
  res.json({ hold, events });
});

// One reusable state-transition handler. `resolves` controls whether the action
// stamps resolved_at (release/refund) or leaves it (dispute is not terminal).
function transition(target, fromStates, kind, defaultNote, resolves) {
  return async (req, res) => {
    const mid = req.session.merchantId;
    const id = int(req.params.id, 0);
    const note = req.body?.note ? String(req.body.note).slice(0, 300) : defaultNote;
    try {
      const out = await db.tx(async (cx) => {
        const h = (await cx.query("SELECT * FROM holds WHERE id=$1 AND merchant_id=$2 FOR UPDATE", [id, mid])).rows[0];
        if (!h) throw new Error("not_found");
        if (!fromStates.includes(h.state)) throw new Error("bad_state");
        await cx.query(
          `UPDATE holds SET state=$2${resolves ? ", resolved_at=now()" : ""} WHERE id=$1`,
          [id, target],
        );
        await logEvent(cx, mid, id, kind, note);
        return (await cx.query("SELECT * FROM holds WHERE id=$1", [id])).rows[0];
      });
      res.json({ hold: out });
    } catch (e) {
      const code = e.message === "not_found" ? 404 : e.message === "bad_state" ? 409 : 422;
      res.status(code).json({ error: e.message });
    }
  };
}

app.post("/api/holds/:id/release", core.requireSession, transition("released", ["held", "disputed"], "released", "Funds released to merchant", true));
app.post("/api/holds/:id/refund", core.requireSession, transition("refunded", ["held", "disputed"], "refunded", "Refunded to customer", true));
app.post("/api/holds/:id/dispute", core.requireSession, transition("disputed", ["held"], "disputed", "Marked under dispute", false));

app.post("/api/holds/release-due", core.requireSession, async (req, res) => {
  try {
    const mid = req.session.merchantId;
    const due = await db.q("SELECT id FROM holds WHERE merchant_id=$1 AND state='held' AND hold_until <= current_date", [mid]);
    let released = 0;
    for (const d of due) {
      await db.tx(async (cx) => {
        await cx.query("UPDATE holds SET state='released', resolved_at=now() WHERE id=$1 AND merchant_id=$2", [d.id, mid]);
        await logEvent(cx, mid, d.id, "released", "Auto-released (hold window elapsed)");
      });
      released += 1;
    }
    res.json({ released });
  } catch (err) {
    res.status(500).json({ error: "release_due_failed", message: err?.message });
  }
});

app.listen(PORT, HOST, () => console.log(`[escrow] listening on ${HOST}:${PORT}`));
