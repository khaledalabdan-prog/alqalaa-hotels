// إشعار فوري للأنظمة الخارجية (مثل موقع سفريات القلعة) عند أي تغيير على حجز.
// يرسل { ref } إلى رابط الإشعار المحفوظ مع المفتاح، بترويسة Authorization: Bearer <نفس المفتاح>.
// 401/404: لا تُعاد المحاولة. 5xx أو تعذّر الاتصال: إعادة بعد 5 دقائق، 3 مرات كحد أقصى.
const { db } = require('./db');
const { decrypt } = require('./secret');

const RETRY_MS = 5 * 60e3, MAX_RETRIES = 3;
async function deliver(hook, ref, attempt = 0) {
  let status = 0, err = '';
  try {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 15000);
    const res = await fetch(hook.url, { method: 'POST', signal: ctrl.signal,
      headers: { 'Authorization': 'Bearer ' + hook.key, 'Content-Type': 'application/json', 'X-Timestamp': new Date().toISOString(), 'X-Request-Id': require('crypto').randomUUID() },
      body: JSON.stringify({ ref }) });
    clearTimeout(t); status = res.status;
  } catch (e) { err = e.message; }
  db.prepare("UPDATE api_keys SET last_hook_at=datetime('now'), last_hook_status=? WHERE id=?").run(status ? String(status) : ('خطأ: ' + err).slice(0, 120), hook.id);
  const retry = !status || status >= 500;
  if (retry && attempt < MAX_RETRIES) setTimeout(() => deliver(hook, ref, attempt + 1), RETRY_MS).unref();
  return status;
}
function notifyChange(ref) {
  const hooks = db.prepare("SELECT id, key_enc, webhook_url FROM api_keys WHERE active=1 AND webhook_url IS NOT NULL AND webhook_url<>'' AND key_enc IS NOT NULL").all();
  for (const h of hooks) { let key; try { key = decrypt(h.key_enc); } catch (e) { continue; } deliver({ id: h.id, url: h.webhook_url, key }, ref).catch(() => { }); }
}
module.exports = { notifyChange, deliver };
