require("dotenv").config();
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const app = express();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const PORT = Number(process.env.PORT || 3000);
const DEV_AUTH = process.env.DEV_AUTH === "true";
const TON_RATE_PER_HOUR = 0.00001; // DEMO platform reward rate; not blockchain mining.
const MIN_TON = Number(process.env.MIN_WITHDRAW_TON || 0.5);
const MIN_PHP = Number(process.env.MIN_WITHDRAW_PHP || 100);

app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

function verifyTelegramInitData(initData) {
  if (!process.env.TELEGRAM_BOT_TOKEN || !initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const dataCheck = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k,v]) => `${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(process.env.TELEGRAM_BOT_TOKEN).digest();
  const calculated = crypto.createHmac("sha256", secret).update(dataCheck).digest("hex");
  const a = Buffer.from(calculated, "hex");
  const b = Buffer.from(hash, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now()/1000 - authDate > 86400) return null;
  try { return JSON.parse(params.get("user") || "{}"); } catch { return null; }
}

async function requireUser(req, res, next) {
  try {
    if (DEV_AUTH) {
      const user = { id: 10001, username: "demo_user", first_name: "Demo" };
      const result = await pool.query(
        "INSERT INTO users(telegram_id, username, first_name) VALUES($1,$2,$3) ON CONFLICT(telegram_id) DO UPDATE SET username=EXCLUDED.username RETURNING id, telegram_id, username, first_name, wallet_address",
        [String(user.id), user.username, user.first_name]
      );
      req.user = result.rows[0];
      return next();
    }
    const tg = verifyTelegramInitData(req.get("x-telegram-init-data"));
    if (!tg || !tg.id) return res.status(401).json({ error: "Valid Telegram Mini App session required" });
    const result = await pool.query(
      "INSERT INTO users(telegram_id, username, first_name) VALUES($1,$2,$3) ON CONFLICT(telegram_id) DO UPDATE SET username=EXCLUDED.username, first_name=EXCLUDED.first_name RETURNING id, telegram_id, username, first_name, wallet_address",
      [String(tg.id), tg.username || null, tg.first_name || null]
    );
    req.user = result.rows[0];
    next();
  } catch (e) { next(e); }
}

function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_API_KEY || "";
  const supplied = req.get("x-admin-key") || "";
  if (!expected || supplied.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) {
    return res.status(401).json({ error: "Unauthorized admin request" });
  }
  next();
}

async function balances(userId) {
  const q = await pool.query(
    "SELECT COALESCE(SUM(CASE WHEN entry_type IN ('accrual','withdrawal_release','admin_adjustment') THEN amount ELSE -amount END),0)::text AS available FROM reward_ledger WHERE user_id=$1 AND asset='TON'",
    [userId]
  );
  return q.rows[0].available;
}

app.get("/api/health", (req,res) => res.json({ ok:true, network: process.env.TON_NETWORK || "testnet", asset:"TON", gramEnabled:false }));
app.get("/api/me", requireUser, async (req,res) => {
  const balance = await balances(req.user.id);
  const active = await pool.query("SELECT id, started_at FROM mining_sessions WHERE user_id=$1 AND stopped_at IS NULL ORDER BY id DESC LIMIT 1", [req.user.id]);
  res.json({ user:req.user, balanceTon:balance, miningActive:active.rowCount>0, miningRatePerHour:TON_RATE_PER_HOUR, network:process.env.TON_NETWORK || "testnet", gramEnabled:false });
});
app.post("/api/wallet", requireUser, async (req,res) => {
  const address = String(req.body.address || "").trim();
  if (address.length < 20 || address.length > 128) return res.status(400).json({error:"Invalid wallet address"});
  await pool.query("UPDATE users SET wallet_address=$1 WHERE id=$2", [address, req.user.id]);
  res.json({ok:true});
});
app.post("/api/mining/start", requireUser, async (req,res) => {
  const active = await pool.query("SELECT id FROM mining_sessions WHERE user_id=$1 AND stopped_at IS NULL", [req.user.id]);
  if (!active.rowCount) await pool.query("INSERT INTO mining_sessions(user_id) VALUES($1)", [req.user.id]);
  res.json({ok:true, note:"Platform reward accrual started. This is not native TON mining."});
});
app.post("/api/mining/stop", requireUser, async (req,res) => {
  await pool.query("UPDATE mining_sessions SET stopped_at=NOW() WHERE user_id=$1 AND stopped_at IS NULL", [req.user.id]);
  res.json({ok:true});
});
app.post("/api/mining/claim", requireUser, async (req,res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const q = await client.query("SELECT * FROM mining_sessions WHERE user_id=$1 AND stopped_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE", [req.user.id]);
    if (!q.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({error:"No active reward session"}); }
    const session = q.rows[0];
    const seconds = Math.max(0, Math.min(86400, (Date.now()-new Date(session.last_accrued_at).getTime())/1000));
    const amount = Number((seconds/3600*TON_RATE_PER_HOUR).toFixed(9));
    if (amount <= 0) { await client.query("ROLLBACK"); return res.status(400).json({error:"No rewards accrued yet"}); }
    await client.query("INSERT INTO reward_ledger(user_id,asset,entry_type,amount,note) VALUES($1,'TON','accrual',$2,'Demo platform reward accrual')", [req.user.id, amount]);
    await client.query("UPDATE mining_sessions SET last_accrued_at=NOW() WHERE id=$1", [session.id]);
    await client.query("COMMIT");
    res.json({ok:true, accruedTon:amount, balanceTon:await balances(req.user.id)});
  } catch(e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
});
app.post("/api/withdrawals", requireUser, async (req,res) => {
  const asset = String(req.body.asset || "");
  const amount = Number(req.body.amount);
  const destination = String(req.body.destination || "").trim();
  if (!["TON","GCASH_PHP"].includes(asset)) return res.status(400).json({error:"Unsupported payout asset"});
  if (!Number.isFinite(amount) || amount <= 0 || !destination || destination.length > 128) return res.status(400).json({error:"Invalid amount or destination"});
  if (asset==="TON" && amount<MIN_TON) return res.status(400).json({error:`Minimum TON request is ${MIN_TON}`});
  if (asset==="GCASH_PHP" && amount<MIN_PHP) return res.status(400).json({error:`Minimum GCash request is PHP ${MIN_PHP}`});
  if (asset==="GCASH_PHP") return res.status(400).json({error:"GCash PHP payout is not enabled until a funded PHP ledger and operator process are configured."});
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [req.user.id]);
    const b = await client.query("SELECT COALESCE(SUM(CASE WHEN entry_type IN ('accrual','withdrawal_release','admin_adjustment') THEN amount ELSE -amount END),0) AS available FROM reward_ledger WHERE user_id=$1 AND asset='TON'", [req.user.id]);
    if (Number(b.rows[0].available)<amount) { await client.query("ROLLBACK"); return res.status(400).json({error:"Insufficient available balance"}); }
    await client.query("INSERT INTO reward_ledger(user_id,asset,entry_type,amount,note) VALUES($1,'TON','withdrawal_reserve',$2,'Reserved for pending withdrawal')", [req.user.id,amount]);
    const w = await client.query("INSERT INTO withdrawals(user_id,asset,amount,destination) VALUES($1,'TON',$2,$3) RETURNING id,status,amount,asset,created_at", [req.user.id,amount,destination]);
    await client.query("COMMIT");
    res.json({ok:true,withdrawal:w.rows[0]});
  } catch(e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
});
app.get("/api/withdrawals", requireUser, async (req,res) => {
  const q = await pool.query("SELECT id,asset,amount,destination,status,payout_reference,created_at FROM withdrawals WHERE user_id=$1 ORDER BY id DESC LIMIT 50", [req.user.id]);
  res.json({withdrawals:q.rows});
});
app.get("/api/admin/withdrawals", requireAdmin, async (req,res) => {
  const q = await pool.query("SELECT w.*,u.telegram_id,u.username FROM withdrawals w JOIN users u ON u.id=w.user_id ORDER BY w.created_at DESC LIMIT 200");
  res.json({withdrawals:q.rows});
});
app.post("/api/admin/withdrawals/:id/review", requireAdmin, async (req,res) => {
  const status = String(req.body.status || "");
  const note = String(req.body.note || "").slice(0,500);
  const reference = String(req.body.reference || "").slice(0,160);
  if (!["approved","rejected","processing","completed"].includes(status)) return res.status(400).json({error:"Invalid status"});
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const q = await client.query("SELECT * FROM withdrawals WHERE id=$1 FOR UPDATE", [req.params.id]);
    if (!q.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({error:"Withdrawal not found"}); }
    const w = q.rows[0];
    if (w.status!=="pending" && w.status!=="approved" && w.status!=="processing") { await client.query("ROLLBACK"); return res.status(400).json({error:"Withdrawal already finalized"}); }
    if (status==="rejected") await client.query("INSERT INTO reward_ledger(user_id,asset,entry_type,amount,note) VALUES($1,$2,'withdrawal_release',$3,$4)", [w.user_id,w.asset,w.amount,"Rejected withdrawal refund"]);
    await client.query("UPDATE withdrawals SET status=$1,admin_note=$2,payout_reference=$3,reviewed_at=NOW() WHERE id=$4", [status,note,reference||null,w.id]);
    await client.query("COMMIT");
    res.json({ok:true,id:w.id,status,warning:"No blockchain or GCash transfer was sent by this API. Record a reference only after an actual payout."});
  } catch(e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
});

app.get("*", (req,res) => res.sendFile(path.join(__dirname,"..","public","index.html")));
app.use((err,req,res,next) => { console.error(err); res.status(500).json({error:"Internal server error"}); });

async function boot() {
  await pool.query(fs.readFileSync(path.join(__dirname,"..","database","schema.sql"),"utf8"));
  app.listen(PORT, () => console.log(`TON-GCash Miner API listening on ${PORT}`));
}
boot().catch(e => { console.error("Startup failed:",e); process.exit(1); });
