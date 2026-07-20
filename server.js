require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PDFDocument = require('pdfkit');
const axios = require('axios');

const app = express();

app.use(express.json({
  verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); }
}));

const PORT = process.env.PORT || 3000;
const RZP_BASE = 'https://api.razorpay.com/v1'; // same endpoint for test & live — the key you use decides the mode
const RZP_KEY_ID = process.env.RAZORPAY_KEY_ID;
const RZP_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;
const RZP_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || '';
const IS_TEST_MODE = (RZP_KEY_ID || '').startsWith('rzp_test_');

const SITE_URL = process.env.SITE_URL || `http://localhost:${PORT}`;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

// BASE lets this whole app live under a sub-path, e.g. "/courses", so it can
// be mounted at https://your-portfolio.vercel.app/courses via a Vercel rewrite,
// while still working normally at the root when BASE_PATH is unset.
const BASE = (process.env.BASE_PATH || '').replace(/\/$/, '');
const PUBLIC_URL = `${SITE_URL}${BASE}`;

const rzpAuth = { username: RZP_KEY_ID, password: RZP_KEY_SECRET };

const COURSES_PATH = path.join(__dirname, 'courses.json');
const ORDERS_PATH = path.join(__dirname, 'orders.json');
const LINKS_PATH = path.join(__dirname, 'custom-links.json');
const RECEIPTS_DIR = path.join(__dirname, 'receipts');
const PUBLIC_DIR = path.join(__dirname, 'public');
if (!fs.existsSync(RECEIPTS_DIR)) fs.mkdirSync(RECEIPTS_DIR);
if (!fs.existsSync(ORDERS_PATH)) fs.writeFileSync(ORDERS_PATH, '{}');
if (!fs.existsSync(LINKS_PATH)) fs.writeFileSync(LINKS_PATH, '{}');

function loadCourses() { return JSON.parse(fs.readFileSync(COURSES_PATH, 'utf-8')); }
function saveCourses(c) { fs.writeFileSync(COURSES_PATH, JSON.stringify(c, null, 2)); }
function loadOrders() { return JSON.parse(fs.readFileSync(ORDERS_PATH, 'utf-8')); }
function saveOrders(o) { fs.writeFileSync(ORDERS_PATH, JSON.stringify(o, null, 2)); }
function loadLinks() { return JSON.parse(fs.readFileSync(LINKS_PATH, 'utf-8')); }
function saveLinks(l) { fs.writeFileSync(LINKS_PATH, JSON.stringify(l, null, 2)); }

function gstBreakup(baseAmount, gstRate) {
  const gstAmount = baseAmount * (gstRate / 100);
  return {
    base: Math.round(baseAmount * 100) / 100,
    gstRate,
    cgst: Math.round((gstAmount / 2) * 100) / 100,
    sgst: Math.round((gstAmount / 2) * 100) / 100,
    totalGst: Math.round(gstAmount * 100) / 100,
    total: Math.round((baseAmount + gstAmount) * 100) / 100
  };
}
const toPaise = (rupees) => Math.round(rupees * 100);

function sendTemplated(res, relPath) {
  let html = fs.readFileSync(path.join(PUBLIC_DIR, relPath), 'utf-8');
  html = html.split('__BASE__').join(BASE);
  res.type('html').send(html);
}

// =========================================================================
// ADMIN AUTH
// =========================================================================
const sessions = new Map();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const loginAttempts = new Map();
const MAX_ATTEMPTS = 5;
const BLOCK_MS = 15 * 60 * 1000;

function requireAdmin(req, res, next) {
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  const expiry = token && sessions.get(token);
  if (!expiry || expiry < Date.now()) {
    return res.status(401).json({ error: 'Not logged in. Please log in again.' });
  }
  next();
}

app.post(`${BASE}/api/admin/login`, (req, res) => {
  const ip = req.ip || 'unknown';
  const attempt = loginAttempts.get(ip);
  if (attempt && attempt.blockedUntil && attempt.blockedUntil > Date.now()) {
    const waitMin = Math.ceil((attempt.blockedUntil - Date.now()) / 60000);
    return res.status(429).json({ error: `Too many attempts. Try again in ${waitMin} minute(s).` });
  }
  const { password } = req.body;
  const provided = Buffer.from(String(password || ''));
  const expected = Buffer.from(String(ADMIN_PASSWORD || ''));
  const match = ADMIN_PASSWORD &&
    provided.length === expected.length &&
    crypto.timingSafeEqual(provided, expected);

  if (!match) {
    const current = loginAttempts.get(ip) || { count: 0 };
    current.count += 1;
    if (current.count >= MAX_ATTEMPTS) {
      current.blockedUntil = Date.now() + BLOCK_MS;
      current.count = 0;
    }
    loginAttempts.set(ip, current);
    return res.status(401).json({ error: 'Wrong password.' });
  }
  loginAttempts.delete(ip);
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, Date.now() + SESSION_TTL_MS);
  res.json({ token });
});

