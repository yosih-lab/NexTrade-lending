const express = require('express');
const https   = require('https');
const fs      = require('fs');
const path    = require('path');
const bcrypt  = require('bcryptjs');
const jwt     = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const { createClient } = require('@supabase/supabase-js');
// Response compression (gzip/brotli): cuts JSON traffic (chart bars, signals) by ~80-90%. Optional require so the
// server still boots if the package is not installed yet.
let compression = null;
try { compression = require('compression'); } catch (e) { console.warn('[NexTrade] compression not installed — responses are sent uncompressed'); }
const app     = express();

// ── CRASH GUARDS ─────────────────────────────────────────────────
// A stray rejected promise / uncaught error (a bad upstream response, a push-service hiccup, one odd stock) must never
// kill the whole server: Node >= 15 exits with status 1 on those by default and Render then restarts the instance
// ("Exited with status 1"). They are logged with the full stack instead, so the cause is visible in the Render logs.
// Errors during start-up (before the port is open) still exit, so a really broken deploy is not hidden.
let _listening = false;
const SERVER_BUILD = '20261226a';   // bump together with scanner-engine.js changes: Render redeploys only when server/ changes
console.log('[NexTrade] build ' + SERVER_BUILD);
process.on('unhandledRejection', (reason) => {
  console.error('[CRASH-GUARD] unhandledRejection:', reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (err, origin) => {
  console.error('[CRASH-GUARD] uncaughtException (' + origin + '):', err && err.stack ? err.stack : err);
  if (!_listening) process.exit(1);
});
// memory + uptime heartbeat every 5 min (helps to tell a leak from a code error)
setInterval(() => {
  const m = process.memoryUsage();
  console.log('[Heartbeat] up ' + Math.round(process.uptime() / 60) + 'm · rss ' + Math.round(m.rss / 1048576) + 'MB · heap ' + Math.round(m.heapUsed / 1048576) + 'MB');
}, 5 * 60 * 1000).unref();

// Express 4 does not catch a rejected promise from an async route handler: forward it to the error middleware
// (see the end of this file) so the request gets a 500 and the process stays up.
['get', 'post', 'put', 'delete', 'patch'].forEach((m) => {
  const orig = app[m].bind(app);
  app[m] = function (p) {
    const args = Array.prototype.slice.call(arguments);
    if (m === 'get' && args.length === 1) return orig(p);   // app.get('setting')
    return orig.apply(null, args.map((h) => (typeof h !== 'function' || h.length >= 4) ? h : function (req, res, next) {
      try {
        const r = h(req, res, next);
        if (r && typeof r.catch === 'function') r.catch(next);
      } catch (e) { next(e); }
    }));
  };
});

// ── CONFIG ──────────────────────────────────────────────────────
// The Twelve Data key exists ONLY as the TD_KEY environment variable (Render → Environment). It is never in the code.
const TD_KEY     = process.env.TD_KEY || '';
const TD_ORIGIN  = 'https://api.twelvedata.com';
const PORT       = process.env.PORT || 3000;
const ALLOWED    = ['https://getnexttrade.com','https://www.getnexttrade.com'];
// JWT signing secret. Normally JWT_SECRET (Render env). If it is missing, derive a stable secret from another server
// secret (so a missing variable never means a publicly known secret), or use a random one for this run.
const JWT_SECRET = (function () {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const base = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY || process.env.STRIPE_SECRET_KEY || process.env.ADMIN_PASS || '';
  console.warn('[NexTrade] ⚠ JWT_SECRET is not set — set it in Render → Environment (a long random string).');
  if (base) return require('crypto').createHmac('sha256', base).update('nexttrade-jwt-v1').digest('hex');
  return require('crypto').randomBytes(48).toString('hex');
})();
const MAX_USERS  = 100;
const USERS_FILE = path.join(__dirname, 'users.json');

// ── BILLING (Stripe) ─────────────────────────────────────────────
// Set these env vars on Render to enable paid subscriptions:
//   STRIPE_SECRET_KEY        sk_live_... (or sk_test_...)
//   STRIPE_WEBHOOK_SECRET    whsec_...   (from the Stripe webhook endpoint)
//   STRIPE_PRICE_MONTHLY     price_...   (recurring monthly price id)
//   STRIPE_PRICE_YEARLY      price_...   (recurring yearly price id)  -> PREMIUM tier
//   STRIPE_PRICE_GOLD_MONTHLY / STRIPE_PRICE_GOLD_YEARLY               -> GOLD tier
//   BILLING_SUCCESS_URL      e.g. https://getnexttrade.com/?upgraded=1 (optional)
//   BILLING_CANCEL_URL       e.g. https://getnexttrade.com/            (optional)
const STRIPE_SECRET_KEY     = process.env.STRIPE_SECRET_KEY;
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;
const STRIPE_PRICE_MONTHLY  = process.env.STRIPE_PRICE_MONTHLY;
const STRIPE_PRICE_YEARLY   = process.env.STRIPE_PRICE_YEARLY;
const STRIPE_PRICE_GOLD_MONTHLY = process.env.STRIPE_PRICE_GOLD_MONTHLY;
const STRIPE_PRICE_GOLD_YEARLY  = process.env.STRIPE_PRICE_GOLD_YEARLY;
const BILLING_SUCCESS_URL   = process.env.BILLING_SUCCESS_URL || (ALLOWED[0] + '/?upgraded=1');
const BILLING_CANCEL_URL    = process.env.BILLING_CANCEL_URL  || ALLOWED[0];

let _stripe = null;
function getStripe() {
  if (_stripe) return _stripe;
  if (!STRIPE_SECRET_KEY) return null;
  try {
    const Stripe = require('stripe');
    _stripe = Stripe(STRIPE_SECRET_KEY);
    return _stripe;
  } catch (e) {
    console.error('[NexTrade] Stripe package not installed — run `npm i stripe`:', e.message);
    return null;
  }
}

// ── EMAIL (provider-agnostic SMTP) ───────────────────────────────
// Set these env vars on Render to enable sending:
//   SMTP_HOST, SMTP_PORT (465 or 587), SMTP_USER, SMTP_PASS
//   MAIL_FROM   e.g. "NexTrade <alerts@getnexttrade.com>"  (defaults to SMTP_USER)
// Works with Gmail (app password), SendGrid, Mailgun, Resend SMTP, etc.
const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const MAIL_FROM = process.env.MAIL_FROM || (SMTP_USER ? ('NexTrade <' + SMTP_USER + '>') : 'NexTrade <no-reply@getnexttrade.com>');

let _mailer = null;
function getMailer() {
  if (_mailer) return _mailer;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) return null;
  _mailer = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465, // true for 465, false for 587 (STARTTLS)
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    // Fail fast instead of hanging if the SMTP host/credentials are wrong or blocked.
    connectionTimeout: 10000, // 10s to establish the TCP connection
    greetingTimeout: 10000,   // 10s to receive the SMTP greeting
    socketTimeout: 20000      // 20s overall socket inactivity
  });
  return _mailer;
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Build a responsive, RTL weekly-signals email (Vardan-style: header, signal list,
// company details, Q&A, disclaimer). `data` = { intro, signals:[{sym,name,changePct,dir,about}], qa:[{q,a}] }
function buildSignalsEmail(data) {
  data = data || {};
  const signals = Array.isArray(data.signals) ? data.signals : [];
  const qa = Array.isArray(data.qa) ? data.qa : [];
  const dateTxt = new Date().toLocaleDateString('he-IL', { day: '2-digit', month: 'long', year: 'numeric' });
  const subject = data.subject || ('NexTrade — איתותים שהתפרסמו השבוע · ' + dateTxt);

  const rows = signals.map(function (s) {
    const pct = (s.changePct == null || isNaN(s.changePct)) ? null : Number(s.changePct);
    const up = pct == null ? (s.dir !== 'short') : pct >= 0;
    const color = up ? '#16a34a' : '#dc2626';
    const pctTxt = pct == null ? '' : ((pct >= 0 ? '+' : '') + pct.toFixed(2) + '%');
    const dirTxt = (s.dir === 'short') ? 'שורט' : 'לונג';
    const sym = esc((s.sym || '').replace('.TA', ''));
    const about = s.about ? ('<div style="font-size:13px;color:#64748b;line-height:1.6;margin-top:6px">' + esc(s.about) + '</div>') : '';
    return ''
      + '<tr>'
      + '<td style="padding:16px 18px;border-bottom:1px solid #eef2f7;">'
      +   '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'
      +     '<td style="vertical-align:top;">'
      +       '<div style="font-size:17px;font-weight:800;color:#0f172a;">' + sym + '</div>'
      +       '<div style="font-size:13px;color:#64748b;margin-top:2px;">' + esc(s.name || '') + '</div>'
      +     '</td>'
      +     '<td style="text-align:left;vertical-align:top;white-space:nowrap;">'
      +       '<span style="display:inline-block;background:' + (up ? '#dcfce7' : '#fee2e2') + ';color:' + color + ';font-weight:800;font-size:14px;padding:4px 10px;border-radius:8px;">' + (pctTxt || dirTxt) + '</span>'
      +       '<div style="font-size:12px;color:#94a3b8;margin-top:4px;">' + dirTxt + '</div>'
      +     '</td>'
      +   '</tr></table>'
      +   about
      + '</td>'
      + '</tr>';
  }).join('');

  const signalsBlock = signals.length
    ? '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid #eef2f7;border-radius:14px;overflow:hidden;">' + rows + '</table>'
    : '<div style="text-align:center;color:#94a3b8;padding:24px;">אין איתותים חדשים השבוע.</div>';

  const qaBlock = qa.length ? (''
    + '<div style="font-size:16px;font-weight:800;color:#0f172a;margin:28px 0 12px;">שאלות ותשובות</div>'
    + qa.map(function (item) {
        return '<div style="background:#f8fafc;border:1px solid #eef2f7;border-radius:12px;padding:14px 16px;margin-bottom:10px;">'
          + '<div style="font-size:14px;font-weight:700;color:#0f172a;margin-bottom:6px;">❓ ' + esc(item.q) + '</div>'
          + '<div style="font-size:13px;color:#475569;line-height:1.7;">' + esc(item.a) + '</div>'
          + '</div>';
      }).join('')
  ) : '';

  const introBlock = data.intro
    ? '<div style="font-size:15px;color:#334155;line-height:1.8;margin-bottom:22px;">' + esc(data.intro).replace(/\n/g, '<br>') + '</div>'
    : '';

  const html = ''
    + '<!DOCTYPE html><html dir="rtl" lang="he"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="color-scheme" content="light"></head>'
    + '<body style="margin:0;padding:0;background:#eef2f7;font-family:Arial,Helvetica,sans-serif;">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef2f7;padding:24px 12px;"><tr><td align="center">'
    +   '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:18px;overflow:hidden;box-shadow:0 8px 30px rgba(15,23,42,.08);">'
    // header
    +     '<tr><td style="background:linear-gradient(135deg,#0b1020,#1e293b);padding:30px 28px;text-align:center;">'
    +       '<div style="font-size:26px;font-weight:900;letter-spacing:.5px;"><span style="color:#f5b301;">Nex</span><span style="color:#2962ff;">Trade</span></div>'
    +       '<div style="color:#cbd5e1;font-size:14px;margin-top:8px;">איתותים שהתפרסמו השבוע</div>'
    +       '<div style="color:#64748b;font-size:12px;margin-top:4px;">' + esc(dateTxt) + '</div>'
    +     '</td></tr>'
    // body
    +     '<tr><td style="padding:28px 24px;">'
    +       introBlock
    +       '<div style="font-size:16px;font-weight:800;color:#0f172a;margin-bottom:12px;">📈 האיתותים השבוע</div>'
    +       signalsBlock
    +       qaBlock
    +       '<div style="margin-top:28px;text-align:center;">'
    +         '<a href="https://getnexttrade.com" style="display:inline-block;background:#2962ff;color:#ffffff;text-decoration:none;font-weight:800;font-size:15px;padding:13px 30px;border-radius:12px;">כניסה לפלטפורמה ➤</a>'
    +       '</div>'
    +     '</td></tr>'
    // disclaimer
    +     '<tr><td style="padding:18px 24px 26px;background:#f8fafc;border-top:1px solid #eef2f7;">'
    +       '<div style="font-size:11px;color:#94a3b8;line-height:1.7;text-align:center;">'
    +         'המידע באיתותים אינו מהווה ייעוץ או שיווק השקעות ואינו תחליף לייעוץ אישי המתחשב בנתוניו וצרכיו של כל אדם. מסחר בשוק ההון כרוך בסיכון ואין ערובה לרווחים. אין באמור המלצה לביצוע פעולה כלשהי.'
    +       '</div>'
    +       '<div style="font-size:11px;color:#cbd5e1;text-align:center;margin-top:10px;">© NexTrade · getnexttrade.com</div>'
    +     '</td></tr>'
    +   '</table>'
    + '</td></tr></table></body></html>';

  const text = 'NexTrade — איתותים שהתפרסמו השבוע (' + dateTxt + ')\n\n'
    + (data.intro ? data.intro + '\n\n' : '')
    + signals.map(function (s) {
        const pct = (s.changePct == null || isNaN(s.changePct)) ? '' : ((Number(s.changePct) >= 0 ? '+' : '') + Number(s.changePct).toFixed(2) + '%');
        return '• ' + (s.sym || '').replace('.TA', '') + ' ' + (s.name || '') + ' ' + pct + ' (' + (s.dir === 'short' ? 'שורט' : 'לונג') + ')';
      }).join('\n')
    + '\n\nhttps://getnexttrade.com';

  return { subject: subject, html: html, text: text };
}

// ── STRIPE WEBHOOK (must be BEFORE express.json — needs the raw body) ─────────
// Stripe calls this after a successful payment. We verify the signature, then
// flip the user to premium with the subscription's period end.
app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const stripe = getStripe();
  if (!stripe || !STRIPE_WEBHOOK_SECRET) return res.status(503).json({ error: 'billing-not-configured' });
  let event;
  try {
    const sig = req.headers['stripe-signature'];
    event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
  } catch (e) {
    console.error('[NexTrade] Stripe webhook signature error:', e.message);
    return res.status(400).send('Webhook Error: ' + e.message);
  }
  try {
    if (event.type === 'checkout.session.completed') {
      const s = event.data.object;
      const userId = s.client_reference_id || (s.metadata && s.metadata.userId);
      const boughtTier = (s.metadata && s.metadata.tier) === 'gold' ? 'gold' : 'premium';
      let premiumUntil = null;
      if (s.subscription) {
        const sub = await stripe.subscriptions.retrieve(s.subscription);
        if (sub && sub.current_period_end) premiumUntil = new Date(sub.current_period_end * 1000).toISOString();
      }
      if (userId) {
        await updateUserPlan(userId, { plan: boughtTier, premiumUntil, stripeCustomer: s.customer || undefined });
        console.log('[NexTrade] ✓', boughtTier, 'activated for user', userId, 'until', premiumUntil);
      }
    } else if (event.type === 'customer.subscription.deleted' || event.type === 'customer.subscription.updated') {
      const sub = event.data.object;
      const premiumUntil = sub.current_period_end ? new Date(sub.current_period_end * 1000).toISOString() : null;
      const active = sub.status === 'active' || sub.status === 'trialing';
      // find the user by stripe customer id
      let user = null;
      if (supabase) {
        const { data } = await supabase.from('users').select('*').eq('stripe_customer', sub.customer).maybeSingle();
        user = data ? rowToUser(data) : null;
      } else {
        user = loadUsersMem().find(u => u.stripeCustomer === sub.customer) || null;
      }
      if (user) {
        const keepTier = (sub.metadata && sub.metadata.tier === 'gold') ? 'gold'
          : (sub.metadata && sub.metadata.tier === 'premium') ? 'premium'
          : (user.plan === 'gold' ? 'gold' : 'premium');
        await updateUserPlan(user.id, { plan: active ? keepTier : 'free', premiumUntil: active ? premiumUntil : null });
        console.log('[NexTrade] Subscription', sub.status, 'for user', user.id);
      }
    }
    res.json({ received: true });
  } catch (e) {
    console.error('[NexTrade] Stripe webhook handler error:', e.message);
    res.status(500).json({ error: 'webhook-failed' });
  }
});

// ── BODY PARSER ──────────────────────────────────────────────────
// Render sits behind a proxy: trust ONE hop so req.ip is the real client address (rate limits depend on it).
app.set('trust proxy', 1);
// Security headers on every API response.
app.use(function (req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.removeHeader('X-Powered-By');
  next();
});
if (compression) app.use(compression());
app.use(express.json({ limit: '1mb' }));

// ── CORS ─────────────────────────────────────────────────────────
// Only our own site may call the API from a browser. (http://localhost is allowed for development only; set
// DISABLE_DEV_ORIGINS=1 on Render to turn even that off.)
app.use(function(req, res, next) {
  const origin = req.headers.origin || '';
  const dev    = process.env.DISABLE_DEV_ORIGINS !== '1' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (ALLOWED.includes(origin) || dev) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.vary('Origin');   // responses differ per origin → caches (browser / CDN) must key on it
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── USER STORE ──────────────────────────────────────────────────
// Persistent storage: Supabase (Postgres) when SUPABASE_URL + SUPABASE_SERVICE_KEY are set.
// Fallback: in-memory array + file backup — ONLY for local dev. On Render's free tier this
// is wiped on every restart/redeploy, so production MUST use Supabase.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
const supabase = (SUPABASE_URL && SUPABASE_KEY) ? createClient(SUPABASE_URL, SUPABASE_KEY) : null;

if (supabase) {
  console.log('[NexTrade] ✓ Supabase configured — using persistent Postgres storage');
} else {
  console.log('[NexTrade] ⚠ SUPABASE_URL/SUPABASE_SERVICE_KEY not set — falling back to in-memory storage (NOT persistent on Render!)');
}

let _usersCache = null; // only used by the in-memory fallback

function loadUsersMem() {
  if (_usersCache) return _usersCache;
  try {
    _usersCache = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    console.log('[NexTrade] Loaded', _usersCache.length, 'users from file');
  } catch(e) {
    _usersCache = [];
    console.log('[NexTrade] No users.json found, starting fresh');
  }
  return _usersCache;
}

function saveUsersMem(users) {
  _usersCache = users;
  try { fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2)); }
  catch(e) { console.error('[NexTrade] Failed to write users.json:', e.message); }
}

function rowToUser(row) {
  return { id: row.id, username: row.username, email: row.email, hash: row.hash, role: row.role, createdAt: row.created_at, mode: row.mode || null, emailAlerts: row.email_alerts !== false, plan: row.plan || 'free', premiumUntil: row.premium_until || null, trialUsed: !!row.trial_used, stripeCustomer: row.stripe_customer || null };
}

// ── PLAN TIERS ───────────────────────────────────────────────────
// Three levels. DB value 'free' = Basic (kept for backward compatibility).
//   free (Basic) : 3 AI analyses/day, 3 favorites, 3 delayed signals
//   gold         : 15 AI analyses/day, 15 favorites, 15 real-time signals
//   premium      : everything unlimited
// Every number is overridable via env so pricing/limits can be tuned without a deploy.
function envInt(name, dflt) { const v = parseInt(process.env[name] || '', 10); return isNaN(v) ? dflt : v; }
const TIERS = {
  free:    { analysesPerDay: envInt('FREE_ANALYSES_PER_DAY', 3),  favMax: envInt('FREE_FAV_MAX', 3),  signalMax: envInt('FREE_SIGNAL_MAX', 3),  realtime: false },
  gold:    { analysesPerDay: envInt('GOLD_ANALYSES_PER_DAY', 15), favMax: envInt('GOLD_FAV_MAX', 15), signalMax: envInt('GOLD_SIGNAL_MAX', 15), realtime: true },
  premium: { analysesPerDay: Infinity, favMax: Infinity, signalMax: Infinity, realtime: true }
};
function limitsFor(tier) {
  const t = TIERS[tier] || TIERS.free;
  const j = (x) => (x === Infinity ? null : x); // null = unlimited (JSON-safe)
  return { analysesPerDay: j(t.analysesPerDay), favMax: j(t.favMax), signalMax: j(t.signalMax), realtime: t.realtime };
}

// Resolve the authoritative plan for a user: admins are always premium; otherwise
// a paid tier (gold|premium) is active only while premium_until is in the future.
function resolvePlan(user) {
  if (!user) return { plan: 'free', tier: 'free', premiumUntil: null, isPremium: false, isPaid: false };
  if (user.role === 'admin') return { plan: 'premium', tier: 'premium', premiumUntil: null, isPremium: true, isPaid: true };
  const paidTier = (user.plan === 'gold' || user.plan === 'premium') ? user.plan : null;
  const active = !!paidTier && (!user.premiumUntil || Date.now() < new Date(user.premiumUntil).getTime());
  const tier = active ? paidTier : 'free';
  // onTrial: active premium that came from the free trial (never paid via Stripe).
  const onTrial = active && tier === 'premium' && !!user.trialUsed && !user.stripeCustomer;
  return { plan: tier, tier: tier, premiumUntil: active ? (user.premiumUntil || null) : null, isPremium: tier === 'premium', isPaid: active, trialUsed: user.trialUsed, onTrial: onTrial };
}
// Plan payload mirrored by the client (login / session restore / billing status).
function planPayload(user) {
  const info = resolvePlan(user);
  return { plan: info.plan, tier: info.tier, limits: limitsFor(info.tier), premiumUntil: info.premiumUntil, trialUsed: !!(user && user.trialUsed), onTrial: !!info.onTrial, isPremium: info.isPremium, admin: !!(user && user.role === 'admin') };
}

