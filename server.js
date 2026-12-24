const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const { createReceipt, purchaseHandler } = require('./lib/purchase-verification.cjs');
const { listProducts, priceOrder } = require('./lib/catalog.cjs');
const { sendPurchase } = require('./lib/meta-capi.cjs');

// Load .env file if present (no extra dependency)
try {
  const env = fs.readFileSync('.env', 'utf8');
  env.split('\n').forEach(line => {
    const [key, ...val] = line.split('=');
    if (key && !process.env[key.trim()]) process.env[key.trim()] = val.join('=').trim();
  });
} catch (_) { /* no .env file — use system env vars */ }

const { Resend } = require('resend');

const app = express();
const PORT = process.env.PORT || 8080;
const HTML_CACHE_SECONDS = parseInt(process.env.HTML_CACHE_SECONDS || '0', 10);
const CODE_ASSET_CACHE_SECONDS = parseInt(process.env.CODE_ASSET_CACHE_SECONDS || '300', 10);
const STATIC_ASSET_CACHE_SECONDS = parseInt(process.env.STATIC_ASSET_CACHE_SECONDS || '604800', 10);

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

// Public pages use extensionless URLs; keep old links and query parameters working.
const publicPages = new Map();
for (const file of fs.readdirSync(__dirname).filter(file => file.endsWith('.html'))) {
  publicPages.set(file === 'index.html' ? '/' : '/' + file.slice(0, -5), '/' + file);
}
for (const file of fs.readdirSync(__dirname + '/arboles').filter(file => file.endsWith('.html'))) {
  publicPages.set('/arboles/' + file.slice(0, -5), '/arboles/' + file);
}

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  let canonical = req.path.replace(/\/$/, '').replace(/\.html$/, '') || '/';
  if (canonical === '/index') canonical = '/';
  const file = publicPages.get(canonical);
  if (!file) return next();
  const queryIndex = req.url.indexOf('?');
  const query = queryIndex === -1 ? '' : req.url.slice(queryIndex);
  if (req.path !== canonical) return res.redirect(301, canonical + query);
  req.url = file + query;
  next();
});

// Static files with caching
app.use(express.static('.', {
  setHeaders(res, filePath) {
    if (/\.html$/.test(filePath)) {
      res.setHeader('Cache-Control', HTML_CACHE_SECONDS > 0
        ? `public, max-age=${HTML_CACHE_SECONDS}, must-revalidate`
        : 'no-cache, must-revalidate');
      return;
    }

    if (/\.(css|js)$/.test(filePath)) {
      res.setHeader('Cache-Control', `public, max-age=${CODE_ASSET_CACHE_SECONDS}, must-revalidate`);
      return;
    }

    if (/\.(png|jpg|jpeg|gif|svg|ico|woff|woff2|webp|mp3)$/.test(filePath)) {
      res.setHeader('Cache-Control', `public, max-age=${STATIC_ASSET_CACHE_SECONDS}, must-revalidate`);
    }
  }
}));

// Validate discount code
app.post('/api/validate-code', express.json(), (req, res) => {
  const discountCode = ((req.body && req.body.code) || '').trim().toUpperCase();
  const isTest = discountCode === 'TEST';
  const validCodes = (process.env.DISCOUNT_CODES || '').toUpperCase().split(',').map(c => c.trim()).filter(Boolean);
  const valid = isTest || !!(discountCode && validCodes.includes(discountCode));
  const bookPrice = isTest
    ? 200000
    : valid
      ? parseInt(process.env.DISCOUNT_PRICE_CENTS || '6800000', 10)
      : parseInt(process.env.BOOK_PRICE_CENTS || '8000000', 10);
  var price = (bookPrice / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  res.json({ valid, priceFormatted: '$' + price });
});

// Subscribe → MailerLite. Group names map to IDs in the LNDB MailerLite account.
const ML_GROUPS = {
  newsletter: '192259452343158031',
  quiz: '192259452631516863',
  checkout: '192259452881078128',
  visita: '192259453129589778',
  // "Avísame" on a sold-out product: one group per product, so each can be emailed when it is back.
  'aviso-fruto': '207708563829687682',
  'aviso-brote': '207708564093928844',
  'aviso-ramas': '207708564366558626',
  'aviso-arboleda': '207708564630799788',
  'aviso-hoja': '207708564911818262'
};

// json for fetch calls, urlencoded for the no-JS <form> fallback on tree pages
app.post('/api/subscribe', express.json(), express.urlencoded({ extended: false }), async (req, res) => {
  const email = ((req.body && req.body.email) || '').trim();
  const name = ((req.body && req.body.name) || '').trim().slice(0, 100);
  if (req.body && req.body._gotcha) return res.json({ ok: true }); // honeypot: pretend success
  const groupId = ML_GROUPS[(req.body && req.body.group)] || ML_GROUPS.newsletter;
  const tree = ((req.body && req.body.tree) || '').trim().slice(0, 50);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ ok: false });
  if (!process.env.MAILERLITE_API_KEY) {
    console.error('[subscribe] MAILERLITE_API_KEY not configured');
    return res.status(500).json({ ok: false });
  }
  try {
    const r = await fetch('https://connect.mailerlite.com/api/subscribers', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Authorization': 'Bearer ' + process.env.MAILERLITE_API_KEY
      },
      body: JSON.stringify({ email, fields: tree ? { name, tree } : { name }, groups: [groupId] })
    });
    if (!r.ok) {
      console.error('[subscribe] MailerLite error:', r.status, await r.text());
      return res.status(502).json({ ok: false });
    }
    console.log('[subscribe] Added:', email, '→ group', groupId);
    res.json({ ok: true });
  } catch (err) {
    console.error('[subscribe]', err);
    res.status(502).json({ ok: false });
  }
});