// =========================================================================
// PAGES
// =========================================================================
app.get([`${BASE}`, `${BASE}/`], (req, res) => sendTemplated(res, 'index.html'));
app.get(`${BASE}/thank-you.html`, (req, res) => sendTemplated(res, 'thank-you.html'));
app.get(`${BASE}/admin/login.html`, (req, res) => sendTemplated(res, 'admin/login.html'));
app.get(`${BASE}/admin/index.html`, (req, res) => sendTemplated(res, 'admin/index.html'));
if (BASE) {
  app.get('/', (req, res) => res.redirect(BASE));
}
app.use(BASE || '/', express.static(PUBLIC_DIR, { index: false }));

// =========================================================================
// STOREFRONT API
// =========================================================================
app.get(`${BASE}/api/courses`, (req, res) => {
  const courses = loadCourses().map(c => ({
    ...c,
    image: `${BASE}${c.image}`,
    breakup: gstBreakup(c.price, c.gstRate)
  }));
  res.json(courses);
});

// Step 1: create a Razorpay order server-side, hand the order_id + public key to the browser.
app.post(`${BASE}/api/checkout`, async (req, res) => {
  try {
    const { courseId, name, email, phone } = req.body;
    if (!courseId || !name || !email || !phone) {
      return res.status(400).json({ error: 'courseId, name, email and phone are required.' });
    }
    const course = loadCourses().find(c => c.id === courseId);
    if (!course) return res.status(404).json({ error: 'Course not found.' });

    const breakup = gstBreakup(course.price, course.gstRate);
    const amountPaise = toPaise(breakup.total);

    const response = await axios.post(`${RZP_BASE}/orders`, {
      amount: amountPaise,
      currency: 'INR',
      receipt: `course_${course.id}_${Date.now()}`,
      payment_capture: 1
    }, { auth: rzpAuth });

    const order = response.data;

    const orders = loadOrders();
    orders[order.id] = {
      order_id: order.id,
      courseId: course.id,
      courseTitle: course.title,
      amount: breakup.total,
      amountPaise,
      gstRate: course.gstRate,
      breakup,
      buyer: { name, email, phone },
      status: 'CREATED',
      created_at: new Date().toISOString()
    };
    saveOrders(orders);

    res.json({
      orderId: order.id,
      amountPaise,
      keyId: RZP_KEY_ID,
      courseTitle: course.title,
      testMode: IS_TEST_MODE
    });
  } catch (err) {
    console.error('Checkout error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Could not start payment. Check server logs / Razorpay credentials.' });
  }
});

// Step 2: browser calls this right after Razorpay Checkout's success handler fires,
// with the 3 fields Razorpay returned. We verify them server-side before trusting it —
// the browser could lie, so this signature is the actual proof.
app.post(`${BASE}/api/verify-payment`, (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing payment verification fields.' });
    }

    const expected = crypto
      .createHmac('sha256', RZP_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (expected !== razorpay_signature) {
      console.warn('Payment signature mismatch for order', razorpay_order_id);
      return res.status(400).json({ error: 'Payment could not be verified.' });
    }

    const orders = loadOrders();
    const order = orders[razorpay_order_id];
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    order.status = 'PAID';
    order.payment_id = razorpay_payment_id;
    order.paid_at = new Date().toISOString();
    orders[razorpay_order_id] = order;
    saveOrders(orders);

    if (!fs.existsSync(path.join(RECEIPTS_DIR, `${order.payment_id}.pdf`))) generateReceipt(order);
    res.json({ verified: true });
  } catch (err) {
    console.error('Verify-payment error:', err.message);
    res.status(500).json({ error: 'Server error verifying payment.' });
  }
});