// Get all users (id/username/email/role/createdAt/hash)
async function getAllUsers() {
  if (supabase) {
    const { data, error } = await supabase.from('users').select('*').order('id', { ascending: true });
    if (error) { console.error('[NexTrade] Supabase getAllUsers error:', error.message); return []; }
    return data.map(rowToUser);
  }
  return loadUsersMem();
}

async function findByUsername(username) {
  if (supabase) {
    const { data, error } = await supabase.from('users').select('*').eq('username', username).maybeSingle();
    if (error) { console.error('[NexTrade] Supabase findByUsername error:', error.message); return null; }
    return data ? rowToUser(data) : null;
  }
  return loadUsersMem().find(u => u.username === username) || null;
}

async function findByEmail(email) {
  if (supabase) {
    const { data, error } = await supabase.from('users').select('*').eq('email', email).maybeSingle();
    if (error) { console.error('[NexTrade] Supabase findByEmail error:', error.message); return null; }
    return data ? rowToUser(data) : null;
  }
  return loadUsersMem().find(u => u.email === email) || null;
}

// Login lookup — accepts either username or email in one field
async function findByUsernameOrEmail(value) {
  const byUsername = await findByUsername(value);
  if (byUsername) return byUsername;
  return findByEmail(value);
}

async function createUser({ username, email, hash, role }) {
  if (supabase) {
    const { data, error } = await supabase.from('users')
      .insert({ username, email, hash, role })
      .select().single();
    if (error) throw error;
    return rowToUser(data);
  }
  const users = loadUsersMem();
  const maxId = users.reduce((m, u) => Math.max(m, Number(u.id) || 0), 0);
  const newUser = { id: maxId + 1, username, email, hash, role, createdAt: new Date().toISOString() };
  users.push(newUser);
  saveUsersMem(users);
  return newUser;
}

async function updateUserRole(id, role) {
  if (supabase) {
    const { data, error } = await supabase.from('users').update({ role }).eq('id', id).select().maybeSingle();
    if (error) throw error;
    return data ? rowToUser(data) : null;
  }
  const users = loadUsersMem();
  const user = users.find(u => String(u.id) === String(id));
  if (!user) return null;
  user.role = role;
  saveUsersMem(users);
  return user;
}

// Save a user's onboarding/preferences: usage mode ('signals'|'analysis') and email opt-in.
async function updateUserPrefs(id, { mode, emailAlerts }) {
  const patch = {};
  if (mode === 'signals' || mode === 'analysis') patch.mode = mode;
  if (typeof emailAlerts === 'boolean') patch.email_alerts = emailAlerts;
  if (!Object.keys(patch).length) return null;
  if (supabase) {
    const { data, error } = await supabase.from('users').update(patch).eq('id', id).select().maybeSingle();
    if (error) throw error;
    return data ? rowToUser(data) : null;
  }
  const users = loadUsersMem();
  const user = users.find(u => String(u.id) === String(id));
  if (!user) return null;
  if (patch.mode != null) user.mode = patch.mode;
  if (patch.email_alerts != null) user.emailAlerts = patch.email_alerts;
  saveUsersMem(users);
  return user;
}

// Users who should receive the weekly-signals email: opted-in (default true) and NOT
// explicit "analysis-only" users — i.e. everyone except those who chose chart analysis.
async function getSignalSubscribers() {
  const all = await getAllUsers();
  return all.filter(u => u.email && u.emailAlerts !== false && u.mode !== 'analysis');
}

// Look up a single user by id (for plan/billing checks).
async function getUserById(id) {
  if (supabase) {
    const { data, error } = await supabase.from('users').select('*').eq('id', id).maybeSingle();
    if (error) { console.error('[NexTrade] getUserById error:', error.message); return null; }
    return data ? rowToUser(data) : null;
  }
  return loadUsersMem().find(u => String(u.id) === String(id)) || null;
}

// Update the plan/subscription fields for a user.
async function updateUserPlan(id, { plan, premiumUntil, trialUsed, stripeCustomer }) {
  const patch = {};
  if (plan === 'free' || plan === 'gold' || plan === 'premium') patch.plan = plan;
  if (premiumUntil !== undefined) patch.premium_until = premiumUntil;
  if (typeof trialUsed === 'boolean') patch.trial_used = trialUsed;
  if (stripeCustomer !== undefined) patch.stripe_customer = stripeCustomer;
  if (!Object.keys(patch).length) return null;
  if (supabase) {
    const { data, error } = await supabase.from('users').update(patch).eq('id', id).select().maybeSingle();
    if (error) throw error;
    return data ? rowToUser(data) : null;
  }
  const users = loadUsersMem();
  const user = users.find(u => String(u.id) === String(id));
  if (!user) return null;
  if (patch.plan != null) user.plan = patch.plan;
  if (patch.premium_until !== undefined) user.premiumUntil = patch.premium_until;
  if (patch.trial_used != null) user.trialUsed = patch.trial_used;
  if (patch.stripe_customer !== undefined) user.stripeCustomer = patch.stripe_customer;
  saveUsersMem(users);
  return user;
}

// Grant the one-time 7-day premium trial (used at registration).
const TRIAL_DAYS = parseInt(process.env.TRIAL_DAYS || '7', 10);
async function startTrialForUser(id) {
  const until = new Date(Date.now() + TRIAL_DAYS * 86400000).toISOString();
  try {
    return await updateUserPlan(id, { plan: 'premium', premiumUntil: until, trialUsed: true });
  } catch (e) {
    console.error('[NexTrade] startTrialForUser error:', e.message);
    return null;
  }
}

async function deleteUserById(id) {
  if (supabase) {
    // Remove rows that reference this user first, so a missing/old ON DELETE CASCADE
    // foreign key can never block the delete. Best-effort: a missing table is ignored.
    for (const t of ['watchlists', 'analysis_usage']) {
      const r = await supabase.from(t).delete().eq('user_id', id);
      if (r.error && !/does not exist|schema cache|Could not find/i.test(r.error.message || '')) {
        console.error('[NexTrade] cleanup', t, 'for user', id, ':', r.error.message);
      }
    }
    const { data, error } = await supabase.from('users').delete().eq('id', id).select();
    if (error) throw error;
    return data && data.length > 0;
  }
  let users = loadUsersMem();
  const before = users.length;
  users = users.filter(u => String(u.id) !== String(id));
  saveUsersMem(users);
  return users.length < before;
}

async function countUsers() {
  if (supabase) {
    const { count, error } = await supabase.from('users').select('*', { count: 'exact', head: true });
    if (error) { console.error('[NexTrade] Supabase countUsers error:', error.message); return 0; }
    return count || 0;
  }
  return loadUsersMem().length;
}

async function deleteAllUsers() {
  if (supabase) {
    const { error } = await supabase.from('users').delete().gte('id', 0);
    if (error) throw error;
    return;
  }
  saveUsersMem([]);
}

// ── WATCHLIST STORE ───────────────────────────────────────────────
// Per-user watchlist, so the list stays in sync across the website and the
// installed PWA (and across devices). Supabase when configured, file fallback for dev.
const WL_FILE = path.join(__dirname, 'watchlists.json');
let _wlCache = null;
function loadWlMem() {
  if (_wlCache) return _wlCache;
  try { _wlCache = JSON.parse(fs.readFileSync(WL_FILE, 'utf8')); }
  catch(e) { _wlCache = {}; }
  return _wlCache;
}
function saveWlMem(map) {
  _wlCache = map;
  try { fs.writeFileSync(WL_FILE, JSON.stringify(map, null, 2)); }
  catch(e) { console.error('[NexTrade] Failed to write watchlists.json:', e.message); }
}
async function getWatchlist(userId) {
  if (supabase) {
    const { data, error } = await supabase.from('watchlists').select('symbols').eq('user_id', userId).maybeSingle();
    if (error) { console.error('[NexTrade] getWatchlist error:', error.message); return null; }
    return data ? (data.symbols || []) : [];
  }
  const map = loadWlMem();
  return map[userId] || [];
}
// Stored value is either a legacy array of symbols or { l: symbols, c: colors, n: names }.
// `s` carries the signals-site state (trades, favorites, alerts); `nm` marks a row that has state but no
// watchlist metadata yet, so clients still treat the watchlist as "first time" and upload their own.
function normWl(v) {
  if (Array.isArray(v)) return { symbols: v, colors: {}, names: {}, hasMeta: false, state: {} };
  if (v && typeof v === 'object') {
    return { symbols: Array.isArray(v.l) ? v.l : [], colors: v.c || {}, names: v.n || {}, hasMeta: !v.nm, state: (v.s && typeof v.s === 'object') ? v.s : {} };
  }
  return { symbols: [], colors: {}, names: {}, hasMeta: false, state: {} };
}
async function setWatchlist(userId, symbols) {
  if (supabase) {
    const { error } = await supabase.from('watchlists')
      .upsert({ user_id: userId, symbols: symbols, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
    if (error) { console.error('[NexTrade] setWatchlist error:', error.message); throw error; }
    return;
  }
  const map = loadWlMem();
  map[userId] = symbols;
  saveWlMem(map);
}

// ── SEED ADMIN + START SERVER ─────────────────────────────────────
// Must complete seeding BEFORE accepting requests
async function seedAndStart() {
  const adminUser  = process.env.ADMIN_USER;
  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPass  = process.env.ADMIN_PASS;
  console.log('[NexTrade] Env check — ADMIN_USER:', adminUser ? '✓ set' : '✗ missing',
              'ADMIN_EMAIL:', adminEmail ? '✓ set' : '✗ missing',
              'ADMIN_PASS:', adminPass ? '✓ set' : '✗ missing');
  console.log('[NexTrade] Mail check — SMTP:', getMailer() ? '✓ configured' : '✗ not set (emails disabled)');
  if (adminUser && adminEmail && adminPass) {
    const existing = await findByUsername(adminUser);
    if (!existing) {
      const hash = await bcrypt.hash(adminPass, 10);
      const created = await createUser({ username: adminUser, email: adminEmail, hash, role: 'admin' });
      console.log('[NexTrade] ✓ Seeded admin user:', adminUser, '(id:', created.id, ')');
    } else {
      console.log('[NexTrade] Admin already exists:', adminUser, '(id:', existing.id, ')');
    }
  } else {
    console.log('[NexTrade] ⚠ No admin env vars — set ADMIN_USER, ADMIN_EMAIL, ADMIN_PASS');
  }
  const total = await countUsers();
  const server = app.listen(PORT, () => { _listening = true; console.log('[NexTrade] ✓ Server ready on port', PORT, '— users:', total); });
  server.on('error', (e) => { console.error('[NexTrade] server error:', e && e.stack ? e.stack : e); if (!_listening) process.exit(1); });
  server.on('clientError', (e, socket) => { try { socket.destroy(); } catch (er) {} });
  await initPush();

  // Start the server-side signal scanner: load any persisted signals, then scan
  // the universe in rotating chunks on a schedule (also woken on-demand by /api/signals).
  if (NTScanner) {
    await loadSignalsFromDB();
    await loadAuto();
    await loadPicks();
    autoPaperSync();
    setTimeout(() => { trackAutoTrades().catch(() => {}); }, 30000);
    setInterval(() => { trackAutoTrades().catch(e => console.error('[Auto] track:', e.message)); }, TRACK_CYCLE_MS);
    setInterval(() => { try { autoPaperSync(); } catch (e) {} autoTick().catch(e => console.error('[Auto] tick:', e.message)); }, 60 * 1000);
    await loadUsUniverse();
    setInterval(() => { loadUsUniverse().catch(() => {}); }, 24 * 3600 * 1000);
    setTimeout(() => { scanSignalsChunk().catch(e => console.error('[Signals] first scan:', e.message)); }, 8000);
    setInterval(() => { scanSignalsChunk().catch(e => console.error('[Signals] cycle:', e.message)); }, SIG_CYCLE_MS);
    // Stop/target watcher for every published entry — every minute, independent of the (slower) scan rotation.
    setTimeout(() => { trackOpenSignals().catch(() => {}); }, 20000);
    setInterval(() => { trackOpenSignals().catch(e => console.error('[Track] cycle:', e.message)); }, TRACK_CYCLE_MS);
    console.log('[NexTrade] ✓ Signal scanner scheduled every', Math.round(SIG_CYCLE_MS / 60000), 'min · universe', scanUniverse().length, 'symbols');
  }
}

// ── AUTH MIDDLEWARE ───────────────────────────────────────────────
// The token proves WHO the user is; the role is re-read from the database (cached 60 s), so a demoted or deleted account
// loses its access within a minute instead of keeping it for the 30 days the token lives. A database hiccup falls back to the token.
const _liveUser = new Map();   // id -> { ts, exists, role }
async function liveUser(id) {
  const now = Date.now(), c = _liveUser.get(id);
  if (c && now - c.ts < 60000) return c;
  let rec;
  try {
    const u = await getUserById(id);
    rec = { ts: now, exists: !!u, role: u ? u.role : null, ok: true };
  } catch (e) { rec = { ts: now - 50000, exists: true, role: null, ok: false }; }   // retry soon
  _liveUser.set(id, rec);
  if (_liveUser.size > 2000) _liveUser.delete(_liveUser.keys().next().value);
  return rec;
}
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token  = header.replace('Bearer ', '').trim();
  if (!token) return res.status(401).json({ error: 'לא מחובר' });
  let payload;
  try { payload = jwt.verify(token, JWT_SECRET); }
  catch(e) { return res.status(401).json({ error: 'טוקן לא תקין' }); }
  liveUser(payload.id).then(function (lu) {
    if (lu.ok && !lu.exists) return res.status(401).json({ error: 'החשבון אינו קיים' });
    req.user = payload;
    if (lu.ok && lu.role) req.user = Object.assign({}, payload, { role: lu.role });
    next();
  }).catch(function () { req.user = payload; next(); });
}
function requireAdmin(req, res, next) {
  requireAuth(req, res, function() {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'הרשאות אדמין נדרשות' });
    next();
  });
}

// ── AUTH ROUTES ───────────────────────────────────────────────────

// ── LOGIN / REGISTER THROTTLING ───────────────────────────────────
// In-memory (per server process). 10 failed logins per 15 minutes per IP and per account, then 429 until the window ends.
const _authFails = new Map();   // key -> { n, first }
const AUTH_WINDOW_MS = 15 * 60 * 1000, AUTH_MAX_FAILS = 10;
function authBlocked(key) {
  const r = _authFails.get(key), now = Date.now();
  if (!r) return false;
  if (now - r.first > AUTH_WINDOW_MS) { _authFails.delete(key); return false; }
  return r.n >= AUTH_MAX_FAILS;
}
function authFail(key) {
  const now = Date.now(), r = _authFails.get(key);
  if (!r || now - r.first > AUTH_WINDOW_MS) _authFails.set(key, { n: 1, first: now });
  else r.n++;
  if (_authFails.size > 20000) { for (const k of Array.from(_authFails.keys())) { if (now - _authFails.get(k).first > AUTH_WINDOW_MS) _authFails.delete(k); } }
}
const _regRate = new Map();     // ip -> { n, first }   (5 sign-ups per hour per IP)
function regLimited(ip) {
  const now = Date.now(), r = _regRate.get(ip);
  if (!r || now - r.first > 3600e3) { _regRate.set(ip, { n: 1, first: now }); return false; }
  return ++r.n > 5;
}
// Usernames are shown inside the admin panel: letters (any language), digits, space, . _ - only.
const USERNAME_RE = /^[\p{L}\p{N} ._\-]{2,40}$/u;
const EMAIL_RE = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,255}$/;

// Register
app.post('/api/register', async (req, res) => {
  const { username, email, password } = req.body || {};
  if (typeof username !== 'string' || typeof email !== 'string' || typeof password !== 'string' || !username || !email || !password) {
    return res.status(400).json({ error: 'נא למלא שם משתמש, אימייל וסיסמה' });
  }
  if (!USERNAME_RE.test(username.trim())) return res.status(400).json({ error: 'שם משתמש: 2–40 תווים, אותיות, ספרות, רווח, נקודה, מקף או קו תחתון בלבד' });
  if (!EMAIL_RE.test(email.trim()) || email.length > 254) return res.status(400).json({ error: 'כתובת האימייל אינה תקינה' });
  if (password.length < 6) return res.status(400).json({ error: 'סיסמה חייבת להכיל לפחות 6 תווים' });
  if (password.length > 200) return res.status(400).json({ error: 'הסיסמה ארוכה מדי' });
  if (regLimited(req.ip)) return res.status(429).json({ error: 'יותר מדי הרשמות מהכתובת הזו. נסה שוב מאוחר יותר' });
  try {
    const total = await countUsers();
    if (total >= MAX_USERS) return res.status(400).json({ error: 'מקסימום ' + MAX_USERS + ' משתמשים הושג' });
    if (await findByUsername(username.trim())) return res.status(400).json({ error: 'שם המשתמש כבר תפוס' });
    if (await findByEmail(email.trim()))    return res.status(400).json({ error: 'האימייל כבר רשום' });
    const hash = await bcrypt.hash(password, 12);
    // The first user becomes admin only when no ADMIN_USER is configured (otherwise the admin is seeded from the env vars).
    const role = (total === 0 && !process.env.ADMIN_USER) ? 'admin' : 'user';
    const newUser = await createUser({ username: username.trim(), email: email.trim(), hash, role });
    // Grant every new user a one-time 7-day premium trial.
    if (role !== 'admin') { await startTrialForUser(newUser.id); }
    console.log('[NexTrade] ✓ Registered id:', newUser.id, 'role:', role, '| Total:', total + 1);
    res.json({ ok: true, message: role === 'admin' ? 'נרשמת כמנהל מערכת' : 'נרשמת בהצלחה' });
  } catch(e) {
    console.error('[NexTrade] ✗ Register error:', e.message);
    res.status(500).json({ error: 'שגיאת שרת בעת ההרשמה' });
  }
});

// Login
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) return res.status(400).json({ error: 'נא למלא שם משתמש וסיסמה' });
  if (username.length > 254 || password.length > 200) return res.status(400).json({ error: 'שם משתמש או סיסמה שגויים' });
  const kIp = 'ip:' + req.ip, kUser = 'u:' + username.trim().toLowerCase();
  if (authBlocked(kIp) || authBlocked(kUser)) return res.status(429).json({ error: 'יותר מדי ניסיונות כושלים. נסה שוב בעוד 15 דקות' });
  try {
    const user = await findByUsernameOrEmail(username.trim());
    // one identical answer for "no such user" and "wrong password" (no account enumeration); a hash is always compared so timing is similar
    const ok = await bcrypt.compare(password, user ? user.hash : '$2a$12$C6UzMDM.H6dfI/f/IKcEeO5y7qZtwVDQp3rT1x0Zr0S1YQkR7Zk9G');
    if (!user || !ok) {
      authFail(kIp); authFail(kUser);
      return res.status(401).json({ error: 'שם משתמש או סיסמה שגויים' });
    }
    _authFails.delete(kUser);
    const token = jwt.sign({ id: user.id, username: user.username, role: user.role }, JWT_SECRET, { expiresIn: '30d' });
    console.log('[NexTrade] ✓ Login success id:', user.id, 'role:', user.role);
    res.json(Object.assign({ token, username: user.username, role: user.role, mode: user.mode || null }, planPayload(user)));
  } catch(e) {
    console.error('[NexTrade] ✗ Login error:', e.message);
    res.status(500).json({ error: 'שגיאת שרת בעת ההתחברות' });
  }
});

// Me
app.get('/api/me', requireAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  let mode = null, planInfo = {};
  try { const u = await getUserById(req.user.id); mode = (u && u.mode) || null; if (u) planInfo = planPayload(u); } catch (e) {}
  res.json(Object.assign({ username: req.user.username, role: req.user.role, mode: mode }, planInfo));
});

// Save onboarding preferences (usage mode + email opt-in) for the logged-in user.
app.patch('/api/me/prefs', requireAuth, async (req, res) => {
  const { mode, emailAlerts } = req.body || {};
  try {
    const user = await updateUserPrefs(req.user.id, { mode: mode, emailAlerts: emailAlerts });
    if (!user) return res.status(400).json({ error: 'אין העדפות לעדכון' });
    res.json({ ok: true, mode: user.mode, emailAlerts: user.emailAlerts });
  } catch (e) {
    console.error('[NexTrade] PATCH /api/me/prefs error:', e.message);
    res.status(500).json({ error: 'שגיאה בשמירת ההעדפות' });
  }
});

