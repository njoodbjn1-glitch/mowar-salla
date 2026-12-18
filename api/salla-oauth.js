// ════════════════════════════════════════════════════════════════
//  /api/salla-oauth  —  استقبال تفويض سلة (Custom Mode / OAuth2)
//  يفتح التاجر رابط التفويض → سلة تحوّله هنا مع ?code → نبدّل الكود
//  برمز وصول (access_token + refresh_token) ونخزّنه في salla_tokens.
//
//  متغيّرات البيئة المطلوبة:
//    MOWAR_SB_URL          = https://kugslbdeyngvrbgqvbof.supabase.co
//    MOWAR_SB_SERVICE_KEY  = (secret / service_role key)
//    SALLA_CLIENT_ID       = معرّف التطبيق
//    SALLA_CLIENT_SECRET   = سرّ التطبيق
//  اختياري: SALLA_REDIRECT_URI (لو اختلف عن هذا الرابط نفسه)
// ════════════════════════════════════════════════════════════════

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

function page(title, msg, ok) {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
body{font-family:system-ui,'Segoe UI',Tahoma;background:#0f172a;color:#e2e8f0;display:grid;place-items:center;height:100vh;margin:0}
.card{background:#1e293b;padding:40px;border-radius:16px;max-width:460px;text-align:center;box-shadow:0 10px 40px rgba(0,0,0,.4)}
.ic{font-size:54px;margin-bottom:10px}h1{font-size:20px;margin:6px 0}p{color:#94a3b8;line-height:1.7}
.ok{color:#34d399}.err{color:#f87171}</style></head>
<body><div class="card"><div class="ic">${ok ? '✅' : '⚠️'}</div>
<h1 class="${ok ? 'ok' : 'err'}">${title}</h1><p>${msg}</p></div></body></html>`;
}

module.exports = async (req, res) => {
  const q = (req && req.query) || {};
  const code = q.code;
  const redirectUri = process.env.SALLA_REDIRECT_URI
    || `https://${req.headers.host}/api/salla-oauth`;

  // لا كود → ابدأ التفويض: حوّل التاجر لصفحة موافقة سلة
  if (!code) {
    const authUrl = 'https://accounts.salla.sa/oauth2/auth?' + new URLSearchParams({
      client_id: process.env.SALLA_CLIENT_ID || '',
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: 'offline_access',
      state: 'mowarsalla2026',
    }).toString();
    res.writeHead(302, { Location: authUrl });
    return res.end();
  }

  try {
    // بدّل الكود برمز الوصول
    const tokRes = await fetch('https://accounts.salla.sa/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: process.env.SALLA_CLIENT_ID,
        client_secret: process.env.SALLA_CLIENT_SECRET,
        code: String(code),
        redirect_uri: redirectUri,
        scope: 'offline_access',
      }).toString(),
    });
    const tok = await tokRes.json();
    if (!tokRes.ok || !tok.access_token) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(400).send(page('فشل التفويض',
        'ما قدرنا نحصل على رمز الوصول: ' + (tok.error_description || tok.error || tokRes.status), false));
    }

    // اجلب معرّف المتجر واسمه
    let storeId = 'mowar', storeName = null;
    try {
      const info = await fetch('https://accounts.salla.sa/oauth2/user/info', {
        headers: { Authorization: 'Bearer ' + tok.access_token, Accept: 'application/json' },
      });
      const j = await info.json();
      const m = (j && j.data) || {};
      storeId = String(m.merchant?.id || m.id || 'mowar');
      storeName = m.merchant?.name || m.name || null;
    } catch (_) {}

    const expiresAt = tok.expires_in
      ? new Date(Date.now() + Number(tok.expires_in) * 1000).toISOString()
      : null;

    await sbUpsert('salla_tokens', {
      store_id: storeId,
      access_token: tok.access_token,
      refresh_token: tok.refresh_token || null,
      expires_at: expiresAt,
      scope: tok.scope || 'offline_access',
      store_name: storeName,
      updated_at: new Date().toISOString(),
    }, 'store_id');

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(page('تم الربط بنجاح 🎉',
      'تم تفويض متجر موار وحفظ رمز الوصول. تقدرين تسكّرين هذي الصفحة — السحب اليومي بيبدأ تلقائيًا.', true));
  } catch (e) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(500).send(page('خطأ', e.message, false));
  }
};
