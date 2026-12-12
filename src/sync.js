// متابعة الحجوزات: يقرأ كل حجز مؤكد أو بانتظار الفندق من الشركة المورّدة بشكل دوري حتى موعد الدخول.
// أي تغيير (رقم تأكيد الفندق، الحالة، التواريخ، الفندق، الغرفة، الوجبات) يُسجَّل ويُبلَّغ به الموظف والمدير.
const { db, setting, setSetting, audit } = require('./db');
const { adapter } = require('./suppliers');
const mail = require('./mail');

const STATUS_AR = { confirmed: 'مؤكد', pending: 'بانتظار الفندق', cancelled: 'ملغي', failed: 'فشل الحجز', processing: 'قيد التنفيذ' };
const FIELDS = [
  ['hotelConf', 'hotel_conf', 'رقم تأكيد الفندق', false],
  ['status', 'status', 'حالة الحجز', true],
  ['checkin', 'checkin', 'تاريخ الدخول', true],
  ['checkout', 'checkout', 'تاريخ الخروج', true],
  ['hotelName', 'hotel_name', 'اسم الفندق', true],
  ['roomName', 'room_name', 'نوع الغرفة', true],
  ['board', 'board', 'الوجبات', true],
];
const today = () => new Date().toISOString().slice(0, 10);
const norm = v => String(v ?? '').trim();

function recipients(b) {
  const users = db.prepare('SELECT u.id, u.email, r.perms, r.fixed FROM users u JOIN roles r ON r.id=u.role_id WHERE u.active=1').all();
  return [...new Set(users.filter(u => u.id === b.user_id || u.fixed || JSON.parse(u.perms).includes('bookings_all')).map(u => u.email).filter(Boolean))];
}

// يقرأ الحجز من الشركة ويطبّق التغييرات. يرجع قائمة التغييرات.
async function syncBooking(b, userId) {
  if (!b.supplier_locator) return [];
  const sup = db.prepare('SELECT * FROM suppliers WHERE id=?').get(b.supplier_id);
  let r;
  try { r = await adapter(sup).read(b.supplier_locator); }
  catch (e) {
    db.prepare("UPDATE bookings SET last_sync=datetime('now'), sync_error=? WHERE id=?").run(String(e.message).slice(0, 300), b.id);
    if (userId) throw e;
    return [];
  }
  const changes = []; const set = {};
  for (const [key, col, label, important] of FIELDS) {
    if (r[key] === undefined || r[key] === null || norm(r[key]) === '') continue; // الشركة ما أرسلت هذي المعلومة
    if (norm(r[key]) === norm(b[col])) continue;
    changes.push({ field: col, label, old: norm(b[col]), new: norm(r[key]), important: important || (col === 'hotel_conf' && !!norm(b[col])) });
    set[col] = norm(r[key]);
  }
  const log = JSON.parse(b.log || '[]');
  log.push({ at: new Date().toISOString(), action: 'read', status: r.status, raw: r.raw, by: userId || 'auto', changes: changes.map(c => c.field) });
  const cols = Object.keys(set);
  db.prepare(`UPDATE bookings SET ${cols.map(c => c + '=?, ').join('')}supplier_status=?, last_sync=datetime('now'), sync_error=NULL, log=?
    ${set.status === 'cancelled' ? ", cancelled_at=datetime('now')" : ''}${set.hotel_conf ? ", hotel_conf_at=datetime('now'), hotel_conf_name='من الشركة المورّدة'" : ''} WHERE id=?`)
    .run(...cols.map(c => set[c]), String(r.raw || ''), JSON.stringify(log), b.id);
  const ins = db.prepare('INSERT INTO booking_changes(booking_id,field,label,old,new,source,important) VALUES(?,?,?,?,?,?,?)');
  for (const c of changes) ins.run(b.id, c.field, c.label, c.field === 'status' ? (STATUS_AR[c.old] || c.old) : c.old, c.field === 'status' ? (STATUS_AR[c.new] || c.new) : c.new, sup.name, c.important ? 1 : 0);
  if (changes.length) {
    require('./webhook').notifyChange(b.ref);
    audit(userId || null, 'supplier_update', { ref: b.ref, changes: changes.map(c => c.field) });
    const rows = changes.map(c => `<li><b>${c.label}</b>: ${c.old || '—'} ← <b>${c.new}</b></li>`).join('');
    const important = changes.some(c => c.important);
    for (const to of recipients(b)) mail.send(to, `${important ? '⚠ تغيير مهم' : 'تحديث'} على الحجز ${b.ref} — ${b.hotel_name}`,
      `<div dir="rtl" style="font-family:Tahoma,Arial">وصل تحديث من الشركة المورّدة على الحجز <b>${b.ref}</b> (${b.customer_name}، الدخول ${b.checkin}):<ul>${rows}</ul>${important ? '<p style="color:#9E3A30"><b>تغيير مهم: تواصل مع العميل وراجع القسيمة.</b></p>' : ''}افتح «الحجوزات والقسائم» في نظام الفنادق للتفاصيل.</div>`);
  }
  return changes;
}