// ── BILLING ROUTES ────────────────────────────────────────────────
// Authoritative plan status for the logged-in user (client mirrors this).
app.get('/api/billing/status', requireAuth, async (req, res) => {
  try {
    const user = await getUserById(req.user.id);
    const info = resolvePlan(user);
    res.setHeader('Cache-Control', 'no-store');
    res.json(planPayload(user));
  } catch (e) {
    console.error('[NexTrade] GET /api/billing/status error:', e.message);
    res.status(500).json({ error: 'שגיאה בבדיקת המנוי' });
  }
});

// Create a hosted Stripe Checkout session and return its URL.
app.post('/api/billing/checkout', requireAuth, async (req, res) => {
  const stripe = getStripe();
  if (!stripe) return res.status(503).json({ error: 'מערכת התשלומים עדיין לא מחוברת' });
  const cycle = (req.body && req.body.cycle) === 'yearly' ? 'yearly' : 'monthly';
  const tier = (req.body && req.body.tier) === 'gold' ? 'gold' : 'premium';
  const price = tier === 'gold'
    ? (cycle === 'yearly' ? STRIPE_PRICE_GOLD_YEARLY : STRIPE_PRICE_GOLD_MONTHLY)
    : (cycle === 'yearly' ? STRIPE_PRICE_YEARLY : STRIPE_PRICE_MONTHLY);
  if (!price) return res.status(503).json({ error: 'מחיר לא הוגדר בשרת' });
  try {
    const user = await getUserById(req.user.id);
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: price, quantity: 1 }],
      client_reference_id: String(req.user.id),
      metadata: { userId: String(req.user.id), tier: tier },
      subscription_data: { metadata: { userId: String(req.user.id), tier: tier } },
      customer_email: (user && user.email) || undefined,
      success_url: BILLING_SUCCESS_URL,
      cancel_url: BILLING_CANCEL_URL,
      allow_promotion_codes: true
    });
    res.json({ url: session.url });
  } catch (e) {
    console.error('[NexTrade] POST /api/billing/checkout error:', e.message);
    res.status(500).json({ error: 'שגיאה ביצירת עמוד התשלום' });
  }
});

// ── SIGNALS ROUTE (plan-enforced delivery) ────────────────────────
// The authoritative signal feed. Admin sees everything in real time; every other user gets at most 10 clear-trend entry
// signals per rolling week (see signalsForPlan). Enforcement lives HERE, on the
// server, so editing localStorage in the browser cannot unlock more.
app.get('/api/signals', requireAuth, async (req, res) => {
  try {
    const user = await getUserById(req.user.id);
    const info = resolvePlan(user);
    // Kick a refresh if the store is stale (wakes a sleeping free-tier instance).
    if (NTScanner && Date.now() - _lastSigScan > SIG_CYCLE_MS) { scanSignalsChunk().catch(() => {}); }
    const payload = signalsForPlan(info.tier, user && user.role === 'admin');
    res.setHeader('Cache-Control', 'private, no-cache');   // revalidate with the ETag → unchanged feed = tiny 304 instead of the full list
    res.json({
      plan: info.plan,
      tier: info.tier,
      limits: limitsFor(info.tier),
      isPremium: info.isPremium,
      total: payload.total,       // how many exist overall (for the upsell count)
      shown: payload.signals.length,
      delayedMs: payload.delayedMs,
      lastScan: _lastSigScan,
      scannerResting: !anyScanOpen(),
      signals: payload.signals
    });
  } catch (e) {
    console.error('[NexTrade] GET /api/signals error:', e.message);
    res.status(500).json({ error: 'שגיאה בטעינת האיתותים' });
  }
});

// ── WATCHLIST ROUTES ──────────────────────────────────────────────
// Read the current user's watchlist (symbols array).
app.get('/api/watchlist', requireAuth, async (req, res) => {
  try {
    const stored = await getWatchlist(req.user.id);
    if (stored === null) return res.status(503).json({ error: 'רשימת המעקב אינה זמינה כרגע' });
    const wl = normWl(stored);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ symbols: wl.symbols, colors: wl.colors, names: wl.names, hasMeta: wl.hasMeta });
  } catch (e) {
    console.error('[NexTrade] GET /api/watchlist error:', e.message);
    res.status(500).json({ error: 'שגיאה בטעינת רשימת המעקב' });
  }
});
// Replace the current user's watchlist. Deleting on one client propagates to all.
app.put('/api/watchlist', requireAuth, async (req, res) => {
  const raw = req.body && req.body.symbols;
  if (!Array.isArray(raw)) return res.status(400).json({ error: 'symbols חייב להיות מערך' });
  // sanitize: unique strings only, reasonable caps
  const seen = {};
  const clean = [];
  for (let i = 0; i < raw.length && clean.length < 500; i++) {
    const s = raw[i];
    if (typeof s === 'string' && s.length > 0 && s.length <= 24 && !seen[s]) { seen[s] = 1; clean.push(s); }
  }
  try {
    const prevRaw = await getWatchlist(req.user.id);
    // a failed read must never turn into a write: it would erase the saved state (including the phone-push subscription)
    if (prevRaw === null) return res.status(503).json({ error: 'המידע אינו זמין כרגע' });
    const prev = normWl(prevRaw);
    const body = req.body || {};
    const cleanMap = (m, maxLen) => {
      const out = {};
      if (m && typeof m === 'object' && !Array.isArray(m)) {
        Object.keys(m).slice(0, 500).forEach(k => {
          if (k.length <= 24 && typeof m[k] === 'string' && m[k].length <= maxLen) out[k] = m[k];
        });
      }
      return out;
    };
    const colors = body.colors !== undefined ? cleanMap(body.colors, 16) : prev.colors;
    const names  = body.names  !== undefined ? cleanMap(body.names, 40)  : prev.names;
    const row = { l: clean, c: colors, n: names };
    if (Object.keys(prev.state).length) row.s = prev.state;
    await setWatchlist(req.user.id, row);
    res.json({ ok: true, count: clean.length });
  } catch (e) {
    console.error('[NexTrade] PUT /api/watchlist error:', e.message);
    res.status(500).json({ error: 'שגיאה בשמירת רשימת המעקב' });
  }
});

// ── SIGNALS-SITE STATE (trades / favorites / alerts) ─────────────
// Per-user, so the signals site and the installed app (and every device) show the same portfolio.
// Each key is { v: value, n: version }. The SERVER owns the version (+1 on every real change), so a device
// with a wrong clock can never hide another device's update. Trades are union-merged by id.
const US_KEYS = {
  trades:   { check: v => Array.isArray(v) && v.length <= 1000 },
  favs:     { check: v => Array.isArray(v) && v.length <= 500 && v.every(x => typeof x === 'string' && x.length <= 24) },
  alerts:   { check: v => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length <= 500 },
  exitseen: { check: v => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length <= 2000 }
};
function usOut(state) {
  const out = {};
  Object.keys(state || {}).forEach(k => { if (US_KEYS[k] && state[k] && state[k].v !== undefined) out[k] = { v: state[k].v, n: state[k].n || 1 }; });
  return out;
}
app.get('/api/userstate', requireAuth, async (req, res) => {
  try {
    const stored = await getWatchlist(req.user.id);
    if (stored === null) return res.status(503).json({ error: 'המידע אינו זמין כרגע' });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, items: usOut(normWl(stored).state) });
  } catch (e) {
    console.error('[NexTrade] GET /api/userstate error:', e.message);
    res.status(500).json({ error: 'שגיאה בטעינת הנתונים' });
  }
});
app.put('/api/userstate', requireAuth, async (req, res) => {
  const items = req.body && req.body.items;
  if (!items || typeof items !== 'object' || Array.isArray(items)) return res.status(400).json({ error: 'items לא תקין' });
  try {
    const raw = await getWatchlist(req.user.id);
    if (raw === null) return res.status(503).json({ error: 'המידע אינו זמין כרגע' });
    const prev = normWl(raw);
    const state = Object.assign({}, prev.state);
    let changed = false;
    Object.keys(items).forEach(k => {
      const it = items[k], def = US_KEYS[k];
      if (!def || !it || typeof it !== 'object' || !def.check(it.v)) return;
      if (JSON.stringify(it.v).length > 400000) return;
      const old = state[k];
      let val = it.v;
      if (k === 'trades' && old && Array.isArray(old.v)) {
        // never lose a trade added or closed on another device: union by id, a closed copy wins
        const by = {};
        old.v.forEach(t => { if (t && t.id) by[t.id] = t; });
        it.v.forEach(t => { if (t && t.id && (!by[t.id] || t.status === 'closed' || by[t.id].status !== 'closed')) by[t.id] = t; });
        val = Object.keys(by).map(id => by[id]).sort((a, b) => (b.openTs || 0) - (a.openTs || 0)).slice(0, 1000);
      }
      if (old && JSON.stringify(old.v) === JSON.stringify(val)) return;   // nothing new
      state[k] = { v: val, n: ((old && old.n) || 1) + (old ? 1 : 0), t: Date.now() };
      changed = true;
    });
    if (changed) {
      const row = prev.hasMeta
        ? { l: prev.symbols, c: prev.colors, n: prev.names, s: state }
        : { l: prev.symbols, s: state, nm: 1 };
      await setWatchlist(req.user.id, row);
    }
    res.json({ ok: true, items: usOut(state) });
  } catch (e) {
    console.error('[NexTrade] PUT /api/userstate error:', e.message);
    res.status(500).json({ error: 'שגיאה בשמירת הנתונים' });
  }
});

// ── WEB PUSH (phone notifications for every new entry signal) ─────
// Keys: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY env vars when set; otherwise generated once and kept in Supabase
// (signals table, row "__vapid__", ts 0 so it is never loaded as a signal) so subscriptions survive restarts.
// Subscriptions live in the user's own state row (key "_push"), never exposed through /api/userstate.
let webpush = null;
try { webpush = require('web-push'); } catch (e) { console.warn('[Push] web-push not installed — push disabled'); }
let _pushReady = false, _vapidPub = null;
const _pushSubs = new Map();        // userId -> [{ endpoint, keys:{p256dh,auth}, ts }]
const _pushedAt = {};               // sym|dir -> ts of the last push (no repeats within 12 h)
let _pushOnlyAfter = 0;

const VAPID_FILE = path.join(__dirname, 'vapid.json');
async function loadVapid() {
  if (supabase) {
    const { data, error } = await supabase.from('signals').select('payload').eq('key', '__vapid__').maybeSingle();
    // a read error must not look like "nothing saved": new keys would replace the saved ones and silently kill every subscription
    if (error) throw new Error('VAPID read failed: ' + error.message);
    if (data && data.payload && data.payload.pub && data.payload.priv) return data.payload;
    return null;
  }
  try { return JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')); } catch (e) { return null; }
}
async function saveVapid(v) {
  if (supabase) {
    const { error } = await supabase.from('signals').upsert({ key: '__vapid__', ts: 0, sym: '__vapid__', payload: { key: '__vapid__', pub: v.pub, priv: v.priv } }, { onConflict: 'key' });
    if (error) console.error('[Push] could not persist VAPID keys (' + error.message + ') — set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY env vars');
    return;
  }
  try { fs.writeFileSync(VAPID_FILE, JSON.stringify(v)); } catch (e) {}
}
async function loadPushSubs() {
  let rows = [];
  if (supabase) {
    const { data, error } = await supabase.from('watchlists').select('user_id, symbols');
    if (error) { console.error('[Push] load subs error:', error.message); throw new Error('subscribers load failed'); }
    rows = (data || []).map(r => ({ id: r.user_id, v: r.symbols }));
  } else {
    const map = loadWlMem();
    rows = Object.keys(map).map(id => ({ id: id, v: map[id] }));
  }
  rows.forEach(r => {
    const st = normWl(r.v).state;
    if (st._push && Array.isArray(st._push.v) && st._push.v.length) _pushSubs.set(String(r.id), st._push.v);
  });
  console.log('[Push] subscribers loaded:', _pushSubs.size);
}
async function initPush(attempt) {
  if (!webpush) return;
  attempt = attempt || 1;
  try {
    let pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
    if (!pub || !priv) {
      const saved = await loadVapid();
      if (saved) { pub = saved.pub; priv = saved.priv; }
      else { const k = webpush.generateVAPIDKeys(); pub = k.publicKey; priv = k.privateKey; await saveVapid({ pub: pub, priv: priv }); console.log('[Push] generated new VAPID keys'); }
    }
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || ('mailto:' + (process.env.ADMIN_EMAIL || 'admin@getnexttrade.com')), pub, priv);
    _vapidPub = pub; _pushReady = true;
    _pushOnlyAfter = Date.now() + 60 * 1000;
    await loadPushSubs();
    console.log('[NexTrade] ✓ Web push ready');
  } catch (e) {
    console.error('[Push] init failed (attempt ' + attempt + '):', e.message);
    if (attempt < 6) setTimeout(() => { initPush(attempt + 1).catch(() => {}); }, 15000 * attempt);
  }
}
// Persist one user's subscription list in their state row and mirror it in memory.
async function setUserPushSubs(userId, fn) {
  const raw = await getWatchlist(userId);
  if (raw === null) throw new Error('state unavailable');
  const prev = normWl(raw);
  const state = Object.assign({}, prev.state);
  const cur = (state._push && Array.isArray(state._push.v)) ? state._push.v.slice() : [];
  const next = fn(cur);
  state._push = { v: next, n: ((state._push && state._push.n) || 0) + 1, t: Date.now() };
  const row = prev.hasMeta ? { l: prev.symbols, c: prev.colors, n: prev.names, s: state } : { l: prev.symbols, s: state, nm: 1 };
  await setWatchlist(userId, row);
  if (next.length) _pushSubs.set(String(userId), next); else _pushSubs.delete(String(userId));
  return next;
}
function validSub(s) {
  return s && typeof s === 'object' && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length <= 800 &&
    s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string' && s.keys.p256dh.length <= 200 && s.keys.auth.length <= 100;
}
app.get('/api/push/key', requireAuth, (req, res) => {
  if (!_pushReady) return res.status(503).json({ error: 'התראות פוש אינן זמינות כרגע' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ key: _vapidPub });
});
app.post('/api/push/subscribe', requireAuth, async (req, res) => {
  const sub = req.body && req.body.subscription;
  if (!_pushReady) return res.status(503).json({ error: 'התראות פוש אינן זמינות כרגע' });
  if (!validSub(sub)) return res.status(400).json({ error: 'מנוי לא תקין' });
  try {
    const clean = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, ts: Date.now() };
    // one browser belongs to one account: drop this endpoint from any other user first
    for (const [uid, list] of Array.from(_pushSubs.entries())) {
      if (String(uid) !== String(req.user.id) && list.some(s => s.endpoint === clean.endpoint)) {
        await setUserPushSubs(uid, cur => cur.filter(s => s.endpoint !== clean.endpoint)).catch(() => {});
      }
    }
    await setUserPushSubs(req.user.id, cur => cur.filter(s => s.endpoint !== clean.endpoint).concat([clean]).slice(-5));
    res.json({ ok: true });
  } catch (e) {
    console.error('[Push] subscribe error:', e.message);
    res.status(500).json({ error: 'שגיאה בהפעלת ההתראות' });
  }
});
app.post('/api/push/unsubscribe', requireAuth, async (req, res) => {
  const ep = req.body && req.body.endpoint;
  if (typeof ep !== 'string') return res.status(400).json({ error: 'endpoint חסר' });
  try {
    await setUserPushSubs(req.user.id, cur => cur.filter(s => s.endpoint !== ep));
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'שגיאה בכיבוי ההתראות' }); }
});
app.post('/api/push/test', requireAuth, async (req, res) => {
  if (!_pushReady) return res.status(503).json({ error: 'התראות פוש אינן זמינות כרגע' });
  const list = _pushSubs.get(String(req.user.id)) || [];
  if (!list.length) return res.status(404).json({ error: 'אין מכשיר רשום להתראות' });
  const n = await pushToSubs(req.user.id, list, { title: 'NexTrade · בדיקה', body: '✅ התראות פוש פועלות — כך תיראה הודעה על איתות כניסה חדש', tag: 'nt-test' });
  res.json({ ok: n > 0, sent: n });
});
// Send one payload to every device of a user; dead subscriptions (404/410) are removed. Returns how many were sent.
async function pushToSubs(userId, list, payload) {
  let sent = 0;
  const body = JSON.stringify(payload);
  for (const sub of list) {
    try {
      await webpush.sendNotification(sub, body, { TTL: 6 * 3600, urgency: 'high' });
      sent++;
    } catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) {
        await setUserPushSubs(userId, cur => cur.filter(s => s.endpoint !== sub.endpoint)).catch(() => {});
      } else console.error('[Push] send failed:', e && (e.statusCode || e.message));
    }
  }
  return sent;
}
async function pushNewEntry(sig) {
  if (!_pushReady || !sig || Date.now() < _pushOnlyAfter || !_pushSubs.size) return;
  const dk = sig.sym + '|' + sig.direction;
  if (_pushedAt[dk] && Date.now() - _pushedAt[dk] < 12 * 3600e3) return;
  _pushedAt[dk] = Date.now();
  const fmtN = (x) => (x == null ? '' : String(Math.round(x * 100) / 100));
  const disp = sig.sym === 'TA35.TA' ? 'ת״א 35' : sig.sym.replace('.TA', '');
  const payload = {
    title: 'NexTrade · איתות כניסה',
    body: (sig.direction === 'short' ? '🔴 שורט ' : '🟢 לונג ') + disp + ' — כניסה ' + (sig.curr || '') + fmtN(sig.entry) +
          ' · סטופ ' + (sig.curr || '') + fmtN(sig.stop) + ' · יעד ' + (sig.curr || '') + fmtN(sig.target) + (sig.rr ? ' (1:' + sig.rr + ')' : ''),
    tag: 'sig_' + dk,
    url: '/index.html?from=home&tab=signals'
  };
  const visible = {};   // audience ('admin' | 'user') -> Set of signal keys that audience may see right now
  for (const [uid, list] of Array.from(_pushSubs.entries())) {
    try {
      const user = await getUserById(uid);
      if (!user) { _pushSubs.delete(uid); continue; }
      const audience = user.role === 'admin' ? 'admin' : 'user';
      if (!visible[audience]) visible[audience] = new Set(signalsForPlan('premium', audience === 'admin').signals.map(s => s.key));
      if (!visible[audience].has(sig.key)) continue;
      await pushToSubs(uid, list, payload);
    } catch (e) { console.error('[Push] user send error:', e.message); }
  }
  console.log('[Push] new entry', dk, '→ subscribers:', _pushSubs.size);
}

// ── ADMIN ROUTES ──────────────────────────────────────────────────

// List all users
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const users = (await getAllUsers()).map(u => ({
      id: u.id, username: u.username, email: u.email,
      role: u.role, createdAt: u.createdAt, mode: u.mode, emailAlerts: u.emailAlerts
    }));
    console.log('[NexTrade] GET /api/admin/users — returning', users.length, 'users');
    res.json({ count: users.length, max: MAX_USERS, users });
  } catch(e) {
    console.error('[NexTrade] ✗ List users error:', e.message);
    res.status(500).json({ error: 'שגיאת שרת' });
  }
});

// Delete user
app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const targetId = req.params.id;
  if (!/^\d{1,18}$/.test(String(targetId))) return res.status(400).json({ error: 'מזהה משתמש לא תקין' });
  try {
    const deleted = await deleteUserById(targetId);
    if (!deleted) {
      console.log('[NexTrade] ✗ User not found for delete, id:', targetId);
      return res.status(404).json({ error: 'משתמש לא נמצא' });
    }
    console.log('[NexTrade] ✓ Deleted user id:', targetId);
    res.json({ ok: true });
  } catch(e) {
    console.error('[NexTrade] ✗ Delete user error:', e.message, e.details || '', e.hint || '');
    // Admin-only route: return the real DB reason so the cause is visible in the UI.
    res.status(500).json({ error: 'שגיאת שרת במחיקה: ' + (e.message || 'לא ידועה') });
  }
});

// Change role
app.patch('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const targetId = req.params.id;
  console.log('[NexTrade] PATCH /api/admin/users/' + targetId, '— role:', req.body.role);
  if (!['admin','user'].includes(req.body.role)) return res.status(400).json({ error: 'תפקיד לא תקין' });
  try {
    const user = await updateUserRole(targetId, req.body.role);
    if (!user) {
      console.log('[NexTrade] ✗ User not found for role change, id:', targetId);
      return res.status(404).json({ error: 'משתמש לא נמצא' });
    }
    console.log('[NexTrade] ✓ Changed role:', user.username, '→', req.body.role);
    res.json({ ok: true });
  } catch(e) {
    console.error('[NexTrade] ✗ Role change error:', e.message);
    res.status(500).json({ error: 'שגיאת שרת' });
  }
});

// How many users would receive the weekly-signals email + whether SMTP is configured.
app.get('/api/admin/signal-subscribers', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const subs = await getSignalSubscribers();
    res.json({ count: subs.length, mailReady: !!getMailer() });
  } catch (e) {
    console.error('[NexTrade] signal-subscribers error:', e.message);
    res.status(500).json({ error: 'שגיאת שרת' });
  }
});