// =========================================================================
// WEBHOOK — authoritative backup in case the browser closes before the
// success handler / verify-payment call completes (Razorpay docs note this
// happens for 3–5% of payments).
// =========================================================================
app.post(`${BASE}/webhook`, (req, res) => {
  try {
    const signature = req.headers['x-razorpay-signature'];
    if (!signature || !req.rawBody || !RZP_WEBHOOK_SECRET) return res.status(400).send('Missing signature');

    const expected = crypto.createHmac('sha256', RZP_WEBHOOK_SECRET).update(req.rawBody).digest('hex');
    if (expected !== signature) return res.status(400).send('Invalid signature');

    const event = req.body;

    if (event.event === 'payment.captured') {
      const payment = event.payload?.payment?.entity;
      const orderId = payment?.order_id;
      const orders = loadOrders();
      const order = orders[orderId];
      if (order && order.status !== 'PAID') {
        order.status = 'PAID';
        order.payment_id = payment.id;
        order.paid_at = new Date().toISOString();
        orders[orderId] = order;
        saveOrders(orders);
        if (!fs.existsSync(path.join(RECEIPTS_DIR, `${order.payment_id}.pdf`))) generateReceipt(order);
      }
    }

    if (event.event === 'payment_link.paid') {
      const plink = event.payload?.payment_link?.entity;
      const payment = event.payload?.payment?.entity;
      const refId = plink?.reference_id;
      const links = loadLinks();
      const link = links[refId];
      if (link && link.status !== 'PAID' && payment) {
        link.status = 'PAID';
        link.payment_id = payment.id;
        link.paid_at = new Date().toISOString();
        links[refId] = link;
        saveLinks(links);
        if (!fs.existsSync(path.join(RECEIPTS_DIR, `${link.payment_id}.pdf`))) {
          generateReceipt({
            payment_id: link.payment_id, courseTitle: link.title,
            buyer: link.buyer, breakup: link.breakup, paid_at: link.paid_at
          });
        }
      }
    }

    res.status(200).send('OK');
  } catch (err) {
    console.error('Webhook error:', err.message);
    res.status(500).send('Server error');
  }
});

// =========================================================================
// GST RECEIPT PDF
// =========================================================================
function generateReceipt(record) {
  const filePath = path.join(RECEIPTS_DIR, `${record.payment_id}.pdf`);
  const doc = new PDFDocument({ margin: 50 });
  doc.pipe(fs.createWriteStream(filePath));

  const seller = {
    name: process.env.SELLER_NAME || 'Your Business Name',
    gstin: process.env.SELLER_GSTIN || 'GSTIN NOT SET',
    address: process.env.SELLER_ADDRESS || 'Your business address'
  };

  doc.fontSize(20).text('Payment Receipt', { align: 'center' });
  doc.moveDown();
  doc.fontSize(10).text(seller.name).text(seller.address).text(`GSTIN: ${seller.gstin}`);
  doc.moveDown();
  doc.fontSize(11);
  doc.text(`Receipt No: ${record.payment_id}`);
  doc.text(`Date: ${new Date(record.paid_at).toLocaleString('en-IN')}`);
  doc.moveDown();
  doc.text(`Billed To: ${record.buyer.name || 'N/A'}`);
  doc.text(`Email: ${record.buyer.email || 'N/A'}`);
  doc.text(`Phone: ${record.buyer.phone || 'N/A'}`);
  doc.moveDown();
  doc.fontSize(12).text('Item', 50, doc.y, { continued: true });
  doc.text('Amount', 400, doc.y);
  doc.moveTo(50, doc.y + 5).lineTo(550, doc.y + 5).stroke();
  doc.moveDown();

  const b = record.breakup;
  doc.fontSize(11).text(record.courseTitle, 50, doc.y, { continued: true });
  doc.text(`Rs. ${b.base.toFixed(2)}`, 400, doc.y);
  doc.moveDown(0.5);
  doc.text(`CGST @ ${(b.gstRate / 2).toFixed(1)}%`, 50, doc.y, { continued: true });
  doc.text(`Rs. ${b.cgst.toFixed(2)}`, 400, doc.y);
  doc.moveDown(0.5);
  doc.text(`SGST @ ${(b.gstRate / 2).toFixed(1)}%`, 50, doc.y, { continued: true });
  doc.text(`Rs. ${b.sgst.toFixed(2)}`, 400, doc.y);
  doc.moveDown(0.5);
  doc.moveTo(50, doc.y).lineTo(550, doc.y).stroke();
  doc.moveDown(0.5);
  doc.fontSize(13).text('Total Paid', 50, doc.y, { continued: true });
  doc.text(`Rs. ${b.total.toFixed(2)}`, 400, doc.y);
  doc.moveDown(2);
  doc.fontSize(9).fillColor('gray').text(
    'This is a system-generated receipt. Note: this document is not a formal GST tax invoice ' +
    'unless the seller details above (name, address, GSTIN) are correctly configured.',
    { width: 500 }
  );
  doc.end();
}