// Which tree are you? → TypeSafe Jev picks one of the 16 trees from the book's "Imagina que … es una persona" text
// (book/personalidades.json, server-only), the site portrait, and the site quiz traits.
// Options use opaque keys and tree names are scrubbed so the model judges personality, never tree physique.
const LNDB = require('./js/trees.js');
const BOOK = require('./book/personalidades.json');
const TREE_KEYS = Object.keys(LNDB.descriptions);
const TREE_NAMES = new RegExp('(?:el |la )?(?:Árbol de )?(?:' + TREE_KEYS.map(k => LNDB.trees[k].name).join('|') + ')', 'g');
const scrub = text => text.replace(/Como (?:el|la) [^,]+, /g, '').replace(TREE_NAMES, 'esta persona');
const TREE_CRITERIA = {};
TREE_KEYS.forEach((key, i) => {
  const traits = [];
  LNDB.questions.forEach(q => q.answers.forEach(a => { if ((a.scores[key] || 0) >= 2) traits.push(a.text); }));
  TREE_CRITERIA['p' + (i + 1)] = {
    book: BOOK[key] ? scrub(BOOK[key]) : undefined, // ponytail: Arrayán has no book page yet; site portrait carries it
    portrait: scrub(LNDB.descriptions[key]),
    traits
  };
});
app.post('/api/arbol', express.json(), async (req, res) => {
  const text = ((req.body && req.body.text) || '').trim().slice(0, 1500);
  if (text.length < 3) return res.status(400).json({ ok: false });
  if (!process.env.TYPESAFE_API_KEY) {
    console.error('[arbol] TYPESAFE_API_KEY not configured');
    return res.status(500).json({ ok: false });
  }
  try {
    const r = await fetch('https://api.typesafe.ai/v1/systemone', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + process.env.TYPESAFE_API_KEY },
      body: JSON.stringify({
        model: 'jev-latest',
        state: { self_description: text },
        questions: {
          tree: {
            type: 'choice',
            instructions: 'A person describes themselves in `self_description`. Which personality fits them best? Each option has `book` (the author\'s "imagine this tree is a person" text), `portrait` (a second-person sketch) and `traits` (short self-descriptions typical of that personality). Judge only character: temperament, values, how they treat others, how they face hardship. Ignore physical traits such as height, body, looks, age; nature imagery is metaphor for character, not appearance.',
            criteria: TREE_CRITERIA
          }
        }
      })
    });
    if (!r.ok) {
      console.error('[arbol] TypeSafe error:', r.status, await r.text());
      return res.status(502).json({ ok: false });
    }
    const data = await r.json();
    const probabilities = {};
    TREE_KEYS.forEach((key, i) => { probabilities[key] = data.answers.tree.probabilities['p' + (i + 1)]; });
    res.json({ ok: true, probabilities });
  } catch (err) {
    console.error('[arbol]', err);
    res.status(502).json({ ok: false });
  }
});

// --- Catalog + cart ---
function readDiscount(code) {
  const discountCode = (typeof code === 'string' ? code : '').trim().toUpperCase();
  const isTestMode = discountCode === 'TEST';
  const validCodes = (process.env.DISCOUNT_CODES || '').toUpperCase().split(',').map(c => c.trim()).filter(Boolean);
  return { isTestMode, hasDiscount: !!(discountCode && !isTestMode && validCodes.includes(discountCode)) };
}