// Send the weekly-signals email to all subscribers.
// Body: { subject?, intro?, signals:[{sym,name,changePct,dir,about}], qa:[{q,a}], test? }
app.post('/api/admin/send-signals', requireAdmin, async (req, res) => {
  const mailer = getMailer();
  if (!mailer) {
    return res.status(503).json({ error: 'שירות המייל לא מוגדר. יש להגדיר SMTP_HOST / SMTP_USER / SMTP_PASS בשרת.' });
  }
  const body = req.body || {};
  const signals = Array.isArray(body.signals) ? body.signals : [];
  if (!signals.length) return res.status(400).json({ error: 'יש להוסיף לפחות איתות אחד' });

  const mail = buildSignalsEmail(body);

  try {
    // Test mode: send only to the admin's own email.
    if (body.test) {
      const admin = await findByUsername(req.user.username);
      const to = admin && admin.email;
      if (!to) return res.status(400).json({ error: 'לא נמצאה כתובת מייל למנהל' });
      // Verify the SMTP connection first so we return a clear error (auth/host) fast
      // instead of appearing to hang.
      try {
        await mailer.verify();
      } catch (ve) {
        console.error('[NexTrade] SMTP verify failed:', ve.message);
        return res.status(502).json({ error: 'החיבור לשרת המייל נכשל: ' + ve.message + ' — בדוק SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS.' });
      }
      await mailer.sendMail({ from: MAIL_FROM, to: to, subject: '[בדיקה] ' + mail.subject, html: mail.html, text: mail.text });
      return res.json({ ok: true, test: true, sent: 1, to: to });
    }

    const subs = await getSignalSubscribers();
    if (!subs.length) return res.json({ ok: true, sent: 0, message: 'אין נמענים רשומים לאיתותים' });

    let sent = 0;
    const failed = [];
    // Send sequentially to stay within SMTP rate limits.
    for (const u of subs) {
      try {
        await mailer.sendMail({ from: MAIL_FROM, to: u.email, subject: mail.subject, html: mail.html, text: mail.text });
        sent++;
      } catch (err) {
        console.error('[NexTrade] send-signals mail fail to', u.email, '-', err.message);
        failed.push(u.email);
      }
    }
    console.log('[NexTrade] ✓ Weekly signals sent:', sent, '/', subs.length);
    res.json({ ok: true, sent: sent, total: subs.length, failed: failed });
  } catch (e) {
    console.error('[NexTrade] send-signals error:', e.message);
    res.status(500).json({ error: 'שגיאה בשליחת המיילים: ' + e.message });
  }
});

// ── SCANNER CACHE ─────────────────────────────────────────────────
// Holds last scan result so all users share it (1 API call per scan cycle)
let scannerCache = { ts: 0, data: [] };
const SCAN_TTL   = 5 * 60 * 1000; // 5 minutes

async function fetchJSON(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch(e) { reject(e); } });
    }).on('error', reject).setTimeout(12000, function() { this.destroy(); reject(new Error('timeout')); });
  });
}

async function runScan(symbols) {
  if (!TD_KEY) return scannerCache.data;
  if (Date.now() - scannerCache.ts < SCAN_TTL && scannerCache.data.length) {
    return scannerCache.data;
  }
  // Batch request — TwelveData accepts comma-separated symbols
  const batch = symbols.slice(0, 50).join(',');
  const url   = `${TD_ORIGIN}/quote?symbol=${encodeURIComponent(batch)}&apikey=${TD_KEY}`;
  try {
    const raw = await fetchJSON(url);
    // raw is either { SYM: {…} } (multiple) or { …single… }
    const entries = Array.isArray(raw) ? raw
      : typeof raw === 'object' && raw.symbol ? [raw]
      : Object.values(raw);
    scannerCache = {
      ts:   Date.now(),
      data: entries.filter(e => e && e.symbol && e.close).map(e => ({
        sym:       e.symbol,
        name:      e.name || e.symbol,
        price:     parseFloat(e.close)     || 0,
        change:    parseFloat(e.change)    || 0,
        changePct: parseFloat(e.percent_change) || 0,
        volume:    parseInt(e.volume)      || 0,
        high:      parseFloat(e.high)      || 0,
        low:       parseFloat(e.low)       || 0,
      }))
    };
    return scannerCache.data;
  } catch(e) {
    console.error('[scan error]', e.message);
    return scannerCache.data; // return stale data on error
  }
}

// ── SERVER-SIDE SIGNAL SCANNER (real paywall enforcement) ─────────────────────
// Runs Yosi's SMA30 method ON THE SERVER so signal DELIVERY can be gated by plan.
// Produces the same signal objects the browser used to store in `ib_alerts2`;
// the feed now reads these via the plan-gated GET /api/signals endpoint.
let NTScanner = null, SYMS = null;
try {
  NTScanner = require(path.join(__dirname, '..', 'scanner-engine.js'));
  SYMS = require(path.join(__dirname, '..', 'scanner-symbols.js'));
  console.log('[NexTrade] ✓ Signal scanner engine loaded');
} catch (e) {
  console.error('[NexTrade] ⚠ Could not load scanner engine — server signals disabled:', e.message);
}

// Which universe to scan on the server: TASE + the two indices + ALL US common stocks.
// The US list is downloaded from NASDAQ Trader (official symbol directory, ~5,500 common
// stocks after removing ETFs / warrants / units / preferreds / test issues) at startup and
// refreshed daily. If the download fails, the static list in scanner-symbols.js is used.
// Set SCAN_UNIVERSE=tase to restrict to Tel Aviv only.
let _usLive = null;            // { ts, list }
let _universeCache = null;
function rebuildUniverse() {
  if (!SYMS) { _universeCache = []; return; }
  const base = SYMS.TASE_SYMBOLS.concat(SYMS.COMMODITIES_SYMBOLS || []);
  if ((process.env.SCAN_UNIVERSE || 'all') === 'tase') { _universeCache = base; return; }
  const us = ((_usLive && _usLive.list.length > 3000) ? _usLive.list : SYMS.US_SYMBOLS).concat(SYMS.US_DUAL_LISTED || []);
  _universeCache = Array.from(new Set(base.concat(us)));
}
function scanUniverse() {
  if (!_universeCache) rebuildUniverse();
  return _universeCache;
}
function parseSymDir(text, kind) {
  const out = [];
  const bad = /warrant|\brights?\b|\bunits?\b|preferred|\bnotes?\b|depositary|debenture|subordinated|\d+(\.\d+)?\s?%|acquisition corp/i;
  String(text || '').split(/\r?\n/).forEach((line, i) => {
    if (i === 0 || !line || line.indexOf('|') === -1 || line.startsWith('File Creation')) return;
    const c = line.split('|');
    let sym = c[0], name = c[1] || '', etf, test;
    if (kind === 'nasdaq') { test = c[3]; etf = c[6]; if (c[4] && c[4] !== 'N') return; }
    else { etf = c[4]; test = c[6]; }
    if (etf === 'Y' || test === 'Y' || bad.test(name)) return;
    sym = String(sym || '').trim().toUpperCase().replace('.', '-');   // BRK.B → BRK-B (Yahoo)
    if (!/^[A-Z]{1,5}(-[A-Z])?$/.test(sym)) return;
    out.push(sym);
  });
  return out;
}
async function loadUsUniverse() {
  try {
    const hdr = { 'User-Agent': 'Mozilla/5.0 NexTrade' };
    const [a, b] = await Promise.all([
      httpsGetRaw('www.nasdaqtrader.com', '/dynamic/SymDir/nasdaqlisted.txt', hdr, 25000),
      httpsGetRaw('www.nasdaqtrader.com', '/dynamic/SymDir/otherlisted.txt', hdr, 25000)
    ]);
    if (a.status !== 200 || b.status !== 200) throw new Error('HTTP ' + a.status + '/' + b.status);
    const list = Array.from(new Set(parseSymDir(a.body, 'nasdaq').concat(parseSymDir(b.body, 'other'))));
    if (list.length < 3000) throw new Error('suspiciously small list: ' + list.length);
    _usLive = { ts: Date.now(), list: list };
    rebuildUniverse();
    console.log('[Signals] US universe loaded from NASDAQ Trader:', list.length, 'stocks · total universe', _universeCache.length);
  } catch (e) {
    console.error('[Signals] US universe download failed (' + e.message + ') — using static list of', SYMS ? SYMS.US_SYMBOLS.length : 0);
    rebuildUniverse();
  }
}
// Symbols that failed the liquidity / data rules are skipped for a few days (their
// turnover barely changes), so the scan time goes to symbols that can actually signal.
const ILLIQUID_RECHECK_MS = parseFloat(process.env.ILLIQUID_RECHECK_HOURS || '72') * 3600 * 1000;
const _illiquidUntil = new Map();
function markSkip(sym) { _illiquidUntil.set(sym, Date.now() + ILLIQUID_RECHECK_MS); }
const INDEX_SYMS = ['^GSPC', 'TA35.TA'];
function isIndexSym(sym) { return INDEX_SYMS.indexOf(sym) !== -1; }

// ---- liquidity rules ----
// Only tradable names are scanned: average daily turnover over the last ~3 months must be
// at least 1M ₪ on TASE and $2M on US. Indices are exempt (and shown without turnover).
// TASE shorts on individual stocks are never signalled.
const MIN_TURNOVER_TASE = parseFloat(process.env.MIN_TURNOVER_TASE || '1000000');
const MIN_TURNOVER_US   = parseFloat(process.env.MIN_TURNOVER_US   || '10000000');   // $10M/day: thinner stocks (e.g. BATRA ~$2.8M) never get a signal
function minTurnoverFor(sym) { return sym.endsWith('.TA') ? MIN_TURNOVER_TASE : MIN_TURNOVER_US; }
function isTaseStock(sym) { return sym.endsWith('.TA') && !isIndexSym(sym); }
// No shorts on anything listed in Tel Aviv — stocks AND the TA-35 index.
function noShortSym(sym) { return /\.TA$/i.test(sym || ''); }
// A breakout/breakdown "plan" is shown only once the 5th weekly candle is forming (4 completed closes beyond the level)
// or later; pullback plans have no candle count. Earlier stages would sit on the board for weeks.
function planDue(p) {
  if (!p || p.kind === 'pullback') return true;
  return p.stage === 'await_retest' || p.stage === 'await_reversal' || p.stage === 'entry' || (p.stage === 'holding' && (p.closes || 0) >= (p.needed || 5) - 1);
}
// Yahoo quotes TASE stocks in agorot (currency ILA) — divide by 100 to get ₪ turnover.
function currencyDivisor(sym, currency) { return (sym.endsWith('.TA') && currency !== 'ILS') ? 100 : 1; }
// bars: weekly (daysPerBar=5) or daily (1). Averages the last `count` COMPLETE bars
// (the newest, possibly still-forming bar is excluded when there are enough).
function turnoverStats(sym, bars, currency, daysPerBar, count) {
  if (!bars || !bars.length) return null;
  const div = currencyDivisor(sym, currency);
  const src = bars.length > count + 1 ? bars.slice(-(count + 1), -1) : bars.slice(-count);
  let t = 0, v = 0, n = 0;
  src.forEach(b => {
    if (b.volume == null || b.close == null) return;
    t += (b.volume * b.close) / div; v += b.volume; n++;
  });
  if (!n) return null;
  const days = n * daysPerBar;
  return { avgTurnover: t / days, avgVolume: v / days, bars: n };
}

const SIG_CHUNK      = parseInt(process.env.SCAN_CHUNK || '60', 10);   // symbols per cycle
const SIG_CONCURRENCY= parseInt(process.env.SCAN_CONCURRENCY || '6', 10);
const SIG_CYCLE_MS   = parseInt(process.env.SCAN_CYCLE_MS || String(5 * 60 * 1000), 10);
const SIG_MAX_AGE_MS = parseInt(process.env.SIGNAL_MAX_AGE_MS || String(7 * 24 * 3600 * 1000), 10);
// An un-tracked signal the scanner has not re-confirmed for this long is dropped (the weekend rest is covered).
const SIG_STALE_MS = parseInt(process.env.SIGNAL_STALE_MS || String(80 * 3600 * 1000), 10);
const MAX_PLAN_SIGNALS = parseInt(process.env.MAX_PLAN_SIGNALS || '40', 10);   // cap on "forming setup" cards
let _planCapLog = 0;
// A forming-setup ("plan") card is STICKY: one rescan that no longer qualifies (a normal swing of the still-forming weekly
// candle) does not remove it. It goes only when it has failed to qualify in >= PLAN_MISS_MIN rescans spread over
// >= PLAN_GRACE_MS, or at once when it is truly irrelevant (stop level broken, earnings blackout, entry published...).
const PLAN_GRACE_MS = parseInt(process.env.PLAN_GRACE_MS || String(90 * 60 * 1000), 10);
const PLAN_MISS_MIN = parseInt(process.env.PLAN_MISS_MIN || '3', 10);
// A published ENTRY signal keeps being tracked (its stop/target are watched every minute) until it exits or this age.
const TRACK_MAX_AGE_MS = parseInt(process.env.TRACK_MAX_AGE_MS || String(30 * 24 * 3600 * 1000), 10);
const EXIT_KEEP_MS = 3 * 24 * 3600 * 1000;   // how long an exited (stop/target) signal stays visible
const TRACK_CYCLE_MS = parseInt(process.env.TRACK_CYCLE_MS || String(60 * 1000), 10);
const isTrackedOpen = (o) => !!(o && o.tracked && !o.exit);
// No entry alerts from 7 days before earnings through earnings day (no open positions into a report).
const EARN_BLACKOUT_DAYS = parseInt(process.env.EARN_BLACKOUT_DAYS || '7', 10);
function daysUntilISO(iso) {
  if (!iso) return null;
  const d = new Date(iso + 'T00:00:00Z');
  if (isNaN(d.getTime())) return null;
  const t = new Date();
  return Math.round((d.getTime() - Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate())) / 86400000);
}
function inEarnBlackout(iso) {
  const dd = daysUntilISO(iso);
  return dd != null && dd >= 0 && dd <= EARN_BLACKOUT_DAYS;
}

let _sigStore   = [];   // authoritative signals, newest-first
let _sigByKey   = {};   // key -> signal (dedupe one per symbol/day)
const _sigDismissed = new Set();   // keys an admin deleted — scanner must not recreate them
let _scanOffset = 0;    // rotates through the universe across cycles
let _scanBusy   = false;
let _lastSigScan= 0;

function barsFromYahoo(json) {
  const r = json && json.chart && json.chart.result && json.chart.result[0];
  if (!r || !r.timestamp || !r.indicators || !r.indicators.quote || !r.indicators.quote[0]) return [];
  const ts = r.timestamp, q = r.indicators.quote[0], out = [];
  for (let i = 0; i < ts.length; i++) {
    if (q.open[i] == null || q.close[i] == null) continue;
    const d = new Date(ts[i] * 1000);
    const time = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
    out.push({ time: time, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] || 0 });
  }
  // weekly series: fold Yahoo's extra "today" bar back into the current week (see mergeSplitBars)
  if (NTScanner && out.length > 10) {
    const gaps = [];
    for (let i = out.length - 10; i < out.length; i++) gaps.push(Date.parse(out[i].time) - Date.parse(out[i - 1].time));
    gaps.sort((a, b) => a - b);
    if (gaps[5] / 86400000 >= 6) return NTScanner.mergeSplitBars(out, 5);
  }
  return out;
}

const SETUP_HE = {
  pullback: 'חזרה לתמיכה', breakout_retest: 'פריצה + ריטסט',
  breakdown_retest: 'שבירה + ריטסט', range_breakout: 'פריצת Range',
  sma30_reclaim: 'החזרת SMA30', sma30_rejection: 'דחייה מ-SMA30'
};

// Build the stored signal object from an analyze() result (mirrors main.js).
function buildSignalObject(sym, a, liq) {
  const isTASE = sym.endsWith('.TA');
  const curr = isIndexSym(sym) ? '' : (isTASE ? '₪' : '$');
  const isShort = a.direction === 'short';
  const trendType = a.trend === 'up' ? 'עלייה' : (a.trend === 'down' ? 'ירידה' : 'דישדוש');
  const now = new Date();
  const key = (isShort ? 'sell_' : 'buy_') + sym + '_' + now.toDateString();
  const planOnly = a.entry == null && !!a.plan;
  const pe = planOnly ? a.plan.entry : a.entry;
  const ps = planOnly ? a.plan.stop : a.stop;
  const pt = planOnly ? a.plan.target : a.target;
  const prr = planOnly ? a.plan.rr : a.rr;
  const statusWord = planOnly ? 'תכנית — לא להיכנס עדיין' : (a.status === 'entry' ? 'כניסה' : 'מתקרב');
  const setupTxt = SETUP_HE[a.setup] || a.setup || '';
  const fmtN = (x) => (x == null ? '' : (Math.round(x * 100) / 100));
  let lvls = '';
  if (pe != null) lvls = ' | כניסה ' + curr + fmtN(pe) + ' · סטופ ' + curr + fmtN(ps) + ' · יעד ' + curr + fmtN(pt) + ' (1:' + prr + ')';
  const msg = (planOnly ? '⏳' : (isShort ? '🔴' : '🟢')) + ' ' + (isShort ? 'שורט' : 'לונג') + ' (' + statusWord + '): ' +
              sym.replace('.TA', '') + ' — ' + setupTxt + ' | מגמה ' + trendType + lvls;
  return {
    sym: sym, name: a.name || sym.replace('.TA', ''), price: a.price, curr: curr,
    condition: isShort ? 'sell_signal' : 'buy_signal', direction: a.direction,
    setup: a.setup, status: a.status, trendType: trendType,
    tracked: !planOnly && a.status === 'entry' && a.entry != null,
    lastPrice: a.price, lastPriceTs: now.getTime(), exit: null,
    sma30: a.sma30, atr: a.atr, level: a.level, levelTouches: a.levelTouches,
    entry: pe, stop: ps, target: pt, rr: prr,
    plan: a.plan || null, planOnly: planOnly, aggr: planOnly ? null : (a.aggr || null),
    alertLevel: a.alertLevel, alertSide: a.alertSide, reasons: a.reasons,
    avgTurnover: liq ? liq.avgTurnover : null, avgVolume: liq ? liq.avgVolume : null,
    lastWeekTurnover: liq ? (liq.lastWeekTurnover == null ? null : liq.lastWeekTurnover) : null,
    ma16: a.sma30, maGain: '0', support5: a.stop,
    supportDistPct: a.level ? ((a.price - a.level) / a.level * 100) : 0,
    distPct: a.level ? (((a.price - a.level) / a.level) * 100).toFixed(1) : '0',
    date: now.toLocaleDateString('he-IL'), time: now.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }),
    ts: now.getTime(), key: key, msg: msg, severity: isShort ? 'red' : 'green'
  };
}