// Fallback reconciliation — in case both the client verify call AND the webhook missed it
// (e.g. webhook not configured yet). Directly asks Razorpay for the order's payments.
app.get(`${BASE}/api/order-status`, async (req, res) => {
  const { order_id } = req.query;
  const orders = loadOrders();
  const order = orders[order_id];
  if (!order) return res.status(404).json({ error: 'Not found' });

  if (order.status !== 'PAID') {
    try {
      const response = await axios.get(`${RZP_BASE}/orders/${order_id}/payments`, { auth: rzpAuth });
      const captured = (response.data.items || []).find(p => p.status === 'captured');
      if (captured) {
        order.status = 'PAID';
        order.payment_id = captured.id;
        order.paid_at = new Date().toISOString();
        orders[order_id] = order;
        saveOrders(orders);
        if (!fs.existsSync(path.join(RECEIPTS_DIR, `${order.payment_id}.pdf`))) generateReceipt(order);
      }
    } catch (err) {
      console.error('Order status reconciliation error:', err.response?.data || err.message);
    }
  }
  res.json({
    status: order.status,
    payment_id: order.payment_id || null,
    receiptReady: order.status === 'PAID' && !!order.payment_id &&
      fs.existsSync(path.join(RECEIPTS_DIR, `${order.payment_id}.pdf`))
  });
});

app.get(`${BASE}/receipt/:paymentId`, (req, res) => {
  const filePath = path.join(RECEIPTS_DIR, `${req.params.paymentId}.pdf`);
  if (!fs.existsSync(filePath)) return res.status(404).send('Receipt not found yet. Try again in a few seconds.');
  res.download(filePath, `receipt-${req.params.paymentId}.pdf`);
});

// =========================================================================
// ADMIN: course price/details editing
// =========================================================================
app.get(`${BASE}/api/admin/courses`, requireAdmin, (req, res) => {
  const courses = loadCourses().map(c => ({ ...c, image: `${BASE}${c.image}`, breakup: gstBreakup(c.price, c.gstRate) }));
  res.json(courses);
});

