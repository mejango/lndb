const crypto = require('node:crypto');

// Server-side copy of the browser's Purchase event (js/meta-events.js), sent from the Wompi
// webhook so a buyer who never returns to /exito is still counted. Both carry the same
// event id, so Meta keeps one. The privacy page promises no names, emails or addresses in
// conversion events: only what the browser's Pixel already shares is forwarded here.
function purchaseEvent({ transaction, lines, browser, domain = '' }) {
  const event = {
    event_name: 'Purchase',
    event_time: Math.floor(Date.now() / 1000),
    event_id: 'purchase-' + crypto.createHash('sha256').update(transaction.id).digest('hex'),
    action_source: 'website',
    event_source_url: domain + '/exito',
    user_data: {
      fbp: browser.fbp, fbc: browser.fbc,
      client_ip_address: browser.ip, client_user_agent: browser.userAgent
    },
    custom_data: { value: transaction.amount_in_cents / 100, currency: transaction.currency }
  };
  if (lines) {
    // Same ids as js/meta-events.js and the catalog feed: the book keeps its original id.
    const contents = lines.map(line => ({ id: line.sku === 'libro' ? 'lndb-book' : 'lndb-' + line.sku, quantity: line.qty }));
    Object.assign(event.custom_data, {
      content_type: 'product', contents, content_ids: contents.map(c => c.id),
      num_items: contents.reduce((sum, c) => sum + c.quantity, 0)
    });
  }
  return event;
}

// Resolves true when Meta accepted the event. Never throws: tracking must not break the webhook.
async function sendPurchase(order, { env = process.env, fetchImpl = fetch } = {}) {
  if (!env.META_CAPI_TOKEN || !order.browser || !order.transaction || typeof order.transaction.id !== 'string') return false;
  try {
    const response = await fetchImpl('https://graph.facebook.com/' + (env.META_PIXEL_ID || '1660286355713579') + '/events', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: [purchaseEvent(order)],
        test_event_code: env.META_TEST_EVENT_CODE || undefined,
        access_token: env.META_CAPI_TOKEN
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) console.error('[meta-capi]', response.status, await response.text());
    return response.ok;
  } catch (err) {
    console.error('[meta-capi]', err.message);
    return false;
  }
}

module.exports = { purchaseEvent, sendPurchase };