function pruneSignals() {
  const cutoff = Date.now() - SIG_MAX_AGE_MS;
  const dualUS = (SYMS && SYMS.US_DUAL_LISTED) || [];
  // Signals stored before tracking existed: a published entry is a trade someone may be in → track it too.
  _sigStore.forEach(s => {
    if (s.tracked === undefined && s.status === 'entry' && !s.planOnly && s.entry != null) { s.tracked = true; if (s.lastPrice == null) s.lastPrice = s.price; }
  });
  _sigStore = _sigStore.filter(s => {
    if (_sigDismissed.has(s.key) || /=[FX]$|-USD$/i.test(s.sym || '')) return false;
    // Liquidity applies to EVERY signal, including already-published tracked entries: an illiquid stock is removed.
    if (!isIndexSym(s.sym || '') && !(s.avgTurnover != null && s.avgTurnover >= minTurnoverFor(s.sym || ''))) return false;
    // A pullback "support" with a single touch is not a support (AMPL 18.85): such an entry, published by the previous logic, is withdrawn.
    if (s.setup === 'pullback' && s.levelTouches === 1 && !s.exit) return false;
    // A short retest entry built on a weak (<= 2 touch) level under a strong zone (IPGP 68.84 under the 71.4 zone) is withdrawn;
    // the scan republishes it as a plan at the real zone.
    if (s.setup === 'breakdown_retest' && s.direction === 'short' && s.levelTouches != null && s.levelTouches <= 2 && s.tracked && !s.exit) return false;
    if (s.tracked) {
      // A tracked entry must NOT vanish when conditions turn bad (price under SMA30, stop broken…):
      // that is exactly when the user needs the exit message. It leaves 3 days after its exit, or after TRACK_MAX_AGE.
      return Date.now() < (s.exit ? s.exit.ts + EXIT_KEEP_MS : s.ts + TRACK_MAX_AGE_MS);
    }
    return s.ts >= cutoff && (Date.now() - (s.seen || s.ts)) < SIG_STALE_MS &&
      !(/\.TA$/i.test(s.sym || '') && dualUS.indexOf((s.sym || '').replace(/\.TA$/i, '')) !== -1) &&
      !(s.direction === 'short' && noShortSym(s.sym)) && !inEarnBlackout(s.earnDate) && !(s.planOnly && !planDue(s.plan)) &&
      !(s.sma30 != null && s.price != null && ((s.direction === 'short' && s.price >= s.sma30) || (s.direction === 'long' && s.price < s.sma30))) &&
      (isIndexSym(s.sym || '') || (s.avgTurnover != null && s.avgTurnover >= minTurnoverFor(s.sym || '')));
  });
  // one signal per symbol + direction: keep the open tracked entry, otherwise the newest
  const bestBy = {};
  _sigStore.forEach(s => {
    const k = (s.sym || '') + '|' + s.direction;
    const b = bestBy[k];
    if (!b || (isTrackedOpen(s) && !isTrackedOpen(b)) || (isTrackedOpen(s) === isTrackedOpen(b) && s.ts > b.ts)) bestBy[k] = s;
  });
  _sigStore = _sigStore.filter(s => bestBy[(s.sym || '') + '|' + s.direction] === s || (s.tracked && s.exit));
  // "Plan" (not-yet-enterable) signals are only worth a glance when few. The ranking must be STABLE: by how advanced the
  // setup is, then by age (older first). Ranking by the current distance to the level reshuffled the board on every price update.
  const stageScore = (s) => { const g = s.plan && s.plan.stage; return g === 'entry' ? 4 : (g === 'await_retest' ? 3 : (g === 'holding' ? 2 : 1)); };
  const plans = _sigStore.filter(s => s.planOnly && !s.tracked)
    .sort((a, b) => stageScore(b) - stageScore(a) || (a.firstSeen || a.ts) - (b.firstSeen || b.ts) || (a.key < b.key ? -1 : 1));
  const dropPlans = new Set(plans.slice(MAX_PLAN_SIGNALS));
  if (dropPlans.size && Date.now() - _planCapLog > 3600e3) { _planCapLog = Date.now(); console.log('[Signals] plan cap ' + MAX_PLAN_SIGNALS + ' reached — ' + dropPlans.size + ' plans hidden'); }
  _sigStore = _sigStore.filter(s => !dropPlans.has(s));
  _sigByKey = {};
  _sigStore.forEach(s => { _sigByKey[s.key] = s; });
  _sigStore.sort((a, b) => b.ts - a.ts);
  if (_sigStore.length > 400) _sigStore = _sigStore.slice(0, 400);
}

// Every minute: fetch the live price of every tracked (published-entry) signal and check its stop/target.
// The moment the stop is hit the signal gets exit={type:'stop'} so every client shows "exit now".
let _trackBusy = false;
async function trackOpenSignals() {
  if (_trackBusy || !NTScanner || !anyScanOpen()) return;
  const open = _sigStore.filter(s => isTrackedOpen(s) && symScanOpen(s.sym));
  if (!open.length) return;
  _trackBusy = true;
  try {
    const syms = Array.from(new Set(open.map(s => s.sym)));
    const px = {};
    for (let i = 0; i < syms.length; i += 5) {
      await Promise.all(syms.slice(i, i + 5).map(async (sym) => {
        try {
          const j = await fetchYahoo(sym, '1m', '1d');
          const m = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
          if (m && typeof m.regularMarketPrice === 'number' && isFinite(m.regularMarketPrice)) px[sym] = m.regularMarketPrice;
        } catch (e) { /* keep last known price */ }
      }));
    }
    const now = Date.now();
    let exited = 0;
    open.forEach(s => {
      const p = px[s.sym];
      if (p == null) return;
      s.lastPrice = p; s.lastPriceTs = now;
      const short = s.direction === 'short';
      let type = null;
      if (s.stop != null && (short ? p >= s.stop : p <= s.stop)) type = 'stop';
      else if (s.target != null && (short ? p <= s.target : p >= s.target)) type = 'target';
      if (type) { s.exit = { type: type, price: p, ts: now }; exited++; console.log('[Track] EXIT', type, s.sym, s.direction, 'price', p, 'stop', s.stop, 'target', s.target); }
    });
    if (exited && supabase) persistSignals().catch(() => {});
  } finally { _trackBusy = false; }
}

// Scanner hours, in ISRAEL time, per market: TASE stocks (.TA) 08:00–18:00, US stocks 15:00–24:00, Mon–Fri only. Outside its
// window a market's symbols are neither scanned nor price-tracked; with every window closed the scanner does nothing at all.
// SCAN_ALWAYS=1 (or the old SCAN_WEEKENDS=1) switches the limits off, e.g. for testing.
const SCAN_HOURS = { tase: [8 * 60, 18 * 60], us: [15 * 60, 24 * 60] };
function symMarketKind(sym) { return /\.TA$/i.test(sym || '') ? 'tase' : 'us'; }
function scanOpen(kind) {
  if (process.env.SCAN_ALWAYS === '1' || process.env.SCAN_WEEKENDS === '1') return true;
  const t = nowIL(), h = SCAN_HOURS[kind];
  if (t.wd === 'Sat' || t.wd === 'Sun') return false;
  return t.min >= h[0] && t.min < h[1];
}
function symScanOpen(sym) { return scanOpen(symMarketKind(sym)); }
function anyScanOpen() { return scanOpen('tase') || scanOpen('us'); }

// Scan the next chunk of the universe. Called on a schedule and on-demand.
async function scanSignalsChunk() {
  if (_scanBusy || !NTScanner) return;
  if (!anyScanOpen()) return;
  _scanBusy = true;
  try {
    const universe = scanUniverse();
    if (!universe.length) return;
    const chunk = [];
    // next SIG_CHUNK symbols that are not on the illiquid/no-data cooldown and whose market is inside its scanner hours
    const nowMs = Date.now();
    let steps = 0;
    while (chunk.length < SIG_CHUNK && steps < universe.length) {
      const s = universe[_scanOffset % universe.length];
      _scanOffset = (_scanOffset + 1) % universe.length;
      steps++;
      if (!symScanOpen(s)) continue;
      const until = _illiquidUntil.get(s);
      if (until && until > nowMs) continue;
      chunk.push(s);
    }
    // the two indices are checked on every cycle (each only inside its own market's hours)
    INDEX_SYMS.forEach(s => { if (chunk.indexOf(s) === -1 && symScanOpen(s)) chunk.push(s); });
    // every forming-setup (plan) symbol is re-checked on EVERY cycle, so a card is confirmed, upgraded or retired within
    // minutes instead of waiting hours for the rotation to come round again
    const inChunk = new Set(chunk);
    Object.keys(_sigByKey).forEach(k => { const o = _sigByKey[k]; if (o && o.planOnly && !o.tracked && o.sym && !inChunk.has(o.sym) && symScanOpen(o.sym)) { inChunk.add(o.sym); chunk.push(o.sym); } });

    let added = 0;
    const newEntries = [];
    for (let i = 0; i < chunk.length; i += SIG_CONCURRENCY) {
      const group = chunk.slice(i, i + SIG_CONCURRENCY);
      await Promise.all(group.map(async (sym) => {
        try {
          const json = await fetchYahoo(sym, '1wk', '5y');
          const bars = barsFromYahoo(json);
          if (!bars || bars.length < 21) { markSkip(sym); return; }
          const price = bars[bars.length - 1].close;
          if (price < 1) { markSkip(sym); return; }
          const last8 = bars.slice(-8);
          const avgVol8 = last8.reduce((s, b) => s + (b.volume || 0), 0) / last8.length;
          if (avgVol8 < 1000 && !isIndexSym(sym)) { markSkip(sym); return; }
          // liquidity gate (3 months ≈ 13 weekly bars)
          let liq = null;
          if (!isIndexSym(sym)) {
            const cur = json.chart.result[0].meta && json.chart.result[0].meta.currency;
            liq = turnoverStats(sym, bars, cur, 5, 13);
            if (!liq || liq.avgTurnover < minTurnoverFor(sym)) { markSkip(sym); return; }
            const lw = turnoverStats(sym, bars.slice(0, -1), cur, 5, 1);
            liq.lastWeekTurnover = lw ? lw.avgTurnover : null;
          }
          // A published, still-open entry for this symbol is re-checked against the resistance-ahead rule (stored levels),
          // so a stale "active entry" turns into the plan that is really in progress.
          const openPrior = Object.keys(_sigByKey).map(k => _sigByKey[k]).find(o => o && o.sym === sym && isTrackedOpen(o) && !o.planOnly && o.direction === 'long' && o.entry != null && o.stop != null);
          const a = NTScanner.analyze(bars, { symbol: sym, name: sym.replace('.TA', ''), curr: sym.endsWith('.TA') ? '₪' : '$',
            prior: openPrior ? { dir: 'long', entry: openPrior.entry, stop: openPrior.stop } : null });
          // shadow portfolio: free-hand decision on every analysed US stock (never lets a failure break the scan)
          try { await autoShadowConsider(sym, bars, a, price); } catch (e) { console.error('[Auto] shadow error', sym, e.message); }
          if (openPrior && a && a.disq && a.disq.indexOf('resistance_ahead') !== -1) {
            Object.keys(_sigByKey).forEach(k => { const o = _sigByKey[k]; if (o && o.sym === sym && isTrackedOpen(o) && !o.planOnly) delete _sigByKey[k]; });
          }
          // Re-validate: a stored signal whose conditions no longer hold (e.g. price fell below
          // SMA30, trend flipped) must disappear instead of lingering for days.
          const dropStale = (keepDir) => {
            Object.keys(_sigByKey).forEach(k => {
              const o = _sigByKey[k];
              if (o && o.sym === sym && o.direction !== keepDir && !isTrackedOpen(o)) delete _sigByKey[k];
            });
          };
          const dropPlan = () => {
            ['long', 'short'].forEach(d => { delete _sigByKey['plan_' + sym + '_' + d]; });
          };
          // Soft drop: the scan no longer produces a plan/entry for this symbol. Non-plan leftovers go at once; a plan card
          // is kept (see PLAN_GRACE_MS) unless its stop level has been broken.
          const softDrop = (an) => {
            const nowT = Date.now();
            Object.keys(_sigByKey).forEach(k => {
              const o = _sigByKey[k];
              if (!o || o.sym !== sym || isTrackedOpen(o)) return;
              if (!o.planOnly) { delete _sigByKey[k]; return; }
              const broke = an && an.price != null && o.stop != null && ((o.direction === 'long' && an.price <= o.stop) || (o.direction === 'short' && an.price >= o.stop));
              if (broke) { delete _sigByKey[k]; return; }
              o.missN = (o.missN || 0) + 1;
              o.missSince = o.missSince || nowT;
              if (o.missN >= PLAN_MISS_MIN && nowT - o.missSince >= PLAN_GRACE_MS) delete _sigByKey[k];
              else o.seen = nowT;
            });
          };
          // "Plan" signal: a strong level not yet broken / still inside the 5-candle + retest wait.
          // Shown so the user SEES the setup forming, clearly marked "do not enter yet".
          if (a && a.direction && a.entry == null && a.plan && a.plan.zone && planDue(a.plan) &&
              !(a.direction === 'short' && noShortSym(sym))) {
            let pEarn = null;
            try { pEarn = await fetchEarningsDate(sym); } catch (e) { pEarn = null; }
            if (inEarnBlackout(pEarn)) { dropStale(null); return; }
            const pkey = 'plan_' + sym + '_' + a.direction;
            const prev = _sigByKey[pkey];
            dropStale(null);
            const psig = buildSignalObject(sym, a, liq);
            psig.earnDate = pEarn || null;
            psig.earnEst = pEarn ? earnIsEst(sym) : false;
            psig.key = pkey;
            psig.seen = Date.now();
            if (prev && prev.plan && prev.plan.level != null && Math.abs(prev.plan.level - a.plan.level) / a.plan.level < 0.03) psig.ts = prev.ts;
            psig.firstSeen = (prev && (prev.firstSeen || prev.ts)) || psig.ts;
            if (_sigDismissed.has(psig.key)) return;
            if (!prev) added++;
            _sigByKey[pkey] = psig;
            return;
          }
          if (!a || !a.direction || a.entry == null) { softDrop(a); return; }
          if (a.direction === 'short' && noShortSym(sym)) { dropStale(null); return; }   // no shorts in Tel Aviv (stocks and TA-35)
          const armed = a.alertLevel != null && Math.abs(a.price - a.alertLevel) / a.alertLevel <= 0.015;
          if (a.status !== 'entry' && !armed) { softDrop(a); return; }
          let earnDate = null;
          try { earnDate = await fetchEarningsDate(sym); } catch (e) { earnDate = null; }
          if (inEarnBlackout(earnDate)) { dropStale(null); return; }
          dropStale(a.direction);
          dropPlan();
          // A trade already published and still open keeps its ORIGINAL levels (the user entered at those):
          // update its live fields and do not publish a second signal for the same position.
          const openSig = Object.keys(_sigByKey).map(k => _sigByKey[k]).find(o => o && o.sym === sym && o.direction === a.direction && isTrackedOpen(o));
          if (openSig) { openSig.status = a.status; openSig.lastPrice = a.price; openSig.lastPriceTs = Date.now(); return; }
          const sig = buildSignalObject(sym, a, liq);
          sig.seen = Date.now();
          sig.earnDate = earnDate || null;
          sig.earnEst = earnDate ? earnIsEst(sym) : false;
          if (_sigDismissed.has(sig.key)) return;
          if (!_sigByKey[sig.key]) { added++; if (sig.tracked && !sig.planOnly) newEntries.push(sig); }
          _sigByKey[sig.key] = sig;
        } catch (e) { /* skip symbol on error */ }
      }));
    }
    // rebuild store from the dedupe map
    _sigStore = Object.keys(_sigByKey).map(k => _sigByKey[k]);
    pruneSignals();
    _lastSigScan = Date.now();
    // phone push for every NEW entry signal that survived pruning
    newEntries.forEach(s => {
      if (!_sigByKey[s.key]) return;
      pushNewEntry(_sigByKey[s.key]).catch(e => console.error('[Push] send error:', e.message));
    });
    autoPaperSync();
    if (added) console.log('[Signals] +' + added + ' new · total', _sigStore.length, '· offset', _scanOffset);
    // persist every cycle (updates, upgrades AND removals), so a restart restores exactly the board the user was looking at
    if (supabase) { persistSignals().catch(() => {}); }
  } finally {
    _scanBusy = false;
  }
}

// ---- optional Supabase persistence (durable across restarts) ----
const _persistedKeys = new Set();   // keys known to be stored in the DB as live signals (so removed ones can be deleted there too)
async function persistSignals() {
  if (!supabase) return;
  try {
    const keep = _sigStore.slice(0, 300);
    const rows = keep.map(s => ({ key: s.key, ts: s.ts, sym: s.sym, payload: s }));
    if (rows.length) await supabase.from('signals').upsert(rows, { onConflict: 'key' });
    const live = new Set(keep.map(s => s.key));
    keep.forEach(s => _persistedKeys.add(s.key));
    // a signal that left the board must also leave the DB: otherwise the next restart brings it back
    const gone = Array.from(_persistedKeys).filter(k => !live.has(k) && !_sigDismissed.has(k) && k !== '__vapid__');
    for (let i = 0; i < gone.length; i += 100) {
      const part = gone.slice(i, i + 100);
      const { error } = await supabase.from('signals').delete().in('key', part);
      if (!error) part.forEach(k => _persistedKeys.delete(k));
    }
  } catch (e) { console.error('[Signals] persist error:', e.message); }
}
async function loadSignalsFromDB() {
  if (!supabase) return;
  try {
    const cutoff = Date.now() - SIG_MAX_AGE_MS;
    const { data, error } = await supabase.from('signals').select('payload,ts').gte('ts', cutoff).order('ts', { ascending: false }).limit(400);
    if (error) { console.error('[Signals] load error:', error.message); return; }
    (data || []).forEach(r => {
      const s = r.payload;
      if (!s || !s.key) return;
      if (s.dismissed) { _sigDismissed.add(s.key); delete _sigByKey[s.key]; return; }
      if (!_sigDismissed.has(s.key)) { _sigByKey[s.key] = s; _persistedKeys.add(s.key); }
    });
    _sigStore = Object.keys(_sigByKey).map(k => _sigByKey[k]);
    pruneSignals();
    console.log('[Signals] loaded', _sigStore.length, 'from DB');
  } catch (e) { console.error('[Signals] load exception:', e.message); }
}

// Admin: delete signals from the feed. Body: { all:true } | { sym, direction } | { key }.
// Deleted keys become tombstones (persisted) so the scanner does not recreate them today.
app.post('/api/admin/signals/delete', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    let targets;
    if (b.all === true) targets = _sigStore.slice();
    else if (typeof b.key === 'string' && b.key) targets = _sigStore.filter(s => s.key === b.key);
    else if (typeof b.sym === 'string' && b.sym) {
      const dir = b.direction === 'short' ? 'short' : (b.direction === 'long' ? 'long' : null);
      targets = _sigStore.filter(s => s.sym === b.sym && (!dir || s.direction === dir));
    } else return res.status(400).json({ error: 'חסר מזהה איתות' });
    const now = Date.now();
    const rows = [];
    targets.forEach(s => {
      _sigDismissed.add(s.key);
      rows.push({ key: s.key, ts: now, sym: s.sym, payload: { key: s.key, dismissed: true, ts: now, sym: s.sym } });
    });
    pruneSignals();
    if (supabase && rows.length) {
      const { error } = await supabase.from('signals').upsert(rows, { onConflict: 'key' });
      if (error) console.error('[Signals] tombstone persist error:', error.message);
    }
    res.json({ ok: true, deleted: targets.length, remaining: _sigStore.length });
  } catch (e) {
    console.error('[NexTrade] POST /api/admin/signals/delete error:', e.message);
    res.status(500).json({ error: 'שגיאה במחיקת האיתותים' });
  }
});

// Return the signals a user may see.
//   admin      → everything, real-time (plus the forming-setup cards).
//   everyone else (a single flat payment, no tiers) → AT MOST 10 signals in any rolling 7 days, and only CLEAR trends:
//             a long needs an uptrend with price above SMA30, a short a downtrend with price below SMA30 (no sideways / range reads).
//             Only published ENTRY signals count. Once a signal is picked it stays picked for its week, so the board does not shuffle;
//             a free slot is filled with the best remaining candidate (confirmed entry first, then reward/risk, then newest).
//             Picks are shared by all non-admin users and persisted, so a restart does not re-roll them.
const USER_WEEK_MAX = envInt('USER_WEEK_SIGNAL_MAX', 10);
const USER_WEEK_MS = 7 * 24 * 3600 * 1000;
const PICKS_FILE = path.join(__dirname, 'user-picks.json');
const _picks = new Map();   // "SYM|direction" -> first-picked timestamp
let _picksSaveT = null;
function strongTrendSig(s) {
  const px = s.lastPrice != null ? s.lastPrice : s.price;
  if (s.sma30 == null || px == null) return false;
  if (s.direction === 'long') return s.trendType === 'עלייה' && px > s.sma30;
  if (s.direction === 'short') return s.trendType === 'ירידה' && px < s.sma30;
  return false;
}
function schedulePicksSave() {
  clearTimeout(_picksSaveT);
  _picksSaveT = setTimeout(() => { savePicks().catch(e => console.error('[Picks] save error:', e.message)); }, 3000);
}
async function savePicks() {
  const obj = {};
  _picks.forEach((ts, k) => { obj[k] = ts; });
  if (supabase) {
    const { error } = await supabase.from('signals').upsert({ key: '__picks__', ts: 0, sym: '__picks__', payload: { key: '__picks__', picks: obj } }, { onConflict: 'key' });
    if (error) console.error('[Picks] DB save error:', error.message);
    return;
  }
  try { fs.writeFileSync(PICKS_FILE, JSON.stringify(obj)); } catch (e) {}
}
async function loadPicks() {
  try {
    let obj = {};
    if (supabase) {
      const { data, error } = await supabase.from('signals').select('payload').eq('key', '__picks__').maybeSingle();
      if (error) { console.error('[Picks] DB load error:', error.message); return; }
      obj = (data && data.payload && data.payload.picks) || {};
    } else { try { obj = JSON.parse(fs.readFileSync(PICKS_FILE, 'utf8')); } catch (e) { obj = {}; } }
    Object.keys(obj).forEach(k => { if (typeof obj[k] === 'number') _picks.set(k, obj[k]); });
    console.log('[Picks] loaded', _picks.size, 'weekly picks');
  } catch (e) { console.error('[Picks] load exception:', e.message); }
}
function userPicks(actionable) {
  const now = Date.now();
  let changed = false;
  _picks.forEach((ts, k) => { if (now - ts > USER_WEEK_MS) { _picks.delete(k); changed = true; } });
  const cands = actionable
    .filter(s => s.tracked && !s.exit && !_picks.has(s.sym + '|' + s.direction) && s.ts >= now - USER_WEEK_MS && strongTrendSig(s))
    .sort((a, b) => (Number(b.rr) || 0) - (Number(a.rr) || 0) || b.ts - a.ts);
  for (const s of cands) {
    if (_picks.size >= USER_WEEK_MAX) break;
    _picks.set(s.sym + '|' + s.direction, now); changed = true;
  }
  if (changed) schedulePicksSave();
  return actionable.filter(s => s.tracked && _picks.has(s.sym + '|' + s.direction));
}
function signalsForPlan(tier, admin) {
  pruneSignals();
  // "Plan" signals (setup still forming, do NOT enter yet) never use up the weekly quota.
  const actionable = _sigStore.filter(s => !s.planOnly);
  const plans = _sigStore.filter(s => s.planOnly);
  if (admin) return { signals: actionable.concat(plans), total: actionable.length, delayedMs: 0, capped: false };
  const picked = userPicks(actionable);
  return { signals: picked.concat(plans.filter(strongTrendSig).slice(0, 10)), total: picked.length, delayedMs: 0, capped: false };
}

