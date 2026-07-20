# Course Dashboard — Razorpay + GST receipts

A dashboard for selling 4 courses, taking payment via Razorpay, generating GST receipts
automatically, with an admin panel for editing prices and creating custom payment links
for any amount or course combo.

## What's in here
- `public/index.html` — the storefront (dark terminal-style design, GST breakup shown upfront, 3D-tilt course cards)
- `public/thank-you.html` — page shown after payment, with receipt download
- `public/admin/login.html` + `public/admin/index.html` — password-protected admin dashboard
- `server.js` — backend: creates Razorpay orders/payment links, verifies signatures, builds the PDF receipt
- `courses.json` — your 4 courses — editable via the admin dashboard, or directly
- `.env.example` — copy to `.env` and fill in your real keys

## Step 1 — Your Razorpay credentials
Since you already have Razorpay set up on another site: **you can reuse the same Key ID and
Key Secret here.** Razorpay API keys are tied to your merchant account, not to a domain — no
new account or new keys needed.

1. Log in to your Razorpay Dashboard → **Settings → API Keys**.
2. Copy your **Key ID** (`rzp_test_...` or `rzp_live_...`) and **Key Secret**.
3. There's no separate "sandbox" toggle like some gateways — whichever key you paste into
   `.env` (test or live) determines the mode. Start with test keys.

## Step 2 — Configure
```
cp .env.example .env
```
Fill in `.env`:
- `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` — from Step 1
- `RAZORPAY_WEBHOOK_SECRET` — you'll get this in Step 5 below
- `SITE_URL` — the public URL this backend will run at
- `BASE_PATH` — leave blank normally; set to `/courses` only if mounting under a sub-path (see "Mounting under a sub-path" below)
- `SELLER_NAME`, `SELLER_GSTIN`, `SELLER_ADDRESS` — print on the receipt
- `ADMIN_PASSWORD` — protects your admin dashboard

Edit `courses.json` with your real course info, or do it later from the admin dashboard.
**Prices are GST-EXCLUSIVE** (the base price) — GST is added on top to get what the buyer pays.

## Step 3 — Run locally to test
```
npm install
npm start
```
Visit `http://localhost:3000`. Use Razorpay's test cards (available in their dashboard docs
under Test Mode) to complete a test payment.

**How payment confirmation works (three layers, so nothing gets lost):**
1. **Immediate**: right after checkout, the browser sends Razorpay's signed response to
   `/api/verify-payment`, which cryptographically verifies it before marking the order paid.
2. **Webhook**: Razorpay also calls your `/webhook` endpoint directly — this is the backup
   for the ~3-5% of cases where someone closes the browser before step 1 completes. Needs
   Step 5 below.
3. **Reconciliation**: the thank-you page also directly asks Razorpay for the order's payment
   status as a final fallback, so testing still basically works even before you've set up webhooks.

## Step 4 — Deploy so it's live
Any Node.js host works — Render.com (free tier) is the easiest:
1. Push this folder to a GitHub repo
2. Render.com → New → Web Service → connect the repo
3. Build command `npm install`, start command `npm start`
4. Add all your `.env` values as environment variables in Render's dashboard
5. Deploy, copy your Render URL

## Step 5 — Set up the webhook (important — don't skip)
1. Razorpay Dashboard → **Settings → Webhooks → Add New Webhook**
2. URL: `https://your-render-url.onrender.com/webhook` (or your final public URL)
3. Secret: generate a strong one, paste it into `RAZORPAY_WEBHOOK_SECRET` in your `.env`/Render env vars
4. Active events: check **`payment.captured`** and **`payment_link.paid`**
5. Save

## Mounting under a sub-path (e.g. yoursite.com/courses)
This app can live at the root of its own domain, OR be mounted under a path like `/courses`
on another domain (e.g. your portfolio) via a reverse-proxy rewrite. To do this:
1. Set `BASE_PATH=/courses` in this app's environment (Render)
2. Set `SITE_URL` to the **public-facing domain** (e.g. `https://your-portfolio.vercel.app`), not the Render URL
3. On the other domain's hosting (e.g. Vercel), add a rewrite so `/courses/*` proxies through
   to this app's real Render URL. Ask for the exact config if you need it.
4. Point the Razorpay webhook at the **public-facing** URL: `https://your-portfolio.vercel.app/courses/webhook`

With `BASE_PATH` unset, everything works exactly as if this line never existed — safe default
for local dev or a standalone domain.

## The admin dashboard
Go to `/admin/login.html` and log in with your `ADMIN_PASSWORD`. From there:

- **Edit any course's price and GST rate, any time** — no code, no redeploy.
- **Create a custom payment link for any amount** — a bundle, a discount, a one-off quote.
  Generates a real Razorpay-hosted payment page (`rzp.io/...` or similar) shareable via
  WhatsApp, email, anywhere.
- **Track custom links** — status (Active/Paid/Expired), "Sync status" to check Razorpay
  directly, download the GST receipt once paid.
- **Course sales log** — every storefront purchase, buyer details, receipts.

Admin sessions last 12 hours and live in server memory — restarting the server logs everyone
out. Login is rate-limited (5 wrong attempts = 15 min lockout).

## About the GST receipt
The PDF shows base price, CGST, SGST, and total, using your `.env` seller details. It's a
**payment receipt**, not automatically a compliant formal GST tax invoice — confirm the exact
format requirements with your CA/accountant, since GST treatment can vary by how online
courses are classified.

## Where data is stored
`orders.json`, `custom-links.json`, and `receipts/*.pdf` are simple file-based storage —
fine for moderate volume. Ask if you want to move to a proper database later.

## Files not included on purpose
`node_modules/`, `.env`, and the generated data files above are left out — they're created
when you run `npm install` and `npm start`. Never upload your real `.env` anywhere public.