let running = false;
async function runAll() {
  if (running) return { busy: true };
  running = true;
  try {
    const list = db.prepare("SELECT * FROM bookings WHERE status IN ('confirmed','pending') AND checkin>=? AND supplier_locator IS NOT NULL ORDER BY checkin").all(today());
    let changed = 0;
    for (const b of list) { const c = await syncBooking(b, null); if (c.length) changed++; }
    setSetting('sync_last', { at: new Date().toISOString(), checked: list.length, changed });
    return { checked: list.length, changed };
  } finally { running = false; }
}

function mount(app, { need, wrap, can }) {
  // آخر التحديثات من الموردين (لحجوزات المستخدم أو الكل حسب صلاحيته)
  app.get('/api/updates', need('bookings_own', 'bookings_all'), (req, res) => {
    const all = can(req.user, 'bookings_all');
    const rows = db.prepare(`SELECT c.*, b.ref, b.hotel_name, b.customer_name, b.checkin, b.id bid FROM booking_changes c JOIN bookings b ON b.id=c.booking_id
      ${all ? '' : 'WHERE b.user_id=?'} ORDER BY c.id DESC LIMIT 100`).all(...(all ? [] : [req.user.id]));
    const me = String(req.user.id);
    const out = rows.map(r => ({ id: r.id, bookingId: r.bid, ref: r.ref, hotel: r.hotel_name, customer: r.customer_name, checkin: r.checkin, at: r.at, label: r.label, old: r.old, new: r.new, source: r.source, important: !!r.important, seen: JSON.parse(r.seen_by || '[]').includes(me) }));
    res.json({ updates: out, unseen: out.filter(u => !u.seen).length, last: setting('sync_last', null), settings: setting('sync') });
  });
  app.post('/api/updates/seen', need('bookings_own', 'bookings_all'), (req, res) => {
    const me = String(req.user.id);
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : null;
    const rows = ids ? ids.map(id => db.prepare('SELECT id, seen_by FROM booking_changes WHERE id=?').get(id)).filter(Boolean) : db.prepare('SELECT id, seen_by FROM booking_changes').all();
    const up = db.prepare('UPDATE booking_changes SET seen_by=? WHERE id=?');
    db.transaction(() => { for (const r of rows) { const s = JSON.parse(r.seen_by || '[]'); if (!s.includes(me)) { s.push(me); up.run(JSON.stringify(s), r.id); } } })();
    res.json({ ok: true });
  });
  app.get('/api/bookings/:id/changes', need('bookings_own', 'bookings_all'), (req, res) => {
    res.json({ changes: db.prepare('SELECT * FROM booking_changes WHERE booking_id=? ORDER BY id DESC').all(+req.params.id) });
  });
  app.post('/api/sync/run', need('bookings_all'), wrap(async (req, res) => res.json(await runAll())));
  app.put('/api/sync/settings', need('suppliers_edit'), wrap(async (req, res) => {
    const cfg = { enabled: !!req.body?.enabled, intervalHours: Math.min(24, Math.max(1, +req.body?.intervalHours || 3)) };
    setSetting('sync', cfg); res.json({ settings: cfg });
  }));

  const tick = async () => {
    const cfg = setting('sync', { enabled: true, intervalHours: 3 });
    if (!cfg.enabled) return;
    const last = setting('sync_last', null);
    if (last && Date.now() - Date.parse(last.at) < cfg.intervalHours * 3600e3) return;
    try { await runAll(); } catch (e) { console.error('sync', e.message); }
  };
  setTimeout(tick, 90e3).unref();
  setInterval(tick, 10 * 60e3).unref();
}

module.exports = { mount, syncBooking, runAll };