// ── ROUTES ────────────────────────────────────────────────────────

// ── AI STOCK ANALYSIS (on-demand, quota-gated by tier) ────────────────────────
// POST /api/analyze { symbol } → full technical profile of one symbol using the SAME
// SMA30 / S-R / 5-candle engine as the scanner (NTScanner.describe). Daily quota is
// enforced HERE (Basic 3/day, Gold 15/day, Premium unlimited). Re-analysing a symbol
// already analysed today is free. Failed lookups never consume quota.
const NAME_ALIASES = {
  'אפל': 'AAPL', 'apple': 'AAPL', 'גוגל': 'GOOGL', 'google': 'GOOGL', 'אלפבית': 'GOOGL',
  'מיקרוסופט': 'MSFT', 'microsoft': 'MSFT', 'אמזון': 'AMZN', 'amazon': 'AMZN',
  'טסלה': 'TSLA', 'tesla': 'TSLA', 'אנבידיה': 'NVDA', 'nvidia': 'NVDA',
  'מטא': 'META', 'פייסבוק': 'META', 'נטפליקס': 'NFLX', 'netflix': 'NFLX',
  'אינטל': 'INTC', 'intel': 'INTC', 'אמד': 'AMD',
  'טבע': 'TEVA.TA', 'נייס': 'NICE.TA', 'אלביט': 'ESLT.TA', 'לאומי': 'LUMI.TA', 'פועלים': 'POLI.TA',
  'דיסקונט': 'DSCT.TA', 'בזק': 'BEZQ.TA', 'כיל': 'ICL.TA',
  'זהב': 'GC=F', 'gold': 'GC=F', 'כסף': 'SI=F', 'silver': 'SI=F', 'נפט': 'CL=F', 'oil': 'CL=F',
  'ביטקוין': 'BTC-USD', 'bitcoin': 'BTC-USD'
};

let _symIndex = null;
// Tickers listed BOTH on TASE and in the US: a bare ticker means the US listing (USD);
// the TASE listing is reached via the Hebrew name or an explicit ".TA" suffix.
const DUAL_LISTED_US = new Set(['ICL', 'TEVA', 'NICE', 'ESLT']);
function symIndex() {
  if (_symIndex) return _symIndex;
  _symIndex = new Map();
  const all = (SYMS && SYMS.ALL_SCANNER_SYMBOLS) || [];
  for (const s of all) {
    const u = String(s).toUpperCase();
    if (!_symIndex.has(u)) _symIndex.set(u, s);
    const bare = u.replace(/\.TA$/, '');
    if (!_symIndex.has(bare)) _symIndex.set(bare, s);   // TASE listed first → wins ties, like the client
  }
  return _symIndex;
}

// Map what the user typed (ticker or a well-known name) to a Yahoo symbol.
function resolveAnalysisSymbol(q) {
  q = String(q == null ? '' : q).trim();
  if (!q || q.length > 40) return null;
  const alias = NAME_ALIASES[q.toLowerCase()];
  if (alias) return alias;
  const u = q.toUpperCase();
  if (DUAL_LISTED_US.has(u)) return u;
  const hit = symIndex().get(u);
  if (hit) return hit;
  // Any other plausible ticker — Yahoo decides if it exists. Strictly charset-limited
  // (it is URL-encoded into a fixed Yahoo host path, never used as a host or file path).
  if (/^[A-Z0-9.\-^=]{1,15}$/.test(u)) return u;
  return null;
}

// ---- per-user, per-day usage (symbols analysed today) ----
const _usageMem = new Map();      // 'userId|day' -> string[]
let _usageTableOk = true;         // flips off if the Supabase table is missing
function usageDay() {
  try { return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' }); }
  catch (e) { return new Date().toISOString().slice(0, 10); }
}
async function getUsage(userId, day) {
  if (supabase && _usageTableOk) {
    const { data, error } = await supabase.from('analysis_usage').select('syms').eq('user_id', userId).eq('day', day).maybeSingle();
    if (!error) return Array.isArray(data && data.syms) ? data.syms : [];
    console.error('[Analyze] usage read error:', error.message, '— using in-memory quota (run supabase-schema.sql to persist)');
    _usageTableOk = false;
  }
  return (_usageMem.get(userId + '|' + day) || []).slice();
}
async function setUsage(userId, day, syms) {
  _usageMem.set(userId + '|' + day, syms.slice());
  if (_usageMem.size > 5000) {
    for (const k of Array.from(_usageMem.keys())) { if (k.split('|')[1] !== day) _usageMem.delete(k); }
  }
  if (supabase && _usageTableOk) {
    const { error } = await supabase.from('analysis_usage')
      .upsert({ user_id: userId, day: day, syms: syms, updated_at: new Date().toISOString() }, { onConflict: 'user_id,day' });
    if (error) { console.error('[Analyze] usage write error:', error.message); _usageTableOk = false; }
  }
}
function quotaFor(tier, usedCount) {
  const limit = (TIERS[tier] || TIERS.free).analysesPerDay;
  const unlimited = limit === Infinity;
  return { tier: tier, used: usedCount, limit: unlimited ? null : limit, remaining: unlimited ? null : Math.max(0, limit - usedCount) };
}

// ---- tiny HTTPS helper + Yahoo crumb auth (needed for the earnings calendar) ----
const YH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';
function httpsGetRaw(host, pathStr, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const r = https.request({ host: host, path: pathStr, method: 'GET', headers: headers || {} }, resp => {
      let body = '';
      resp.on('data', d => { body += d; if (body.length > 2e6) r.destroy(new Error('too-large')); });
      resp.on('end', () => resolve({ status: resp.statusCode, headers: resp.headers, body: body }));
    });
    r.on('error', reject);
    r.setTimeout(timeoutMs || 8000, function () { r.destroy(); reject(new Error('timeout')); });
    r.end();
  });
}
let _yh = { cookie: '', crumb: '', ts: 0 };
async function yahooAuth(force) {
  if (!force && _yh.crumb && Date.now() - _yh.ts < 6 * 3600 * 1000) return _yh;
  const r1 = await httpsGetRaw('fc.yahoo.com', '/', { 'User-Agent': YH_UA }, 6000);
  const cookie = (r1.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
  const r2 = await httpsGetRaw('query1.finance.yahoo.com', '/v1/test/getcrumb', { 'User-Agent': YH_UA, 'Cookie': cookie }, 6000);
  const crumb = (r2.body || '').trim();
  if (r2.status !== 200 || !crumb || crumb.length > 64 || /[<\s]/.test(crumb)) throw new Error('no-crumb');
  _yh = { cookie: cookie, crumb: crumb, ts: Date.now() };
  return _yh;
}

// Next earnings date (YYYY-MM-DD) or null. Best-effort: Yahoo may refuse; never throws.
const _earnCache = new Map();   // sym -> { ts, ttl, val }
const _earnEst = new Map();     // sym -> true when Yahoo flags the date as an estimate (not confirmed by the company)
function earnIsEst(sym) { return _earnEst.get(sym) === true; }
async function fetchEarningsDate(sym) {
  if (sym.indexOf('=') !== -1 || sym.charAt(0) === '^' || sym.indexOf('-USD') !== -1) return null; // no earnings for commodities/indices/crypto
  const c = _earnCache.get(sym);
  if (c && Date.now() - c.ts < c.ttl) return c.val;
  let val = null, ok = false;
  try {
    let auth = await yahooAuth(false);
    for (let attempt = 0; attempt < 2; attempt++) {
      const p = '/v10/finance/quoteSummary/' + encodeURIComponent(sym) + '?modules=calendarEvents&crumb=' + encodeURIComponent(auth.crumb);
      const r = await httpsGetRaw('query2.finance.yahoo.com', p, { 'User-Agent': YH_UA, 'Cookie': auth.cookie, 'Accept': 'application/json' }, 7000);
      if (r.status === 401 || r.status === 403) { auth = await yahooAuth(true); continue; }
      if (r.status === 200) {
        ok = true;
        const j = JSON.parse(r.body);
        const res = j.quoteSummary && j.quoteSummary.result && j.quoteSummary.result[0];
        const arr = res && res.calendarEvents && res.calendarEvents.earnings && res.calendarEvents.earnings.earningsDate;
        if (arr && arr.length && arr[0].raw) val = new Date(arr[0].raw * 1000).toISOString().slice(0, 10);
        _earnEst.set(sym, !!(res.calendarEvents.earnings.isEarningsDateEstimate));
      }
      break;
    }
  } catch (e) { /* best-effort */ }
  _earnCache.set(sym, { ts: Date.now(), ttl: ok ? 12 * 3600 * 1000 : 20 * 60 * 1000, val: val });
  return val;
}

const _analysisCache = new Map();  // sym -> { ts, data }  (shared across users; 10 min)
const ANALYSIS_TTL = 10 * 60 * 1000;
const CURR_SYMBOL = { ILS: '₪', ILA: '₪', USD: '$', EUR: '€', GBP: '£' };

// Opportunity score 0-100 = 5 explainable parts of 0-20 each. Capped by the verdict so a
// "not enterable" stock can never look like a top opportunity.
function scoreAnalysis(d) {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const tr = d.trend || {}, sm = d.sma || {}, en = d.entry || {}, v = d.verdict || {};
  const dir = en.direction || (tr.type === 'down' ? 'short' : (tr.type === 'up' ? 'long' : null));

  // 1. trend clarity + age
  const trend = tr.type === 'range' ? 6 : 12 + clamp((tr.weeks || 0) / 3, 0, 8);

  // 2. SMA30 alignment with the trade direction
  let sma = 8;
  if (dir) {
    const aligned = dir === 'long' ? sm.position === 'above' : sm.position === 'below';
    const slopeOk = dir === 'long' ? sm.slope === 'rising' : sm.slope === 'falling';
    sma = (aligned ? 10 : 2) + (slopeOk ? 6 : (sm.slope === 'flat' ? 3 : 0)) + clamp((sm.sideWeeks || 0) / 3, 0, 4);
  }

  // 3. levels: protective level behind the trade + room before the next obstacle
  let lv = 8;
  if (dir) {
    const base = dir === 'long' ? d.support : d.resistance;
    const room = dir === 'long' ? d.resistance : d.support;
    lv = 0;
    if (base) lv += base.veryStrong ? 10 : (base.strong ? 7 : 3);
    if (!room) lv += 10;
    else { const dist = Math.abs(room.distPct || 0); lv += dist >= 8 ? 10 : (dist >= 4 ? 7 : (dist >= 2 ? 4 : 1)); }
  }

  // 4. entry readiness
  let entry = v.key === 'enter' ? 20 : (v.key === 'wait' ? 11 : 3);
  if (v.key === 'wait' && d.eta && d.eta.maxWeeks != null && d.eta.maxWeeks <= 2) entry += 4;
  if (d.broke && d.broke.confirmed) entry += 3;

  // 5. risk: liquidity, earnings proximity, reward/risk
  const lq = d.liquidity, e = d.earnings;
  let risk = (lq && lq.isIndex) ? 8 : (lq ? (lq.meetsMin ? 10 : 2) : 5);
  risk += (!e || !e.available) ? 4 : ((e.days >= 0 && e.days <= 7) ? 0 : 6);
  risk += en.rr >= 2 ? 4 : 2;

  const parts = [
    { k: 'trend', label: 'מגמה', v: Math.round(clamp(trend, 0, 20)) },
    { k: 'sma', label: 'ממוצע SMA30', v: Math.round(clamp(sma, 0, 20)) },
    { k: 'levels', label: 'תמיכה / התנגדות', v: Math.round(clamp(lv, 0, 20)) },
    { k: 'entry', label: 'מוכנות לכניסה', v: Math.round(clamp(entry, 0, 20)) },
    { k: 'risk', label: 'סיכון וסחירות', v: Math.round(clamp(risk, 0, 20)) }
  ];
  let total = parts.reduce((s, p) => s + p.v, 0);
  if (v.key === 'avoid') total = Math.min(total, 45);
  else if (v.key === 'wait') total = Math.min(total, 74);
  else if (v.key === 'enter') total = Math.max(total, 50);
  total = clamp(total, 0, 100);
  const label = total >= 75 ? 'הזדמנות חזקה' : (total >= 55 ? 'סביר' : (total >= 35 ? 'חלש' : 'נמנע'));
  return { value: total, label: label, parts: parts };
}

// Daily trading volume + turnover (volume × price) for the last session and the 3-month average.
async function fetchLiquidity(sym, rawCurrency, currSym) {
  if (isIndexSym(sym) || /^\^|=[FX]$/.test(sym)) return { isIndex: true };
  try {
    const json = await fetchYahoo(sym, '1d', '3mo');
    const bars = barsFromYahoo(json).filter(b => b.volume != null);
    if (bars.length < 5) return null;
    const div = currencyDivisor(sym, rawCurrency);
    const last = bars[bars.length - 1];
    const hist = bars.slice(0, -1);              // complete sessions only
    let t = 0, v = 0;
    hist.forEach(b => { t += (b.volume * b.close) / div; v += b.volume; });
    const avgTurnover = t / hist.length, avgVolume = v / hist.length;
    const lastTurnover = (last.volume * last.close) / div;
    const min = minTurnoverFor(sym);
    return {
      isIndex: false, curr: currSym, lastDate: last.time,
      lastVolume: last.volume, lastTurnover: lastTurnover,
      avgVolume: avgVolume, avgTurnover: avgTurnover, days: hist.length,
      ratio: avgTurnover > 0 ? lastTurnover / avgTurnover : null,
      min: min, meetsMin: avgTurnover >= min
    };
  } catch (e) { return null; }
}

async function buildAnalysis(sym) {
  const cached = _analysisCache.get(sym);
  if (cached && Date.now() - cached.ts < ANALYSIS_TTL) return cached.data;
  const json = await fetchYahoo(sym, '1wk', '5y');
  const r = json && json.chart && json.chart.result && json.chart.result[0];
  if (!r) return null;                                   // unknown symbol
  const bars = barsFromYahoo(json);
  if (!bars || bars.length < NTScanner.config.minBars) return { insufficient: true };
  const meta = r.meta || {};
  const name = meta.longName || meta.shortName || sym.replace('.TA', '');
  const curr = sym.endsWith('.TA') ? '₪' : (CURR_SYMBOL[meta.currency] || meta.currency || '');
  const d = NTScanner.describe(bars, { symbol: sym, name: name, curr: curr });
  if (!d || !d.ok) return { insufficient: true };
  d.symbol = sym; d.name = name; d.curr = curr;
  d.div = currencyDivisor(sym, meta.currency);   // 100 when prices are quoted in agorot
  d.lastBar = bars[bars.length - 1].time;
  d.asOf = Date.now();
  const edate = await fetchEarningsDate(sym);
  let days = null;
  if (edate) {
    const t = new Date(); t.setHours(0, 0, 0, 0);
    days = Math.round((new Date(edate + 'T00:00:00') - t) / 86400000);
  }
  d.earnings = { date: edate, days: days, available: !!edate };
  if (days != null && days >= 0 && days <= EARN_BLACKOUT_DAYS && d.verdict && d.verdict.key === 'enter') {
    d.verdict = { key: 'wait', text: 'דוחות בעוד ' + (days === 0 ? 'היום' : days + ' ימים') + ' — לא נכנסים לפוזיציה לפני דוחות, ממתינים לאחריהם' };
  }
  d.liquidity = await fetchLiquidity(sym, meta.currency, curr);
  // compact weekly series (last ~80 weeks) + SMA30 for the client's mini chart
  try {
    const W = Math.min(80, bars.length), off = bars.length - W;
    const smaN = (NTScanner.config && NTScanner.config.smaPeriod) || 30;
    const r4 = x => Math.round(x * 10000) / 10000;
    const cs = bars.slice(off);
    d.chart = {
      t: cs.map(b => b.time), o: cs.map(b => r4(b.open)), h: cs.map(b => r4(b.high)),
      l: cs.map(b => r4(b.low)), c: cs.map(b => r4(b.close)),
      sma: cs.map((b, k) => { const x = NTScanner._sma(bars, smaN, off + k); return (x == null || isNaN(x)) ? null : r4(x); })
    };
  } catch (e) { d.chart = null; }
  try { d.score = scoreAnalysis(d); } catch (e) { d.score = null; }
  _analysisCache.set(sym, { ts: Date.now(), data: d });
  if (_analysisCache.size > 300) { _analysisCache.delete(_analysisCache.keys().next().value); }
  return d;
}

const _analyzeBusy = new Set();   // one in-flight analysis per user (prevents quota races)

// How many analyses the user has left today.
app.get('/api/analyze/quota', requireAuth, async (req, res) => {
  try {
    const user = await getUserById(req.user.id);
    const info = resolvePlan(user);
    const used = await getUsage(req.user.id, usageDay());
    res.setHeader('Cache-Control', 'no-store');
    res.json({ quota: quotaFor(info.tier, used.length), symbols: used });
  } catch (e) {
    console.error('[Analyze] quota error:', e.message);
    res.status(500).json({ error: 'שגיאה בבדיקת המכסה' });
  }
});

// ---- per-user analysis history (last 7 days, full snapshots) ----
// Stored in the existing analysis_usage table under the special day key 'hist'
// (day is text, syms is jsonb) so no schema change is needed.
const HIST_DAYS = 7, HIST_MAX = 30;
async function getHistory(uid) {
  const arr = await getUsage(uid, 'hist');
  const cut = Date.now() - HIST_DAYS * 86400000;
  return arr.filter(h => h && typeof h === 'object' && h.sym && h.snap && h.ts >= cut);
}
async function addHistory(uid, a) {
  const arr = (await getHistory(uid)).filter(h => h.sym !== a.symbol);
  arr.unshift({ sym: a.symbol, name: a.name, ts: Date.now(), price: a.price, curr: a.curr,
    score: a.score ? a.score.value : null, vkey: (a.verdict || {}).key, snap: a });
  await setUsage(uid, 'hist', arr.slice(0, HIST_MAX));
}

// Last 7 days of analyses for the logged-in user (follows the account across devices).
app.get('/api/analyze/history', requireAuth, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ items: await getHistory(req.user.id) });
  } catch (e) {
    console.error('[Analyze] history error:', e.message);
    res.status(500).json({ error: 'שגיאה בטעינת ההיסטוריה' });
  }
});

app.post('/api/analyze', requireAuth, async (req, res) => {
  if (!NTScanner || typeof NTScanner.describe !== 'function') {
    return res.status(503).json({ error: 'מנוע הניתוח לא זמין כרגע', code: 'engine_unavailable' });
  }
  const sym = resolveAnalysisSymbol(req.body && req.body.symbol);
  if (!sym) return res.status(400).json({ error: 'לא זוהתה מניה. הקלד סימול (לדוגמה AAPL) או שם מוכר.', code: 'bad_symbol' });
  const uid = req.user.id;
  if (_analyzeBusy.has(uid)) return res.status(429).json({ error: 'ניתוח קודם עדיין רץ — נסה שוב בעוד רגע', code: 'busy' });
  _analyzeBusy.add(uid);
  try {
    const user = await getUserById(uid);
    const info = resolvePlan(user);
    const limit = (TIERS[info.tier] || TIERS.free).analysesPerDay;
    const day = usageDay();
    const used = await getUsage(uid, day);
    const already = used.indexOf(sym) !== -1;
    if (!already && used.length >= limit) {
      return res.status(429).json({
        error: 'ניצלת את מכסת הניתוחים היומית (' + limit + ')',
        code: 'quota', quota: quotaFor(info.tier, used.length)
      });
    }
    const analysis = await buildAnalysis(sym);
    if (!analysis) return res.status(404).json({ error: 'המניה "' + sym.replace('.TA', '') + '" לא נמצאה', code: 'not_found' });
    if (analysis.insufficient) return res.status(422).json({ error: 'אין מספיק היסטוריה שבועית למניה זו לניתוח', code: 'no_data' });
    let usedAfter = used;
    if (!already) { usedAfter = used.concat(sym); await setUsage(uid, day, usedAfter); }
    try { await addHistory(uid, analysis); } catch (he) { console.error('[Analyze] history write error:', he.message); }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, analysis: analysis, quota: quotaFor(info.tier, usedAfter.length), charged: !already });
  } catch (e) {
    console.error('[Analyze] error:', e.message);
    res.status(502).json({ error: 'שגיאה בשליפת נתוני המניה — נסה שוב', code: 'upstream' });
  } finally {
    _analyzeBusy.delete(uid);
  }
});

