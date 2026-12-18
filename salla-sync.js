// ════════════════════════════════════════════════════════════════
//  /api/salla-sync  —  يسحب طلبات موار من سلة ويخزّنها في Supabase
//  يُشغَّل عبر cron (كل ساعة مثلاً) أو يدويًا: /api/salla-sync?full=1
//
//  متغيّرات البيئة:
//    MOWAR_SB_URL, MOWAR_SB_SERVICE_KEY
//    SALLA_CLIENT_ID, SALLA_CLIENT_SECRET
// ════════════════════════════════════════════════════════════════
const SB   = () => process.env.MOWAR_SB_URL;
const SKEY = () => process.env.MOWAR_SB_SERVICE_KEY;
const SALLA_API = 'https://api.salla.dev/admin/v2';
const SALLA_TOKEN_URL = 'https://accounts.salla.sa/oauth2/token';

function sbHeaders(extra) {
  return Object.assign({
    apikey: SKEY(), Authorization: 'Bearer ' + SKEY(), 'Content-Type': 'application/json',
  }, extra || {});
}
async function sbGet(path) {
  const r = await fetch(`${SB()}/rest/v1/${path}`, { headers: sbHeaders() });
  if (!r.ok) throw new Error('sbGet ' + r.status + ': ' + (await r.text()).slice(0, 200));
  return r.json();
}
async function sbUpsert(table, rows, onConflict) {
  if (!rows.length) return;
  const r = await fetch(`${SB()}/rest/v1/${table}?on_conflict=${onConflict}`, {
    method: 'POST',
    headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
    body: JSON.stringify(rows),
  });
  if (!r.ok) throw new Error('sbUpsert ' + r.status + ': ' + (await r.text()).slice(0, 300));
}

// ── التوكن: اقرأ من القاعدة، وجدّد إذا قارب الانتهاء ──
async function getToken() {
  const rows = await sbGet('salla_tokens?select=*&order=updated_at.desc&limit=1');
  if (!rows.length) throw new Error('لا يوجد توكن — ثبّتي التطبيق على متجر موار أولاً (webhook)');
  let t = rows[0];
  const soon = Date.now() + 5 * 60 * 1000; // جدّد قبل الانتهاء بـ5 دقائق
  if (t.expires_at && new Date(t.expires_at).getTime() < soon && t.refresh_token) {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: process.env.SALLA_CLIENT_ID,
      client_secret: process.env.SALLA_CLIENT_SECRET,
      refresh_token: t.refresh_token,
    });
    const r = await fetch(SALLA_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    if (r.ok) {
      const j = await r.json();
      t.access_token = j.access_token;
      t.refresh_token = j.refresh_token || t.refresh_token;
      t.expires_at = new Date(Date.now() + (j.expires_in || 1209600) * 1000).toISOString();
      await sbUpsert('salla_tokens', [{
        store_id: t.store_id, access_token: t.access_token, refresh_token: t.refresh_token,
        expires_at: t.expires_at, scope: t.scope, store_name: t.store_name, updated_at: new Date().toISOString(),
      }], 'store_id');
    }
  }
  return t.access_token;
}

async function sallaGet(path, token) {
  const r = await fetch(`${SALLA_API}${path}`, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } });
  if (!r.ok) throw new Error('salla ' + r.status + ' @' + path + ': ' + (await r.text()).slice(0, 200));
  return r.json();
}

// ── تحويل طلب سلة إلى صف القاعدة ──
function mapOrder(o) {
  const amt = o.amounts || {};
  const total = (amt.total && amt.total.amount) != null ? amt.total.amount : null;
  const sub   = (amt.sub_total && amt.sub_total.amount) != null ? amt.sub_total.amount : null;
  const tax   = (amt.tax && amt.tax.amount != null) ? amt.tax.amount : (amt.tax && amt.tax.percent != null ? null : null);
  const ship  = (amt.shipping_cost && amt.shipping_cost.amount) != null ? amt.shipping_cost.amount : null;
  const disc  = (amt.discount && amt.discount.amount) != null ? amt.discount.amount : null;
  const cust  = o.customer || {};
  const shipTo = (o.shipping && o.shipping.address) || {};
  const created = (o.date && (o.date.date || o.date)) || o.created_at || null;
  return {
    order_id: o.id,
    order_number: String(o.reference_id || o.id),
    status_code: (o.status && (o.status.slug || o.status.name)) || null,
    status_name: (o.status && o.status.name) || null,
    provider: 'salla',
    created_at: created ? new Date(String(created).replace(' ', 'T')).toISOString() : null,
    total_amount: total,
    transaction_amount: total,
    subtotal_amount: sub,
    tax_amount: tax,
    discount_amount: disc,
    shipping_amount: ship,
    currency: (amt.total && amt.total.currency) || 'SAR',
    customer_id: cust.id || null,
    customer_name: [cust.first_name, cust.last_name].filter(Boolean).join(' ') || cust.full_name || null,
    customer_mobile: cust.mobile ? String((cust.mobile_code || '') + cust.mobile) : null,
    shipping_city: shipTo.city || cust.city || null,
    shipping_country: shipTo.country || cust.country || 'السعودية',
    raw: o,
    synced_at: new Date().toISOString(),
  };
}

module.exports = async (req, res) => {
  const q = req.query || {};
  try {
    const token = await getToken();
    const full = q.full === '1';
    const maxPages = full ? 200 : 20;      // full=1 أول مزامنة شاملة · العادي آخر الصفحات
    let page = 1, saved = 0, lastDate = null;
    while (page <= maxPages) {
      const j = await sallaGet(`/orders?per_page=50&page=${page}&sort_by=created_at-desc`, token);
      const list = (j && j.data) || [];
      if (!list.length) break;
      const rows = list.map(mapOrder);
      await sbUpsert('salla_orders', rows, 'order_id');
      saved += rows.length;
      if (!lastDate && rows[0]) lastDate = rows[0].created_at;
      const pg = (j.pagination || {});
      if (pg.currentPage && pg.totalPages && pg.currentPage >= pg.totalPages) break;
      page++;
    }
    await sbUpsert('sync_state', [{ key: 'orders_last_sync', value: new Date().toISOString(), updated_at: new Date().toISOString() }], 'key');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ ok: true, saved, pages: page, newestOrderDate: lastDate });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
};