app.put(`${BASE}/api/admin/courses/:id`, requireAdmin, (req, res) => {
  const courses = loadCourses();
  const idx = courses.findIndex(c => c.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Course not found.' });

  const { title, description, price, gstRate, image } = req.body;
  if (title !== undefined) courses[idx].title = String(title);
  if (description !== undefined) courses[idx].description = String(description);
  if (price !== undefined) {
    const p = Number(price);
    if (!Number.isFinite(p) || p < 0) return res.status(400).json({ error: 'Price must be a positive number.' });
    courses[idx].price = p;
  }
  if (gstRate !== undefined) {
    const g = Number(gstRate);
    if (!Number.isFinite(g) || g < 0 || g > 100) return res.status(400).json({ error: 'GST rate must be 0–100.' });
    courses[idx].gstRate = g;
  }
  if (image !== undefined) courses[idx].image = String(image);

  saveCourses(courses);
  res.json({ ...courses[idx], breakup: gstBreakup(courses[idx].price, courses[idx].gstRate) });
});

app.get(`${BASE}/api/admin/orders`, requireAdmin, (req, res) => {
  const orders = Object.values(loadOrders()).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  res.json(orders);
});

// =========================================================================
// ADMIN: custom payment links (Razorpay Payment Links API)
// =========================================================================
app.post(`${BASE}/api/admin/custom-link`, requireAdmin, async (req, res) => {
  try {
    const { title, description, baseAmount, gstRate, expiryDays, buyerName, buyerEmail, buyerPhone } = req.body;
    const amount = Number(baseAmount);
    const gst = gstRate !== undefined && gstRate !== '' ? Number(gstRate) : 18;
    const days = expiryDays ? Number(expiryDays) : 7;

    if (!title || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Title and a valid base amount are required.' });
    }
    if (!Number.isFinite(gst) || gst < 0 || gst > 100) {
      return res.status(400).json({ error: 'GST rate must be 0–100.' });
    }

    const breakup = gstBreakup(amount, gst);
    const linkId = `link_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const expireBy = Math.floor((Date.now() + days * 24 * 60 * 60 * 1000) / 1000); // unix seconds

    const payload = {
      amount: toPaise(breakup.total),
      currency: 'INR',
      description: title,
      reference_id: linkId,
      expire_by: expireBy,
      notify: { sms: false, email: false },
      reminder_enable: false,
      callback_url: `${PUBLIC_URL}/thank-you.html`,
      callback_method: 'get'
    };
    if (buyerName || buyerEmail || buyerPhone) {
      payload.customer = {
        name: buyerName || undefined,
        email: buyerEmail || undefined,
        contact: buyerPhone || undefined
      };
    }

    const response = await axios.post(`${RZP_BASE}/payment_links`, payload, { auth: rzpAuth });
    const { id: razorpayLinkId, short_url, status } = response.data;

    const links = loadLinks();
    links[linkId] = {
      link_id: linkId,
      razorpay_link_id: razorpayLinkId,
      link_url: short_url,
      title, description: description || '',
      baseAmount: amount, gstRate: gst, breakup,
      buyer: { name: buyerName || '', email: buyerEmail || '', phone: buyerPhone || '' },
      status: status === 'created' ? 'ACTIVE' : status.toUpperCase(),
      created_at: new Date().toISOString(),
      expires_at: new Date(expireBy * 1000).toISOString()
    };
    saveLinks(links);

    res.json({ linkId, linkUrl: short_url, breakup });
  } catch (err) {
    console.error('Custom link error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Could not create payment link. Check server logs / Razorpay credentials.' });
  }
});

app.get(`${BASE}/api/admin/custom-links`, requireAdmin, (req, res) => {
  const links = Object.values(loadLinks()).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  res.json(links);
});

// Reconciles a custom link directly against Razorpay's API — this is the
// authoritative source of truth (rather than trusting the redirect alone),
// exactly like the order-status reconciliation above.
async function syncCustomLink(linkId) {
  const links = loadLinks();
  const link = links[linkId];
  if (!link) return null;
  if (link.status === 'PAID') return link;

  try {
    const linkResp = await axios.get(`${RZP_BASE}/payment_links/${link.razorpay_link_id}`, { auth: rzpAuth });
    const data = linkResp.data;

    if (data.status === 'paid') {
      const paidPayment = (data.payments || []).find(p => p.status === 'captured') || (data.payments || [])[0];
      if (paidPayment) {
        link.payment_id = paidPayment.id;
        link.status = 'PAID';
        link.paid_at = new Date().toISOString();
        const cd = data.customer || {};
        link.buyer = {
          name: link.buyer.name || cd.name || 'N/A',
          email: link.buyer.email || cd.email || 'N/A',
          phone: link.buyer.phone || cd.contact || 'N/A'
        };
        links[linkId] = link;
        saveLinks(links);
        if (!fs.existsSync(path.join(RECEIPTS_DIR, `${link.payment_id}.pdf`))) {
          generateReceipt({
            payment_id: link.payment_id, courseTitle: link.title,
            buyer: link.buyer, breakup: link.breakup, paid_at: link.paid_at
          });
        }
      }
    } else if (data.status === 'expired' || data.status === 'cancelled') {
      link.status = data.status.toUpperCase();
      links[linkId] = link;
      saveLinks(links);
    }
  } catch (err) {
    console.error('Custom link sync error:', err.response?.data || err.message);
  }
  return link;
}

app.post(`${BASE}/api/admin/custom-links/:linkId/sync`, requireAdmin, async (req, res) => {
  const link = await syncCustomLink(req.params.linkId);
  if (!link) return res.status(404).json({ error: 'Link not found.' });
  res.json(link);
});

app.get(`${BASE}/api/link-status`, async (req, res) => {
  const { link_id } = req.query;
  const link = await syncCustomLink(link_id);
  if (!link) return res.status(404).json({ error: 'Not found' });
  res.json({
    status: link.status,
    payment_id: link.payment_id || null,
    receiptReady: link.status === 'PAID' && !!link.payment_id &&
      fs.existsSync(path.join(RECEIPTS_DIR, `${link.payment_id}.pdf`))
  });
});

app.listen(PORT, () => console.log(`Course dashboard running on ${PUBLIC_URL} (Razorpay ${IS_TEST_MODE ? 'TEST' : 'LIVE'})${BASE ? ` [mounted at ${BASE}]` : ''}`));