// Health check
app.get('/', async (req, res) => {
  const total = await countUsers();
  console.log('[NexTrade] Health check — users:', total);
  res.json({ status: 'ok', service: 'NexTrade API Proxy', storage: supabase ? 'supabase' : 'in-memory', users: total, uptime: Math.floor(process.uptime()) + 's' });
});

// (The unauthenticated /api/debug/* endpoints were removed: one of them deleted every user, the other listed all accounts.)

// Scanner endpoint — shared cache for all users
// GET /scan?symbols=TEVA.TA,ELBIT.TA,...
app.get('/scan', async (req, res) => {
  const syms = (req.query.symbols || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!syms.length) return res.status(400).json({ error: 'symbols required' });
  try {
    const data = await runScan(syms);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ts: scannerCache.ts, data });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Twelve Data proxy — the API key stays on the server. Locked down: only the endpoints the app really uses, the client can
// never send its own apikey, parameters are validated, every IP is rate limited and answers are cached for a minute.
// GET /td/time_series?symbol=TEVA.TA&interval=1day&...
const TD_ALLOWED = { time_series: 1, quote: 1, logo: 1, stocks: 1 };
const TD_PARAM_RE = /^[A-Za-z0-9.,:\-_ ^=\/]{0,60}$/;
const _tdRate = new Map();     // ip -> { n, t }
const _tdCache = new Map();    // url -> { ts, body }
app.get('/td/*', async (req, res) => {
  if (!TD_KEY) return res.status(503).json({ error: 'data service not configured' });
  const endpoint = String(req.params[0] || '');
  if (!TD_ALLOWED[endpoint]) return res.status(404).json({ error: 'not found' });
  const now = Date.now(), rl = _tdRate.get(req.ip);
  if (rl && now - rl.t < 60000) { if (++rl.n > 40) return res.status(429).json({ error: 'rate' }); }
  else _tdRate.set(req.ip, { n: 1, t: now });
  if (_tdRate.size > 5000) { for (const k of Array.from(_tdRate.keys())) { if (now - _tdRate.get(k).t > 60000) _tdRate.delete(k); } }
  const params = new URLSearchParams();
  for (const k of Object.keys(req.query)) {
    if (k.toLowerCase() === 'apikey' || !/^[a-z_]{1,20}$/.test(k)) continue;
    const v = String(req.query[k]);
    if (!TD_PARAM_RE.test(v)) return res.status(400).json({ error: 'bad parameter' });
    params.set(k, v);
  }
  if (params.has('outputsize') && !(parseInt(params.get('outputsize'), 10) <= 5000)) params.set('outputsize', '5000');
  const cacheKey = endpoint + '?' + params.toString();
  const hit = _tdCache.get(cacheKey);
  res.setHeader('Cache-Control', 'no-store');
  if (hit && now - hit.ts < 60000) return res.json(hit.body);
  params.set('apikey', TD_KEY);
  try {
    const data = await fetchJSON(`${TD_ORIGIN}/${endpoint}?${params.toString()}`);
    if (data && data.status !== 'error') { _tdCache.set(cacheKey, { ts: now, body: data }); if (_tdCache.size > 300) _tdCache.delete(_tdCache.keys().next().value); }
    res.json(data);
  } catch(e) {
    res.status(502).json({ error: 'upstream error' });
  }
});

// Yahoo Finance chart proxy — server-side so it works for ALL symbols
// (indices ^GSPC, forex XAUUSD=X/XAGUSD=X/EURUSD=X, futures ES=F/CL=F) without
// browser CORS limits or flaky third-party text proxies.
// GET /yahoo/chart?symbol=XAGUSD=X&interval=1wk&range=5y
function fetchYahoo(symbol, interval, range) {
  return new Promise((resolve, reject) => {
    const host = 'query1.finance.yahoo.com';
    const path = '/v8/finance/chart/' + encodeURIComponent(symbol) +
                 '?interval=' + encodeURIComponent(interval) + '&range=' + encodeURIComponent(range);
    const opts = {
      host: host, path: path, method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36',
        'Accept': 'application/json'
      }
    };
    const r = https.request(opts, resp => {
      let body = '';
      resp.on('data', d => body += d);
      resp.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    r.on('error', reject);
    r.setTimeout(12000, function () { r.destroy(); reject(new Error('timeout')); });
    r.end();
  });
}

// Shared cache: ONE Yahoo fetch per symbol+interval+range for ALL users (10 users on the same stock = 1 upstream call),
// concurrent identical requests share the same in-flight fetch, and a stale copy is served if Yahoo fails.
const _chartCache = new Map();      // key -> { ts, ttl, body }
const _chartInflight = new Map();   // key -> Promise<body>
const CHART_CACHE_MAX = 400;
function chartTtlMs(interval) {
  if (/^(1m|2m|5m|15m|30m|60m|90m|1h)$/.test(interval)) return 60 * 1000;   // intraday: fresh within a minute
  if (interval === '1d' || interval === '5d') return 2 * 60 * 1000;
  return 30 * 60 * 1000;                                                   // weekly / monthly bars barely move
}
app.get('/yahoo/chart', async (req, res) => {
  const symbol   = (req.query.symbol || '').trim();
  const interval = (req.query.interval || '1d').trim();
  const range    = (req.query.range || '1y').trim();
  if (!symbol) return res.status(400).json({ error: 'symbol required' });
  if (symbol.length > 24 || !/^[A-Za-z0-9.=^\-_]+$/.test(symbol)) return res.status(400).json({ error: 'bad symbol' });
  const key = symbol + '|' + interval + '|' + range, ttl = chartTtlMs(interval), now = Date.now();
  const sendBody = (body, ts) => {
    // the browser may reuse it for a fraction of the TTL (no request at all), then revalidate
    const browserAge = Math.min(300, Math.floor(ttl / 4000));
    res.setHeader('Cache-Control', 'public, max-age=' + browserAge);
    res.setHeader('X-Cache-Age', String(Math.floor((Date.now() - ts) / 1000)));
    res.type('application/json').send(body);
  };
  const hit = _chartCache.get(key);
  if (hit && now - hit.ts < ttl) return sendBody(hit.body, hit.ts);
  try {
    let p = _chartInflight.get(key);
    if (!p) {
      p = fetchYahoo(symbol, interval, range).then(data => {
        if (!data || !data.chart || !data.chart.result || !data.chart.result[0]) throw new Error('no data');
        const body = JSON.stringify(data);
        _chartCache.set(key, { ts: Date.now(), ttl: ttl, body: body });
        if (_chartCache.size > CHART_CACHE_MAX) _chartCache.delete(_chartCache.keys().next().value);
        return body;
      }).finally(() => { _chartInflight.delete(key); });
      _chartInflight.set(key, p);
    }
    const body = await p;
    sendBody(body, Date.now());
  } catch (e) {
    if (hit) { res.setHeader('Cache-Control', 'no-store'); return res.type('application/json').send(hit.body); }   // stale beats nothing
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: 'upstream error' });
  }
});

// ── SYMBOL SEARCH (the whole market, not only the static list) ─────────────────
// GET /api/symbol-search?q=ADTN → matches from Yahoo's search: stocks, ETFs, indices, futures, crypto, FX.
// Public + cached (10 min per query) + per-IP rate limit. Options / mutual funds / odd listings are dropped.
const _ssCache = new Map();            // q -> { ts, data }
const _ssRate = new Map();             // ip -> { n, t }
const SS_TYPES = { EQUITY: 'מניה', ETF: 'קרן סל', INDEX: 'מדד', FUTURE: 'חוזה עתידי', CRYPTOCURRENCY: 'קריפטו', CURRENCY: 'מט"ח' };
app.get('/api/symbol-search', async (req, res) => {
  const ip = req.ip || 'x';   // trust proxy = 1: the real client address; the X-Forwarded-For header itself can be forged
  const now = Date.now(), rl = _ssRate.get(ip);
  if (rl && now - rl.t < 60000) { if (++rl.n > 60) return res.status(429).json({ error: 'rate' }); }
  else _ssRate.set(ip, { n: 1, t: now });
  if (_ssRate.size > 5000) { for (const k of Array.from(_ssRate.keys())) { if (now - _ssRate.get(k).t > 60000) _ssRate.delete(k); } }
  const q = String(req.query.q || '').trim().slice(0, 40);
  if (q.length < 2 || !/^[\w .\-^=&\u0590-\u05FF"'!]+$/.test(q)) return res.json({ items: [] });
  res.setHeader('Cache-Control', 'public, max-age=300');
  const key = q.toLowerCase(), hit = _ssCache.get(key);
  if (hit && now - hit.ts < 10 * 60 * 1000) return res.json({ items: hit.data });
  try {
    const r = await httpsGetRaw('query2.finance.yahoo.com',
      '/v1/finance/search?q=' + encodeURIComponent(q) + '&quotesCount=14&newsCount=0&listsCount=0&enableFuzzyQuery=false',
      { 'User-Agent': YH_UA, 'Accept': 'application/json' }, 7000);
    if (r.status !== 200) throw new Error('http-' + r.status);
    const quotes = (JSON.parse(r.body).quotes || []);
    const seen = {}, items = [];
    quotes.forEach(x => {
      if (!x || !x.symbol || !SS_TYPES[x.quoteType] || seen[x.symbol]) return;
      if (!/^[A-Z0-9.\-^=]{1,15}$/.test(x.symbol)) return;
      // dated futures contracts (NQZ26.CME ...) are noise: the continuous contract (NQ=F) is enough
      if (x.quoteType === 'FUTURE' && !/=F$/.test(x.symbol)) return;
      seen[x.symbol] = 1;
      const fut = /^([A-Z0-9]+)=F$/.exec(x.symbol);
      items.push({
        sym: x.symbol, short: fut ? fut[1] + '1!' : x.symbol.replace(/\.TA$/, ''),
        name: (x.longname || x.shortname || x.symbol).slice(0, 70),
        typeLabel: SS_TYPES[x.quoteType], exch: (x.exchDisp || x.exchange || '').toString().slice(0, 18), qt: x.quoteType
      });
    });
    _ssCache.set(key, { ts: now, data: items });
    if (_ssCache.size > 500) _ssCache.delete(_ssCache.keys().next().value);
    res.json({ items: items });
  } catch (e) {
    console.error('[Search] error', q, e.message);
    res.status(502).json({ items: [], error: 'upstream' });
  }
});

// ── STOCK DETAILS PANEL ────────────────────────────────────────────
// GET /api/stock/details?symbol=WGS  → everything the sidebar "stock card" shows:
// live price/change/market state, volume vs 30D avg, news, key stats (market cap, P/E, dividend,
// next earnings...), EPS/revenue charts, dividend history, performance, a TradingView-style
// technical rating (computed here from daily bars) and the analyst rating.
// Public + cached (5 min) + per-IP rate limit; Yahoo is best-effort so every section may be null.
const _detCache = new Map();           // sym -> { ts, data }
const DET_TTL = 5 * 60 * 1000;
const _detRate = new Map();            // ip -> { n, t }

function rw(o) { return (o && typeof o === 'object') ? (o.raw != null ? o.raw : null) : (o == null ? null : o); }
function num(x) { return (typeof x === 'number' && isFinite(x)) ? x : null; }

function yhGetJSON(host, pathStr, auth) {
  const headers = { 'User-Agent': YH_UA, 'Accept': 'application/json' };
  if (auth && auth.cookie) headers['Cookie'] = auth.cookie;
  return httpsGetRaw(host, pathStr, headers, 9000).then(r => {
    if (r.status === 401 || r.status === 403) { const e = new Error('auth'); e.auth = true; throw e; }
    if (r.status !== 200) throw new Error('http-' + r.status);
    return JSON.parse(r.body);
  });
}

async function yhQuoteSummary(sym, modules) {
  let auth = await yahooAuth(false);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const p = '/v10/finance/quoteSummary/' + encodeURIComponent(sym) + '?modules=' + modules + '&crumb=' + encodeURIComponent(auth.crumb);
      const j = await yhGetJSON('query2.finance.yahoo.com', p, auth);
      return (j.quoteSummary && j.quoteSummary.result && j.quoteSummary.result[0]) || null;
    } catch (e) {
      if (e.auth && attempt === 0) { auth = await yahooAuth(true); continue; }
      throw e;
    }
  }
  return null;
}

// ---- indicators (daily closes) ----
function emaArr(v, p) {
  const k = 2 / (p + 1), out = [];
  let prev = null;
  for (let i = 0; i < v.length; i++) {
    if (i < p - 1) { out.push(null); continue; }
    if (prev == null) { let s = 0; for (let j = i - p + 1; j <= i; j++) s += v[j]; prev = s / p; }
    else prev = v[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}
function smaAt(v, p) { if (v.length < p) return null; let s = 0; for (let i = v.length - p; i < v.length; i++) s += v[i]; return s / p; }
function rsiAt(c, p) {
  if (c.length < p + 1) return null;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; if (d >= 0) g += d; else l -= d; }
  g /= p; l /= p;
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (p - 1) + (d > 0 ? d : 0)) / p;
    l = (l * (p - 1) + (d < 0 ? -d : 0)) / p;
  }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}

function technicalRating(bars) {
  const c = bars.map(b => b.close), h = bars.map(b => b.high), lo = bars.map(b => b.low);
  const n = c.length;
  if (n < 30) return null;
  const px = c[n - 1];
  const vote = (name, v, buy, sell) => ({ name: name, value: v, v: buy ? 1 : (sell ? -1 : 0) });
  const ma = [];
  [10, 20, 30, 50, 100, 200].forEach(p => {
    const s = smaAt(c, p);
    if (s != null) ma.push(vote('SMA' + p, s, px > s, px < s));
    const e = emaArr(c, p), ev = e[n - 1];
    if (ev != null) ma.push(vote('EMA' + p, ev, px > ev, px < ev));
  });
  const osc = [];
  const rsi = rsiAt(c, 14);
  if (rsi != null) osc.push(vote('RSI(14)', rsi, rsi < 30, rsi > 70));
  // Stochastic %K(14,3,3)
  if (n >= 20) {
    const k = [];
    for (let i = 13; i < n; i++) {
      let hh = -Infinity, ll = Infinity;
      for (let j = i - 13; j <= i; j++) { if (h[j] > hh) hh = h[j]; if (lo[j] < ll) ll = lo[j]; }
      k.push(hh === ll ? 50 : (c[i] - ll) / (hh - ll) * 100);
    }
    const sm = (a, p) => a.map((_, i) => i < p - 1 ? null : a.slice(i - p + 1, i + 1).reduce((s, x) => s + x, 0) / p).filter(x => x != null);
    const kk = sm(sm(k, 3), 3);
    if (kk.length) { const sv = kk[kk.length - 1]; osc.push(vote('Stoch', sv, sv < 20, sv > 80)); }
  }
  // CCI(20)
  if (n >= 20) {
    const tp = bars.map(b => (b.high + b.low + b.close) / 3);
    const w = tp.slice(-20), m = w.reduce((s, x) => s + x, 0) / 20;
    const md = w.reduce((s, x) => s + Math.abs(x - m), 0) / 20;
    if (md > 0) { const cci = (tp[n - 1] - m) / (0.015 * md); osc.push(vote('CCI(20)', cci, cci < -100, cci > 100)); }
  }
  // MACD(12,26,9)
  const e12 = emaArr(c, 12), e26 = emaArr(c, 26);
  const macd = c.map((_, i) => (e12[i] != null && e26[i] != null) ? e12[i] - e26[i] : null).filter(x => x != null);
  if (macd.length >= 10) {
    const sig = emaArr(macd, 9), m1 = macd[macd.length - 1], s1 = sig[sig.length - 1];
    if (s1 != null) osc.push(vote('MACD', m1, m1 > s1, m1 < s1));
  }
  // Momentum(10)
  if (n > 10) { const mom = c[n - 1] - c[n - 11]; osc.push(vote('Momentum', mom, mom > 0, mom < 0)); }
  // Williams %R(14)
  if (n >= 14) {
    let hh = -Infinity, ll = Infinity;
    for (let j = n - 14; j < n; j++) { if (h[j] > hh) hh = h[j]; if (lo[j] < ll) ll = lo[j]; }
    if (hh !== ll) { const wr = (hh - c[n - 1]) / (hh - ll) * -100; osc.push(vote('Williams %R', wr, wr < -80, wr > -20)); }
  }
  const sum = a => a.reduce((s, x) => s + x.v, 0);
  const rate = (a) => {
    if (!a.length) return { score: 0, key: 'neutral' };
    const sc = sum(a) / a.length;
    return { score: +sc.toFixed(2), key: sc >= 0.5 ? 'strong_buy' : (sc >= 0.1 ? 'buy' : (sc > -0.1 ? 'neutral' : (sc > -0.5 ? 'sell' : 'strong_sell'))) };
  };
  const cnt = (a, s) => a.filter(x => x.v === s).length;
  const all = ma.concat(osc);
  return {
    overall: rate(all), ma: rate(ma), osc: rate(osc),
    counts: {
      ma: { buy: cnt(ma, 1), neutral: cnt(ma, 0), sell: cnt(ma, -1) },
      osc: { buy: cnt(osc, 1), neutral: cnt(osc, 0), sell: cnt(osc, -1) }
    }
  };
}

function perfFromBars(bars) {
  const n = bars.length;
  if (n < 6) return null;
  const px = bars[n - 1].close;
  const back = (k) => (n > k ? (px / bars[n - 1 - k].close - 1) * 100 : null);
  const yr = new Date().getUTCFullYear();
  let ytd = null;
  for (let i = 0; i < n; i++) { if (parseInt(bars[i].time.slice(0, 4), 10) === yr) { const base = i > 0 ? bars[i - 1].close : bars[i].open; ytd = (px / base - 1) * 100; break; } }
  return { w1: back(5), m1: back(21), m3: back(63), m6: back(126), ytd: ytd, y1: n > 200 ? (px / bars[0].close - 1) * 100 : null };
}

async function fetchDividendHistory(sym, div) {
  try {
    const p = '/v8/finance/chart/' + encodeURIComponent(sym) + '?interval=1mo&range=5y&events=div';
    const j = await yhGetJSON('query1.finance.yahoo.com', p, null);
    const ev = j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].events && j.chart.result[0].events.dividends;
    if (!ev) return [];
    return Object.keys(ev).map(k => ({ date: new Date(ev[k].date * 1000).toISOString().slice(0, 10), amount: ev[k].amount / div }))
      .sort((a, b) => a.date < b.date ? -1 : 1);
  } catch (e) { return []; }
}

async function fetchStockNews(sym) {
  try {
    const p = '/v1/finance/search?q=' + encodeURIComponent(sym) + '&newsCount=6&quotesCount=0';
    const j = await yhGetJSON('query2.finance.yahoo.com', p, null);
    return (j.news || []).slice(0, 5).map(n => ({ title: n.title, publisher: n.publisher, link: n.link, ts: n.providerPublishTime ? n.providerPublishTime * 1000 : null }));
  } catch (e) { return []; }
}

