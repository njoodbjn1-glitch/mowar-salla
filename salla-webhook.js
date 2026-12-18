// ════════════════════════════════════════════════════════════════
//  /api/salla-webhook  —  مستقبِل أحداث سلة (Easy Mode)
//  يخزّن رمز الوصول/التحديث عند تثبيت التاجر للتطبيق (app.store.authorize)
//  ويحدّثه عند التجديد (app.store.token.refreshed).
//
//  متغيّرات البيئة المطلوبة:
//    MOWAR_SB_URL          = https://kugslbdeyngvrbgqvbof.supabase.co
//    MOWAR_SB_SERVICE_KEY  = (secret / service_role key — كتابة فقط بالخادم)
//    SALLA_WEBHOOK_SECRET  = (اختياري — سرّ التوقيع من إعدادات التطبيق للتحقق)
// ════════════════════════════════════════════════════════════════
const crypto = require('crypto');

// نقرأ الجسم الخام (لازم للتحقق من التوقيع)
function readRaw(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', c => (d += c));
    req.on('end', () => resolve(d));
    req.on('error', () => resolve(d));
  });
}

async function sbUpsert(table, row, onConflict) {
  const url = `${process.env.MOWAR_SB_URL}/rest/v1/${table}?on_conflict=${onConflict}`;
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      apikey: process.env.MOWAR_SB_SERVICE_KEY,
      Authorization: 'Bearer ' + process.env.MOWAR_SB_SERVICE_KEY,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(row),
  });
  if (!r.ok) throw new Error('supabase ' + r.status + ': ' + (await r.text()).slice(0, 300));
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const raw = await readRaw(req);

  // ── التحقق من توقيع سلة (إن وُجد السر) ──
  const secret = process.env.SALLA_WEBHOOK_SECRET;
  if (secret) {
    const sig = req.headers['x-salla-signature'] || '';
    const calc = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    if (sig !== calc) return res.status(401).json({ error: 'bad signature' });
  }

  let body;
  try { body = JSON.parse(raw || '{}'); } catch (_) { return res.status(400).json({ error: 'bad json' }); }

  const event = body.event || '';
  const merchant = body.merchant || (body.data && body.data.merchant) || null;
  const d = body.data || {};

  try {
    // رمز الوصول يصل عند التثبيت أو التجديد
    if (event === 'app.store.authorize' || event === 'app.store.token.refreshed') {
      const expires = d.expires || d.expires_in;
      // expires قد يكون طابعًا زمنيًا (ثواني) أو عدد ثوانٍ متبقية
      let expiresAt = null;
      if (expires) {
        expiresAt = (Number(expires) > 1e9)
          ? new Date(Number(expires) * 1000).toISOString()               // طابع زمني
          : new Date(Date.now() + Number(expires) * 1000).toISOString(); // مدة
      }
      await sbUpsert('salla_tokens', {
        store_id: merchant,
        access_token: d.access_token,
        refresh_token: d.refresh_token || null,
        expires_at: expiresAt,
        scope: d.scope || null,
        store_name: (body.store && body.store.name) || null,
        updated_at: new Date().toISOString(),
      }, 'store_id');
      return res.status(200).json({ ok: true, stored: event, merchant });
    }

    // إلغاء التثبيت — نترك السجل (أو احذفيه لاحقًا يدويًا)
    if (event === 'app.store.uninstall') {
      return res.status(200).json({ ok: true, event });
    }

    // أي حدث آخر — نرد 200 حتى لا تعيد سلة الإرسال
    return res.status(200).json({ ok: true, ignored: event });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
};

module.exports.config = { api: { bodyParser: false } };  // نحتاج الجسم الخام للتوقيع