// hidden products stay purchasable (the book has its own section, the gift bag is an add-on) but are not listed in the grid.
app.get('/api/products', (req, res) => res.json(listProducts()));

// The cart shows whatever this returns, so prices and shipping rules live only on the server.
app.post('/api/quote', express.json({ limit: '4kb' }), (req, res) => {
  const order = priceOrder(req.body && req.body.items, readDiscount(req.body && req.body.discountCode));
  if (!order) return res.status(400).json({ error: 'Carrito inválido' });
  res.json(order);
});

// Order lines waiting for Wompi's webhook, so the confirmation email can list them.
// ponytail: in memory, so a restart between checkout and payment sends the email with a
// count instead of the list (Formspree still has the full order). Move to a database
// when orders need a durable record.
const pendingOrders = new Map();

// Checkout endpoint
app.post('/api/purchase-event', express.json({ limit: '4kb' }), purchaseHandler());

app.post('/api/checkout', express.json(), (req, res) => {
  const { isTestMode, hasDiscount } = readDiscount(req.body && req.body.discountCode);

  // Cart checkouts send items; the single-book button still sends only a quantity.
  let items = req.body && req.body.items;
  if (!items) {
    // Quantity: integer clamped to [1, 10]; anything else falls back to 1
    const rawQty = req.body && req.body.quantity;
    const parsedQty = Number.isFinite(rawQty) ? Math.floor(rawQty) : parseInt(rawQty, 10);
    items = [{ sku: 'libro', qty: Number.isFinite(parsedQty) && parsedQty >= 1 && parsedQty <= 10 ? parsedQty : 1 }];
  }
  const order = priceOrder(items, { isTestMode, hasDiscount });
  if (!order) return res.status(400).json({ error: 'Carrito inválido. Por favor recarga la página e intenta de nuevo.' });
  const quantity = order.quantity;

  // Use test credentials when TEST promo code is entered
  const secret = isTestMode ? process.env.WOMPI_TEST_INTEGRITY_SECRET : process.env.WOMPI_INTEGRITY_SECRET;
  const publicKey = isTestMode ? process.env.WOMPI_TEST_PUBLIC_KEY : process.env.WOMPI_PUBLIC_KEY;
  if (!secret || !publicKey) {
    return res.status(500).json({ error: 'Checkout not configured' });
  }

  const amountInCents = order.totalCents;
  const currency = 'COP';
  // Q = books only (the original format), C = cart with other products.
  const booksOnly = order.lines.every(line => line.sku === 'libro');
  const reference = `LNDB-${booksOnly ? 'Q' : 'C'}${quantity}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  // Wompi integrity signature: SHA256(reference + amountInCents + currency + integrity_secret)
  const signature = crypto
    .createHash('sha256')
    .update(`${reference}${amountInCents}${currency}${secret}`)
    .digest('hex');

  // Require shipping address — old cached clients skip the address form
  const shippingAddress = (req.body && req.body.shippingAddress) || null;
  if (!shippingAddress || !shippingAddress.addressLine1 || !shippingAddress.city || !shippingAddress.phoneNumber) {
    return res.status(400).json({ error: 'Dirección de envío requerida. Por favor recarga la página e intenta de nuevo.' });
  }

  if (pendingOrders.size >= 1000) pendingOrders.delete(pendingOrders.keys().next().value);
  // Meta's own browser cookies, kept so the webhook can report the purchase server-side.
  const metaCookie = name => (new RegExp('(?:^|; )' + name + '=(fb\\.[\\w.-]{1,600})(?:;|$)').exec(req.headers.cookie || '') || [])[1];
  pendingOrders.set(reference, {
    lines: order.lines,
    browser: !isTestMode && publicKey.startsWith('pub_prod_') ? {
      fbp: metaCookie('_fbp'), fbc: metaCookie('_fbc'),
      ip: (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip,
      userAgent: req.headers['user-agent']
    } : null
  });

  res.json({
    reference,
    // Only production checkouts receive proof for later server-side verification.
    analyticsReceipt: !isTestMode && publicKey.startsWith('pub_prod_')
      ? createReceipt({ reference, amountInCents, currency, quantity, items: order.lines.map(line => ({ sku: line.sku, qty: line.qty })) }, secret) : null,
    amountInCents,
    currency,
    signature,
    publicKey,
    redirectUrl: `${process.env.DOMAIN || ''}/exito`,
    discountApplied: hasDiscount,
    quantity,
    shippingAddress
  });
});

// --- Wompi webhook: post-purchase confirmation email ---

const processedReferences = new Set();

const PAYMENT_METHOD_LABELS = {
  CARD: 'Tarjeta',
  NEQUI: 'Nequi',
  PSE: 'PSE',
  BANCOLOMBIA_TRANSFER: 'Bancolombia',
  BANCOLOMBIA_COLLECT: 'Bancolombia',
};

function buildConfirmationEmail({ reference, amount, paymentMethod, shippingAddress, quantity, lines, booksOnly = true }) {
  const itemsLabel = lines && !lines.every(line => line.sku === 'libro')
    ? lines.map(line => `${line.qty} × ${line.name}`).join('<br>')
    : booksOnly ? `${quantity} ${quantity === 1 ? 'libro' : 'libros'}` : `${quantity} ${quantity === 1 ? 'producto' : 'productos'}`;
  const domain = process.env.DOMAIN || '';
  const formatted = '$' + (amount / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const method = PAYMENT_METHOD_LABELS[paymentMethod] || paymentMethod || '—';
  const addressBlock = shippingAddress
    ? `<tr>
        <td style="padding:24px 32px 0;">
          <p style="margin:0 0 4px;font-family:Georgia,'Times New Roman',serif;font-size:14px;color:#7E8E6D;">Dirección de envío</p>
          <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#3B4A3A;line-height:1.5;">
            ${shippingAddress.address_line_1 || ''}${shippingAddress.address_line_2 ? ', ' + shippingAddress.address_line_2 : ''}<br>
            ${shippingAddress.city || ''}${shippingAddress.region ? ', ' + shippingAddress.region : ''}<br>
            ${shippingAddress.phone_number ? 'Tel: ' + shippingAddress.phone_number : ''}
          </p>
        </td>
      </tr>`
    : '';

  return `<!DOCTYPE html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:#F5EDE0;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#F5EDE0;">
  <tr><td align="center" style="padding:32px 16px;">
    <table role="presentation" width="540" cellpadding="0" cellspacing="0" style="max-width:540px;width:100%;background-color:#FFFFFF;border-radius:12px;overflow:hidden;">
      <!-- Logo -->
      <tr>
        <td align="center" style="padding:40px 32px 24px;background-color:#3B4A3A;">
          <img src="${domain}/assets/logos/Logo_Ppal_LNDB.png" alt="Los Nombres del Bosque" width="180" style="display:block;max-width:180px;height:auto;">
        </td>
      </tr>
      <!-- Heading -->
      <tr>
        <td style="padding:32px 32px 8px;">
          <h1 style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:26px;color:#3B4A3A;text-align:center;">Tu bosque está en camino</h1>
        </td>
      </tr>
      <!-- Body -->
      <tr>
        <td style="padding:8px 32px 24px;">
          <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#3B4A3A;line-height:1.6;text-align:center;">
            Gracias por darle nombre a un árbol. Tu pedido ya comenzó su viaje hacia ti — pronto tendrás en tus manos un pedacito del bosque.
          </p>
        </td>
      </tr>
      <!-- Divider -->
      <tr><td style="padding:0 32px;"><hr style="border:none;border-top:1px solid #E8DFD0;margin:0;"></td></tr>
      <!-- Order details -->
      <tr>
        <td style="padding:24px 32px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <td style="padding:6px 0;font-family:Georgia,'Times New Roman',serif;font-size:14px;color:#7E8E6D;">Referencia</td>
              <td align="right" style="padding:6px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#3B4A3A;">${reference}</td>
            </tr>
            ${quantity && quantity > 0 ? `<tr>
              <td style="padding:6px 0;font-family:Georgia,'Times New Roman',serif;font-size:14px;color:#7E8E6D;">Pedido</td>
              <td align="right" style="padding:6px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#3B4A3A;">${itemsLabel}</td>
            </tr>` : ''}
            <tr>
              <td style="padding:6px 0;font-family:Georgia,'Times New Roman',serif;font-size:14px;color:#7E8E6D;">Total</td>
              <td align="right" style="padding:6px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#3B4A3A;font-weight:bold;">${formatted}</td>
            </tr>
            <tr>
              <td style="padding:6px 0;font-family:Georgia,'Times New Roman',serif;font-size:14px;color:#7E8E6D;">Método de pago</td>
              <td align="right" style="padding:6px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#3B4A3A;">${method}</td>
            </tr>
          </table>
        </td>
      </tr>
      ${addressBlock}
      <!-- Divider -->
      <tr><td style="padding:24px 32px 0;"><hr style="border:none;border-top:1px solid #E8DFD0;margin:0;"></td></tr>
      <!-- WhatsApp CTA -->
      <tr>
        <td align="center" style="padding:24px 32px;">
          <p style="margin:0 0 16px;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#7E8E6D;">¿Preguntas sobre tu pedido?</p>
          <a href="https://wa.me/573013784227" style="display:inline-block;padding:12px 28px;background-color:#D4856E;color:#FFFFFF;font-family:Arial,Helvetica,sans-serif;font-size:14px;text-decoration:none;border-radius:6px;">Escríbenos por WhatsApp</a>
        </td>
      </tr>
      <!-- Footer -->
      <tr>
        <td align="center" style="padding:24px 32px 32px;background-color:#F9F5EF;">
          <p style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:13px;color:#7E8E6D;font-style:italic;">Cada árbol tiene un nombre. Cada nombre, una historia.</p>
        </td>
      </tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
}

app.post('/api/wompi-webhook', express.json(), async (req, res) => {
  // Respond 200 immediately — Wompi retries on non-200
  res.status(200).json({ ok: true });

  try {
    const event = req.body;
    if (event.event !== 'transaction.updated') return;

    const transaction = event.data && event.data.transaction;
    if (!transaction || transaction.status !== 'APPROVED') return;

    // Verify checksum (try production secret, then test secret)
    const secrets = [process.env.WOMPI_EVENTS_SECRET, process.env.WOMPI_TEST_EVENTS_SECRET].filter(Boolean);
    if (secrets.length === 0) {
      console.error('[webhook] No WOMPI_EVENTS_SECRET configured');
      return;
    }

    const sig = event.signature || {};
    if (!sig.properties || !sig.checksum || sig.timestamp == null) return;

    const values = sig.properties.map(prop => {
      const keys = prop.split('.');
      let val = event.data;
      for (const key of keys) val = val && val[key];
      return val;
    });
    const checksumValid = secrets.some(secret => {
      const concat = values.join('') + sig.timestamp + secret;
      const computed = crypto.createHash('sha256').update(concat).digest('hex');
      return computed.toUpperCase() === sig.checksum.toUpperCase();
    });

    if (!checksumValid) {
      console.error('[webhook] Invalid checksum for ref:', transaction.reference);
      return;
    }

    // Duplicate guard
    if (processedReferences.has(transaction.reference)) {
      console.log('[webhook] Duplicate, skipping:', transaction.reference);
      return;
    }
    processedReferences.add(transaction.reference);

    // Parse quantity from reference (format: LNDB-Q<n>-<ts>-<rand>; legacy: LNDB-<ts>-<rand>)
    const qtyMatch = /^LNDB-([QC])(\d+)-/.exec(transaction.reference || '');
    const quantity = qtyMatch ? parseInt(qtyMatch[2], 10) : 1;
    const { lines, browser } = pendingOrders.get(transaction.reference) || {};
    pendingOrders.delete(transaction.reference);

    // Not awaited: Meta being slow or down must not delay the confirmation email.
    sendPurchase({ transaction, lines, browser, domain: process.env.DOMAIN || '' })
      .then(sent => { if (sent) console.log('[meta-capi] Purchase sent:', transaction.reference); });

    // Send confirmation email
    const email = transaction.customer_email;
    if (!email) {
      console.error('[webhook] No customer email for ref:', transaction.reference);
      return;
    }

    if (!process.env.RESEND_API_KEY) {
      console.error('[webhook] RESEND_API_KEY not configured');
      return;
    }
    const resendClient = new Resend(process.env.RESEND_API_KEY);
    const { data, error } = await resendClient.emails.send({
      from: process.env.RESEND_FROM || 'Los Nombres del Bosque <onboarding@resend.dev>',
      to: [email],
      subject: 'Tu bosque está en camino 🌿',
      html: buildConfirmationEmail({
        reference: transaction.reference,
        amount: transaction.amount_in_cents,
        paymentMethod: transaction.payment_method_type,
        shippingAddress: transaction.shipping_address,
        quantity,
        lines,
        booksOnly: !qtyMatch || qtyMatch[1] === 'Q',
      }),
    });

    if (error) {
      console.error('[webhook] Resend error for', transaction.reference, error);
    } else {
      console.log('[webhook] Email sent:', transaction.reference, '→', email, data.id);
    }
  } catch (err) {
    console.error('[webhook] Error:', err);
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