async function buildStockDetails(sym) {
  const out = { symbol: sym, ts: Date.now() };
  const [chartJ, qs, news] = await Promise.all([
    fetchYahoo(sym, '1d', '1y').catch(() => null),
    yhQuoteSummary(sym, 'price,summaryDetail,defaultKeyStatistics,financialData,assetProfile,calendarEvents,earnings,recommendationTrend').catch(() => null),
    fetchStockNews(sym)
  ]);
  const meta = chartJ && chartJ.chart && chartJ.chart.result && chartJ.chart.result[0] && chartJ.chart.result[0].meta || {};
  const bars = barsFromYahoo(chartJ);
  const pr = (qs && qs.price) || {}, sd = (qs && qs.summaryDetail) || {}, ks = (qs && qs.defaultKeyStatistics) || {};
  const fd = (qs && qs.financialData) || {}, ap = (qs && qs.assetProfile) || {}, ce = (qs && qs.calendarEvents) || {};
  const cur = pr.currency || meta.currency || (sym.endsWith('.TA') ? 'ILA' : 'USD');
  // TASE is quoted in agorot (ILA) — kept as-is, exactly like the app's chart and TradingView.
  const div = 1;
  const cs = cur === 'ILA' ? '' : (CURR_SYMBOL[cur] || (cur + ' '));
  const P = (x) => { const v = num(rw(x)); return v == null ? null : v / div; };

  const last = bars.length ? bars[bars.length - 1] : null;
  const price = P(pr.regularMarketPrice) != null ? P(pr.regularMarketPrice) : (num(meta.regularMarketPrice) != null ? meta.regularMarketPrice / div : (last ? last.close / div : null));
  const prev = P(pr.regularMarketPreviousClose) != null ? P(pr.regularMarketPreviousClose) : (num(meta.chartPreviousClose) != null ? meta.chartPreviousClose / div : (bars.length > 1 ? bars[bars.length - 2].close / div : null));
  out.currency = cs;
  out.currencyCode = cur;
  out.name = pr.longName || pr.shortName || meta.longName || meta.shortName || sym;
  out.exchange = pr.exchangeName || meta.fullExchangeName || meta.exchangeName || '';
  out.sector = ap.sector || null; out.industry = ap.industry || null;
  out.website = ap.website || null; out.employees = num(ap.fullTimeEmployees);
  out.summary = ap.longBusinessSummary ? String(ap.longBusinessSummary).slice(0, 420) : null;
  out.price = price;
  out.prevClose = prev;
  out.change = (price != null && prev != null) ? price - prev : null;
  out.changePct = (price != null && prev) ? (price / prev - 1) * 100 : null;
  out.marketState = pr.marketState || null;      // REGULAR / PRE / POST / CLOSED ...
  const pm = P(pr.preMarketPrice), po = P(pr.postMarketPrice);
  out.extPrice = out.marketState === 'PRE' ? pm : (out.marketState === 'POST' || out.marketState === 'POSTPOST' ? po : null);
  out.extChangePct = out.marketState === 'PRE' ? num(rw(pr.preMarketChangePercent)) : (po != null ? num(rw(pr.postMarketChangePercent)) : null);
  if (out.extChangePct != null) out.extChangePct *= 100;

  // volume vs 30-day average (computed from daily bars so the label is honest)
  const vToday = num(rw(pr.regularMarketVolume)) != null ? rw(pr.regularMarketVolume) : (last ? last.volume : null);
  let vAvg = null;
  if (bars.length > 31) { let s = 0; for (let i = bars.length - 31; i < bars.length - 1; i++) s += bars[i].volume || 0; vAvg = s / 30; }
  out.volume = vToday; out.avgVolume30 = vAvg;

  out.stats = {
    marketCap: num(rw(pr.marketCap)) != null ? rw(pr.marketCap) : num(rw(sd.marketCap)),
    pe: num(rw(sd.trailingPE)), forwardPE: num(rw(sd.forwardPE)) != null ? rw(sd.forwardPE) : num(rw(ks.forwardPE)),
    eps: num(rw(ks.trailingEps)), beta: num(rw(sd.beta)) != null ? rw(sd.beta) : num(rw(ks.beta)),
    dividendYield: num(rw(sd.dividendYield)) != null ? rw(sd.dividendYield) * 100 : null,
    dividendRate: P(sd.dividendRate), payoutRatio: num(rw(sd.payoutRatio)) != null ? rw(sd.payoutRatio) * 100 : null,
    exDividend: rw(ce.exDividendDate) ? new Date(rw(ce.exDividendDate) * 1000).toISOString().slice(0, 10) : null,
    hi52: P(sd.fiftyTwoWeekHigh), lo52: P(sd.fiftyTwoWeekLow),
    priceToBook: num(rw(ks.priceToBook)), sharesOut: num(rw(ks.sharesOutstanding)), floatShares: num(rw(ks.floatShares)),
    revenue: num(rw(fd.totalRevenue)), netIncome: num(rw(ks.netIncomeToCommon)),
    profitMargin: num(rw(fd.profitMargins)) != null ? rw(fd.profitMargins) * 100 : null,
    roe: num(rw(fd.returnOnEquity)) != null ? rw(fd.returnOnEquity) * 100 : null,
    debtToEquity: num(rw(fd.debtToEquity)),
    currentRatio: num(rw(fd.currentRatio)),
    shortPercent: num(rw(ks.shortPercentOfFloat)) != null ? rw(ks.shortPercentOfFloat) * 100 : null
  };
  if (out.stats.hi52 == null && bars.length) { out.stats.hi52 = Math.max.apply(null, bars.map(b => b.high)) / div; out.stats.lo52 = Math.min.apply(null, bars.map(b => b.low)) / div; }

  const ed = ce.earnings && ce.earnings.earningsDate && ce.earnings.earningsDate[0];
  out.nextEarnings = ed && rw(ed) ? new Date(rw(ed) * 1000).toISOString().slice(0, 10) : null;

  // earnings charts
  const er = qs && qs.earnings;
  out.epsQuarterly = [];
  out.financialsYearly = [];
  if (er && er.earningsChart && Array.isArray(er.earningsChart.quarterly)) {
    out.epsQuarterly = er.earningsChart.quarterly.map(q => ({ q: q.date, actual: num(rw(q.actual)), estimate: num(rw(q.estimate)) }));
  }
  if (er && er.financialsChart && Array.isArray(er.financialsChart.yearly)) {
    out.financialsYearly = er.financialsChart.yearly.map(y => ({ y: y.date, revenue: num(rw(y.revenue)), earnings: num(rw(y.earnings)) }));
  }

  // analysts
  const rt = qs && qs.recommendationTrend && qs.recommendationTrend.trend && qs.recommendationTrend.trend[0];
  out.analysts = {
    key: fd.recommendationKey || null,            // strong_buy | buy | hold | sell | strong_sell
    mean: num(rw(fd.recommendationMean)),         // 1 (strong buy) .. 5 (strong sell)
    count: num(rw(fd.numberOfAnalystOpinions)),
    targetMean: P(fd.targetMeanPrice), targetHigh: P(fd.targetHighPrice), targetLow: P(fd.targetLowPrice),
    trend: rt ? { strongBuy: rt.strongBuy || 0, buy: rt.buy || 0, hold: rt.hold || 0, sell: rt.sell || 0, strongSell: rt.strongSell || 0 } : null
  };

  out.perf = perfFromBars(bars);
  out.technical = bars.length ? technicalRating(bars) : null;
  out.dividends = (out.stats.dividendYield || out.stats.dividendRate) ? await fetchDividendHistory(sym, div) : [];
  out.news = news;
  return out;
}

app.get('/api/stock/details', async (req, res) => {
  const ip = req.ip || (req.connection && req.connection.remoteAddress) || 'x';
  const now = Date.now(), rl = _detRate.get(ip);
  if (rl && now - rl.t < 60000) { if (++rl.n > 40) return res.status(429).json({ error: 'rate' }); }
  else _detRate.set(ip, { n: 1, t: now });
  if (_detRate.size > 5000) { for (const k of Array.from(_detRate.keys())) { if (now - _detRate.get(k).t > 60000) _detRate.delete(k); } }

  const sym = String(req.query.symbol || '').trim().toUpperCase();
  if (!/^[A-Z0-9.\-^=]{1,15}$/.test(sym)) return res.status(400).json({ error: 'bad symbol' });
  res.setHeader('Cache-Control', 'public, max-age=120');   // server cache is 5 min; the browser may reuse it for 2
  if (c && now - c.ts < DET_TTL) return res.json(c.data);
  try {
    const data = await buildStockDetails(sym);
    _detCache.set(sym, { ts: now, data: data });
    if (_detCache.size > 400) _detCache.delete(_detCache.keys().next().value);
    res.json(data);
  } catch (e) {
    console.error('[Details] error', sym, e.message);
    res.setHeader('Cache-Control', 'no-store');   // never let the browser cache an error
    res.status(502).json({ error: 'upstream error' });
  }
});

// ── AUTO TRADING (admin only) ──────────────────────────────────────────────────
// Two simulated 100,000$ portfolios run on the server (see autotrade.js): "paper" mirrors every published entry signal,
// "shadow" decides on its own from many indicators. Nothing here ever places a real order.
let AutoTrade = null;
try { AutoTrade = require('./autotrade.js'); } catch (e) { console.error('[Auto] could not load autotrade.js:', e.message); }
const AUTO_FILE = path.join(__dirname, 'auto-state.json');
const _autoSaveT = {};
const autoEngine = AutoTrade ? AutoTrade.createEngine({ onChange: (mode) => scheduleAutoSave(mode) }) : null;
const SHADOW_MIN_SCORE = parseInt(process.env.SHADOW_MIN_SCORE || '60', 10);
const SHADOW_COOLDOWN_MS = 7 * 24 * 3600 * 1000;
const AUTO_SUMMARY_MIN = 23 * 60 + 15;   // daily summary push at 23:15 Israel time, Mon–Fri

function scheduleAutoSave(mode) {
  clearTimeout(_autoSaveT[mode]);
  _autoSaveT[mode] = setTimeout(() => { saveAuto(mode).catch(e => console.error('[Auto] save error:', e.message)); }, 4000);
}
async function saveAuto(mode) {
  if (!autoEngine) return;
  const st = autoEngine.exportMode(mode);
  if (supabase) {
    const key = '__auto_' + mode + '__';
    const { error } = await supabase.from('signals').upsert({ key: key, ts: 0, sym: '__auto__', payload: { key: key, state: st } }, { onConflict: 'key' });
    if (error) console.error('[Auto] DB save error:', error.message);
    return;
  }
  let all = {};
  try { all = JSON.parse(fs.readFileSync(AUTO_FILE, 'utf8')); } catch (e) { all = {}; }
  all[mode] = st;
  try { fs.writeFileSync(AUTO_FILE, JSON.stringify(all)); } catch (e) {}
}
async function loadAuto() {
  if (!autoEngine) return;
  try {
    if (supabase) {
      const { data, error } = await supabase.from('signals').select('key,payload').in('key', ['__auto_paper__', '__auto_shadow__']);
      if (error) { console.error('[Auto] DB load error:', error.message); return; }
      (data || []).forEach(r => { if (r.payload && r.payload.state) autoEngine.load(r.key === '__auto_paper__' ? 'paper' : 'shadow', r.payload.state); });
    } else {
      let all = {}; try { all = JSON.parse(fs.readFileSync(AUTO_FILE, 'utf8')); } catch (e) {}
      AutoTrade.MODES.forEach(m => { if (all[m]) autoEngine.load(m, all[m]); });
    }
    // one-time cleanup: positions opened before the market-hours rule were opened with the market closed and never really existed
    AutoTrade.MODES.forEach(m => { if (!autoEngine.state[m].mktGate) { autoEngine.reset(m, 0); console.log('[Auto] reset', m, '(opened outside market hours)'); } });
    console.log('[Auto] loaded — paper:', autoEngine.state.paper.trades.length, 'trades · shadow:', autoEngine.state.shadow.trades.length, 'trades');
  } catch (e) { console.error('[Auto] load exception:', e.message); }
}
const autoUsStock = (sym) => !!sym && !/\.TA$/i.test(sym) && !isIndexSym(sym) && !/=[FX]$|-USD$|^\^/.test(sym);

// US regular session: Mon–Fri 09:30–16:00 New York time (16:30–23:00 Israel). Simulated positions are opened and managed ONLY
// while it is open — outside it Yahoo just repeats the last close, and nothing can really be bought.
const US_HOLIDAYS = new Set(['2026-12-25', '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24']);
function usMarketOpen(ts) {
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(ts || Date.now())).forEach(x => { p[x.type] = x.value; });
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  if (US_HOLIDAYS.has(p.year + '-' + p.month + '-' + p.day)) return false;
  const min = (parseInt(p.hour, 10) % 24) * 60 + parseInt(p.minute, 10);
  return min >= 9 * 60 + 30 && min < 16 * 60;
}

// PAPER: every published entry signal that is still live (not stopped / not at target) is mirrored as a position at the
// signal's own entry / stop / target, stamped with the signal's own publish time. Runs after every scan and every minute,
// so signals that were already on the board (before this feature, or before a restart) are picked up too.
function autoPaperOpen(sig) {
  if (!autoEngine || !sig || !autoUsStock(sig.sym) || !sig.tracked || sig.planOnly || sig.exit) return null;
  if (sig.direction !== 'long' && sig.direction !== 'short') return null;
  const now = Date.now(), lp = sig.lastPrice;
  // only with a live price from the open market, still near the signal's entry level and not past its stop / target
  if (lp == null || !isFinite(lp) || now - (sig.lastPriceTs || 0) > 10 * 60 * 1000) return null;
  if (Math.abs(lp - sig.entry) / sig.entry > 0.015) return null;
  if (sig.direction === 'long' ? (lp <= sig.stop || lp >= sig.target) : (lp >= sig.stop || lp <= sig.target)) return null;
  if ((sig.ts || 0) < autoEngine.floorTs('paper')) return null;
  const t = autoEngine.openTrade('paper', {
    sym: sig.sym, dir: sig.direction, entry: sig.entry, stop: sig.stop, target: sig.target,
    setup: sig.setup, setupHe: SETUP_HE[sig.setup] || sig.setup, source: 'signal', kind: 'confirmed', sigKey: sig.key,
    why: ['נפתח אוטומטית: איתות כניסה מאושר של הסורק (' + (SETUP_HE[sig.setup] || sig.setup) + ')'], now: now
  });
  if (t) {
    t.lastPrice = lp; t.lastTs = now;
    console.log('[Auto] PAPER open', t.sym, t.dir, 'entry', t.entry, 'stop', t.stop, 'target', t.target, 'shares', t.shares);
  }
  return t;
}
function autoPaperSync() {
  if (!autoEngine || autoEngine.state.paper.frozen || !usMarketOpen()) return 0;
  let n = 0;
  _sigStore.forEach(s => { try { if (autoPaperOpen(s)) n++; } catch (e) { console.error('[Auto] paper error', s && s.sym, e.message); } });
  if (n) console.log('[Auto] PAPER synced', n, 'signal(s)');
  return n;
}

// SHADOW: free-hand decision. Weekly RSI / MACD / ADX / volume / relative strength vs S&P 500 / a quick back-test of the
// scanner setups on this very stock / the shadow's own results per setup → one score. Needs score >= SHADOW_MIN_SCORE and
// a reward of at least 1:2 measured from the REAL fill price.
const _btCache = new Map();   // sym|dir -> { day, bt }
let _spx = { ts: 0, ret13: null };
async function spxRet13() {
  if (Date.now() - _spx.ts < 6 * 3600e3) return _spx.ret13;
  try {
    const b = barsFromYahoo(await fetchYahoo('^GSPC', '1wk', '2y')), n = b.length;
    _spx = { ts: Date.now(), ret13: n > 14 ? b[n - 1].close / b[n - 14].close - 1 : null };
  } catch (e) { _spx.ts = Date.now() - 5 * 3600e3; }
  return _spx.ret13;
}
async function autoShadowConsider(sym, bars, a, price) {
  if (!autoEngine || !NTScanner || autoEngine.state.shadow.frozen || !usMarketOpen() || !autoUsStock(sym)) return;
  const cand = AutoTrade.extractCandidate(a, price);
  if (!cand) return;
  const dayKey = autoEngine.dayKeyIL(Date.now());
  let earn = null; try { earn = await fetchEarningsDate(sym); } catch (e) {}
  if (inEarnBlackout(earn)) return;
  const ind = AutoTrade.computeIndicators(bars);
  const spx = ind.ret13 != null ? await spxRet13() : null;
  const rsDiff = (ind.ret13 != null && spx != null) ? ind.ret13 - spx : null;
  const own = autoEngine.ownSetupStat('shadow', cand.setup, cand.dir);
  if (AutoTrade.shadowScore(cand, ind, rsDiff, null, own).score < 35) return;      // not worth the back-test
  const ck = sym + '|' + cand.dir;
  let bt = (_btCache.get(ck) || {}).day === dayKey ? _btCache.get(ck).bt : null;
  if (!bt) { bt = AutoTrade.backtestSymbol(bars, NTScanner.analyze, cand.dir); _btCache.set(ck, { day: dayKey, bt: bt }); if (_btCache.size > 600) _btCache.delete(_btCache.keys().next().value); }
  let c = cand, res = AutoTrade.shadowScore(c, ind, rsDiff, bt, own);
  // high conviction: take the tighter-stop variant when the scanner offers one (same 1000$ risk, more shares, farther target)
  if (res.score >= 70 && cand.aggr && cand.aggr.stop != null && cand.aggr.target != null) {
    const c2 = Object.assign({}, cand, { stop: cand.aggr.stop, target: cand.aggr.target });
    const r2 = AutoTrade.shadowScore(c2, ind, rsDiff, bt, own);
    if (r2.rr >= 2 && r2.score >= res.score) { c = c2; res = r2; res.why.push('סטופ קצר (אגרסיבי) כי הביטחון גבוה'); }
  }
  if (res.score < SHADOW_MIN_SCORE || res.rr < 2) return;
  const t = autoEngine.openTrade('shadow', {
    sym: sym, dir: c.dir, entry: c.entry, stop: c.stop, target: c.target, setup: c.setup,
    setupHe: c.setup === 'supply_zone' ? 'אזור קונים שנפרץ' : (SETUP_HE[c.setup] || c.setup), kind: c.kind, source: 'shadow',
    score: res.score, why: res.why, minRR: 2, cooldownMs: SHADOW_COOLDOWN_MS, now: Date.now()
  });
  if (t) console.log('[Auto] SHADOW open', t.sym, t.dir, 'score', res.score, 'entry', t.entry, 'stop', t.stop, 'target', t.target, 'shares', t.shares);
}

// every minute: live prices of the open simulated positions → stop / target
let _autoTrackBusy = false;
async function trackAutoTrades() {
  if (!autoEngine || _autoTrackBusy || !usMarketOpen()) return;
  const syms = autoEngine.openSymbols();
  if (!syms.length) return;
  _autoTrackBusy = true;
  try {
    const px = {};
    for (let i = 0; i < syms.length; i += 5) {
      await Promise.all(syms.slice(i, i + 5).map(async (sym) => {
        try {
          const j = await fetchYahoo(sym, '1m', '1d');
          const m = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
          if (m && typeof m.regularMarketPrice === 'number' && isFinite(m.regularMarketPrice)) px[sym] = m.regularMarketPrice;
        } catch (e) { /* keep the last known price */ }
      }));
    }
    autoEngine.mark(px, Date.now()).forEach(c => console.log('[Auto] ' + c.mode.toUpperCase() + ' close', c.trade.sym, c.trade.exitType, 'pnl', c.trade.pnl));
  } finally { _autoTrackBusy = false; }
}

// daily summary push (admin devices only)
function nowIL() {
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date()).forEach(x => { p[x.type] = x.value; });
  return { wd: p.weekday, min: (parseInt(p.hour, 10) % 24) * 60 + parseInt(p.minute, 10) };
}
async function sendAutoSummary() {
  if (!autoEngine || !_pushReady) return 0;
  const body = autoEngine.dailyText(Date.now());
  const payload = { title: 'NexTrade · סיכום מסחר אוטומטי', body: body, tag: 'auto-summary', url: '/index.html?from=home&tab=trades' };
  let sent = 0;
  for (const [uid, list] of Array.from(_pushSubs.entries())) {
    try {
      const u = await getUserById(uid);
      if (u && u.role === 'admin') sent += await pushToSubs(uid, list, payload);
    } catch (e) { console.error('[Auto] summary push error:', e.message); }
  }
  return sent;
}
async function autoTick() {
  if (!autoEngine) return;
  const t = nowIL();
  if (t.wd === 'Sat' || t.wd === 'Sun' || t.min < AUTO_SUMMARY_MIN) return;
  const day = autoEngine.dayKeyIL(Date.now());
  const m = autoEngine.state;
  if (m.paper.lastSummaryDay === day && m.shadow.lastSummaryDay === day) return;
  m.paper.lastSummaryDay = day; m.shadow.lastSummaryDay = day;     // mark first: a crash must never send it twice
  scheduleAutoSave('paper'); scheduleAutoSave('shadow');
  const n = await sendAutoSummary();
  console.log('[Auto] daily summary sent to', n, 'device(s)');
}

// admin API
app.get('/api/auto/state', requireAdmin, (req, res) => {
  if (!autoEngine) return res.status(503).json({ error: 'המסחר האוטומטי אינו זמין' });
  res.setHeader('Cache-Control', 'no-store');
  const now = Date.now();
  res.json({ ok: true, now: now, marketOpen: usMarketOpen(now), minScore: SHADOW_MIN_SCORE, modes: { paper: autoEngine.clientState('paper', now), shadow: autoEngine.clientState('shadow', now) } });
});
app.post('/api/auto/freeze', requireAdmin, (req, res) => {
  const b = req.body || {};
  if (!autoEngine || !AutoTrade.MODES.includes(b.mode)) return res.status(400).json({ error: 'מצב לא תקין' });
  autoEngine.setFrozen(b.mode, b.frozen === true);
  res.json({ ok: true, frozen: autoEngine.state[b.mode].frozen });
});
app.post('/api/auto/reset', requireAdmin, (req, res) => {
  const b = req.body || {};
  if (!autoEngine || !AutoTrade.MODES.includes(b.mode) || b.confirm !== true) return res.status(400).json({ error: 'נדרש אישור' });
  autoEngine.reset(b.mode);
  res.json({ ok: true });
});
app.post('/api/auto/summary-test', requireAdmin, async (req, res) => {
  const n = await sendAutoSummary();
  res.json({ ok: true, sent: n });
});

// ── ERROR HANDLER (last) ───────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('[Express] ' + req.method + ' ' + req.originalUrl + ' →', err && err.stack ? err.stack : err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'שגיאת שרת' });
});

// ── START ──────────────────────────────────────────────────────────
seedAndStart().catch(err => {
  console.error('[NexTrade] FATAL startup error:', err);
  process.exit(1);
});
