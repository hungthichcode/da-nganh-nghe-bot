const express = require('express');
const crypto = require('crypto');
let waitUntil; // giữ hàm Vercel chạy tiếp sau khi đã trả lời (xoá tin hẹn giờ, gửi hàng loạt)
try { ({ waitUntil } = require('@vercel/functions')); } catch { waitUntil = p => { Promise.resolve(p).catch(() => {}); }; }

const TOKEN = process.env.BOT_TOKEN, PASS = process.env.ADMIN_PASSWORD;
const RU = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL, RT = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const MISSING = [['BOT_TOKEN', TOKEN], ['ADMIN_PASSWORD', PASS], ['UPSTASH_REDIS_REST_URL', RU], ['UPSTASH_REDIS_REST_TOKEN', RT]].filter(x => !x[1]).map(x => x[0]);

// ---------- Lưu trữ trên Upstash Redis (qua REST, không cần thư viện) ----------
const rcall = async (path, body) => {
  const j = await (await fetch(RU + path, { method: 'POST', headers: { Authorization: `Bearer ${RT}` }, body: JSON.stringify(body) })).json();
  if (j.error) throw new Error('Redis: ' + j.error);
  return j;
};
const redis = async (...cmd) => (await rcall('', cmd)).result;
const rp = cmds => cmds.length ? rcall('/pipeline', cmds) : [];

const DEFAULTS = () => ({ welcome: 'Xin chào {name}! 👋', welcomePhoto: '', welcomeButtons: '', groupWelcome: '', commands: [], autos: [], menus: [], people: {}, bans: [], votes: {}, settings: {}, texts: {}, strikes: {}, dels: [], chats: {}, users: {}, scheduled: [], last: null, files: {}, welcomeFile: '' });
let db, ME, dirty = false, loadedAt = 0;
const pend = []; // các thao tác Redis đang chạy, phải đợi xong trước khi trả lời
const save = () => { dirty = true; };
async function load() {
  if (db && (dirty || Date.now() - loadedAt < 2000)) return; // đang có thay đổi chưa lưu hoặc dữ liệu còn mới
  const v = await redis('GET', 'db');
  db = { ...DEFAULTS(), ...(v ? JSON.parse(v) : {}) };
  db.settings = { voteKick: true, votes: 5, voteMinutes: 10, adminCmds: true, autoDelete: 0, badWords: [], maxStrikes: 5, exemptAdmins: true, storageChat: '', ...db.settings };
  loadedAt = Date.now();
}
async function commit() {
  await Promise.all(pend.splice(0));
  if (dirty) { dirty = false; await redis('SET', 'db', JSON.stringify(db)); loadedAt = Date.now(); }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const day = d => new Date(d).toISOString().slice(0, 10);

async function tg(method, body) {
  const opt = body instanceof FormData ? { method: 'POST', body }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) };
  const j = await (await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, opt)).json();
  if (!j.ok) throw new Error(j.description);
  return j.result;
}

// Nút bấm lưu dạng JSON: [[{t: tên, k: loại, v: giá trị}]]. Vẫn đọc được kiểu cũ (mỗi dòng một hàng, "Tên | link")
function parseBtns(x) {
  if (Array.isArray(x)) return x;
  const s = String(x || '').trim();
  if (s.startsWith('[')) { try { return JSON.parse(s); } catch { return []; } }
  return s.split('\n').map(line => line.split(';').map(b => {
    const [t, v] = b.split('|').map(z => z.trim());
    if (!t || !v) return null;
    if (/^(https?|tg):\/\//.test(v)) return { t, k: 'url', v };
    return /^menu:/i.test(v) ? { t, k: 'menu', v: v.slice(5).trim() } : { t, k: 'cmd', v: v.replace(/^\//, '') };
  }).filter(Boolean)).filter(r => r.length);
}
function keep(v) { // callback_data chỉ chứa được 64 byte, nên nội dung của nút "gửi tin" và "popup" được lưu lại
  const id = crypto.createHash('sha1').update(v).digest('hex').slice(0, 12);
  if (db.texts[id] !== v) { db.texts[id] = v; const k = Object.keys(db.texts); if (k.length > 1000) delete db.texts[k[0]]; save(); }
  return id;
}
function keyboard(x) {
  const rows = parseBtns(x).map(r => (Array.isArray(r) ? r : []).map(b => {
    const t = String(b?.t || '').trim().slice(0, 64), v = String(b?.v ?? '').trim();
    if (!t || !v) return null;
    if (b.k === 'url') return { text: t, url: /^(https?|tg):\/\//.test(v) ? v : v.startsWith('@') ? 'https://t.me/' + v.slice(1) : 'https://' + v };
    if (b.k === 'menu') return { text: t, callback_data: ('menu:' + v.toLowerCase()).slice(0, 60) };
    if (b.k === 'cmd') return { text: t, callback_data: ('cmd:' + v.replace(/^\//, '')).slice(0, 60) };
    if (b.k === 'copy') return { text: t, copy_text: { text: v.slice(0, 256) } };
    if (b.k === 'text' || b.k === 'alert') return { text: t, callback_data: (b.k === 'text' ? 'tx:' : 'al:') + keep(v) };
    return null;
  }).filter(Boolean)).filter(r => r.length);
  return rows.length ? { inline_keyboard: rows.slice(0, 20) } : undefined;
}

const fill = (s, u, c) => String(s || '')
  .replace(/{name}/g, esc(u?.first_name || 'bạn'))
  .replace(/{username}/g, u?.username ? '@' + u.username : esc(u?.first_name || 'bạn'))
  .replace(/{group}/g, esc(c?.title || ''));

// Gửi tin có ảnh, định dạng HTML, nút bấm. Nếu HTML lỗi thì gửi lại dạng thường.
const FILE_METHOD = { photo: 'sendPhoto', video: 'sendVideo', audio: 'sendAudio' };
function kindOf(mime) { return /^image\//.test(mime) ? 'photo' : /^video\//.test(mime) ? 'video' : /^audio\//.test(mime) ? 'audio' : 'document'; }
async function deliver(chat_id, m, u, c, ttl) {
  const text = fill(m.text, u, c), reply_markup = keyboard(m.buttons), f = m.file && db.files[m.file];
  const go = pm => {
    if (f) { const method = FILE_METHOD[f.kind] || 'sendDocument'; return tg(method, { chat_id, [f.kind === 'document' ? 'document' : f.kind]: f.file_id, caption: text.slice(0, 1024) || undefined, parse_mode: pm, reply_markup }); }
    if (m.photo) return tg('sendPhoto', { chat_id, photo: m.photo, caption: text.slice(0, 1024), parse_mode: pm, reply_markup });
    return tg('sendMessage', { chat_id, text: text || '…', parse_mode: pm, reply_markup });
  };
  let r;
  try { r = await go('HTML'); } catch (e) { if (/parse entities/i.test(e.message)) r = await go(undefined); else throw e; }
  track(chat_id, r.message_id, ttl);
  return r;
}

function bump(k) { // đếm thống kê bằng Redis để nhiều yêu cầu cùng lúc không ghi đè nhau
  const d = day(Date.now());
  pend.push(rp([['HINCRBY', 'st:' + d, k, 1], ['EXPIRE', 'st:' + d, 3456000]]));
}
const setIf = (o, k, v) => { if (JSON.stringify(o[k]) !== JSON.stringify(v)) { o[k] = v; save(); } };
const remember = c => setIf(db.chats, c.id, { id: c.id, title: c.title || c.first_name || String(c.id), type: c.type, username: c.username || '' });

const RES = ['start', 'kick', 'ban', 'unban', 'votekick', 'xoa', 'xoauser'];
const MODCMDS = [['votekick', 'Vote kick thành viên (reply tin nhắn)'], ['kick', 'Kick thành viên (admin)'], ['ban', 'Ban thành viên: /ban [số ngày] (admin)'], ['unban', 'Gỡ ban (admin)'], ['xoa', 'Xoá tin: reply, /xoa 1-100 hoặc /xoa all (admin)'], ['xoauser', 'Xoá tin của một người (admin)']];
async function syncMenu() {
  const list = db.commands.filter(c => c.name && c.desc && c.on !== false).map(c => ({ command: c.name, description: c.desc.slice(0, 256) }));
  await tg('setMyCommands', { commands: list });
  const mods = MODCMDS.filter(([n]) => n === 'votekick' ? db.settings.voteKick : db.settings.adminCmds).map(([command, description]) => ({ command, description }));
  await tg('setMyCommands', { commands: [...list, ...mods], scope: { type: 'all_group_chats' } });
}

async function run(chat, name, user) {
  let c;
  if (name === 'start') c = { text: db.welcome, photo: db.welcomePhoto, file: db.welcomeFile, buttons: db.welcomeButtons };
  else { c = db.commands.find(x => x.name === name && x.on !== false); if (!c) return; pend.push(redis('HINCRBY', 'uses', name, 1)); }
  bump('cmds');
  await deliver(chat.id, c, user, chat);
}

async function handle(u) {
  if (u.my_chat_member) {
    const { chat, new_chat_member: n } = u.my_chat_member, ok = ['member', 'administrator'].includes(n.status);
    if (chat.type === 'private') { if (db.users[chat.id]) db.users[chat.id].blocked = !ok; }
    else if (ok) remember(chat); else delete db.chats[chat.id];
    save();
  }
  const m = u.message;
  if (m) {
    bump('msgs'); seen(m.from); seen(m.reply_to_message?.from); (m.new_chat_members || []).forEach(seen);
    if (m.chat.type !== 'private') logMsg(m.chat.id, m.message_id, m.from?.id);
    if (m.chat.type === 'private') setIf(db.users, m.from.id, { id: m.from.id, name: m.from.first_name, username: m.from.username || '', ts: db.users[m.from.id]?.ts || Date.now(), blocked: false });
    else remember(m.chat);
    if (await filterMsg(m)) return;
    if (db.groupWelcome) for (const n of m.new_chat_members || []) if (!n.is_bot) await deliver(m.chat.id, { text: db.groupWelcome }, n, m.chat);
    const mt = m.text ? /^\/(\w+)(?:@(\w+))?/.exec(m.text) : null;
    if (mt) {
      if (!mt[2] || mt[2].toLowerCase() === ME.username.toLowerCase()) {
        const name = mt[1].toLowerCase();
        if (name !== 'start' && RES.includes(name)) await mod(m, name); else await run(m.chat, name, m.from);
      }
    }
    else if (m.text) {
      const t = m.text.toLowerCase(), a = db.autos.find(a => a.on !== false && a.kw && t.includes(a.kw.toLowerCase()));
      if (a) await deliver(m.chat.id, a, m.from, m.chat);
    }
  }
  if (u.edited_message) { seen(u.edited_message.from); await filterMsg(u.edited_message); }
  const q = u.callback_query;
  if (q) {
    seen(q.from);
    if (!/^(vk|al):/.test(q.data || '')) tg('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
    if (q.data?.startsWith('cmd:') && q.message) await run(q.message.chat, q.data.slice(4), q.from);
    else if (q.data?.startsWith('menu:') && q.message) await showMenu(q, q.data.slice(5));
    else if (q.data?.startsWith('tx:') && q.message) { const t = db.texts[q.data.slice(3)]; if (t) await deliver(q.message.chat.id, { text: t }, q.from, q.message.chat); }
    else if (q.data?.startsWith('al:')) {
      const t = (db.texts[q.data.slice(3)] || '').replace(/{name}/g, q.from.first_name || 'bạn').replace(/<[^>]+>/g, '');
      await tg('answerCallbackQuery', { callback_query_id: q.id, text: t.slice(0, 200), show_alert: true }).catch(() => {});
    }
    else if (q.data?.startsWith('vk:')) await vote(q);
  }
}

// ---------- Webhook và công việc định kỳ ----------
const WH_SECRET = crypto.createHash('sha256').update('wh:' + TOKEN).digest('hex').slice(0, 40);
async function ensureWebhook(req) { // đăng ký địa chỉ nhận tin với Telegram
  const url = `https://${req.headers['x-forwarded-host'] || req.headers.host}/api/webhook`;
  if ((await tg('getWebhookInfo')).url !== url) await tg('setWebhook', { url, secret_token: WH_SECRET, allowed_updates: ['message', 'edited_message', 'callback_query', 'my_chat_member'] });
}
const bg = p => waitUntil(Promise.resolve(p).catch(e => console.error('bg:', e.message)).then(commit));
async function tick() { // chạy ở đầu mỗi yêu cầu: dọn vote hết hạn, xoá tin đến hạn, gửi tin hẹn giờ
  const now = Date.now();
  for (const k in db.votes) if (db.votes[k].exp < now) { delete db.votes[k]; save(); }
  const due = db.dels.filter(d => d.at <= now);
  if (due.length) { db.dels = db.dels.filter(d => d.at > now); save(); waitUntil(Promise.all(due.map(d => tg('deleteMessage', { chat_id: d.c, message_id: d.id }).catch(() => {})))); }
  for (const s of db.scheduled.filter(s => !s.done && s.at <= now)) { s.done = true; save(); bg(broadcast(s.to, s)); }
}

// ---------- Menu nút, kiểm duyệt: kick, ban, vote kick, mời ----------
async function showMenu(q, name) {
  const mn = db.menus.find(x => x.name === name && x.on !== false);
  if (!mn) return;
  const msg = q.message, rows = parseBtns(mn.buttons);
  if (mn.back) rows.push([{ t: '⬅ Quay lại', k: mn.back.startsWith('menu:') ? 'menu' : 'cmd', v: mn.back.replace(/^menu:/, '') }]);
  const m = { ...mn, buttons: rows };
  if (!msg.photo && !mn.photo) {
    try { await tg('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text: fill(m.text, q.from, msg.chat) || '…', parse_mode: 'HTML', reply_markup: keyboard(m.buttons) }); return; }
    catch (e) { if (/not modified/i.test(e.message)) return; }
  }
  tg('deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id }).catch(() => {});
  await deliver(msg.chat.id, m, q.from, msg.chat);
}

const seen = u => {
  if (!u || u.is_bot) return;
  setIf(db.people, u.id, { id: u.id, name: u.first_name || '', username: u.username || '' });
  const k = Object.keys(db.people); if (k.length > 1000) { delete db.people[k[0]]; save(); }
};
function findUser(s) {
  s = String(s || '').trim();
  if (/^-?\d+$/.test(s)) return Number(s);
  const n = s.replace(/^@/, '').toLowerCase();
  const p = [...Object.values(db.people), ...Object.values(db.users)].find(p => p.username?.toLowerCase() === n);
  if (!p) throw new Error(`Không tìm thấy @${n}. Hãy dùng ID số, hoặc để người đó nhắn tin trong nhóm trước`);
  return p.id;
}
async function isAdmin(chat_id, user_id) {
  try { return ['creator', 'administrator'].includes((await tg('getChatMember', { chat_id, user_id })).status); } catch { return false; }
}
async function kickUser(chat_id, user_id) { // kick = đuổi ra nhưng vẫn vào lại được
  await tg('banChatMember', { chat_id, user_id });
  await tg('unbanChatMember', { chat_id, user_id, only_if_banned: true });
}
async function banUser(chat, user, days, reason, name) { // days = 0 là vĩnh viễn (trên 366 ngày Telegram cũng tính là vĩnh viễn)
  const until = days > 0 ? Math.floor(Date.now() / 1000) + Math.round(days * 86400) : 0;
  await tg('banChatMember', { chat_id: chat.id, user_id: user, ...(until ? { until_date: until } : {}) });
  db.bans.push({ id: crypto.randomUUID(), chat_id: chat.id, chat: chat.title, user, name, until: until && days <= 366 ? until * 1000 : 0, reason, ts: Date.now() });
  save();
}
async function unbanUser(chat, user) {
  await tg('unbanChatMember', { chat_id: chat.id, user_id: user, only_if_banned: true });
  db.bans = db.bans.filter(b => !(String(b.chat_id) === String(chat.id) && String(b.user) === String(user)));
  save();
}

async function mod(m, name) {
  const chat = m.chat; if (chat.type === 'private') return;
  const say = t => tg('sendMessage', { chat_id: chat.id, text: t, parse_mode: 'HTML', reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } }).then(r => track(chat.id, r.message_id)).catch(() => {});
  try {
    const target = m.reply_to_message?.from, parts = m.text.trim().split(/\s+/).slice(1);
    if (name === 'votekick') {
      if (!db.settings.voteKick) return;
      if (!target) return say('Hãy trả lời (reply) tin nhắn của người cần vote kick bằng /votekick');
      return await startVote(chat, m.from, target, say);
    }
    if (!db.settings.adminCmds) return;
    if (!(await isAdmin(chat.id, m.from.id))) return say('Chỉ quản trị viên mới dùng được lệnh này.');
    if (name === 'xoa' || name === 'xoauser') return await cleanCmd(m, name, target, parts, say);
    let uid = target?.id; if (!uid && parts[0]) uid = findUser(parts.shift());
    if (!uid) return say('Hãy reply tin nhắn của người đó, hoặc ghi ID/@username sau lệnh.');
    if (uid === ME.id || await isAdmin(chat.id, uid)) return say('Không thể thao tác với quản trị viên hoặc bot.');
    const raw = target?.first_name || db.people[uid]?.name || String(uid), nm = esc(raw);
    if (name === 'kick') { await kickUser(chat.id, uid); return say(`👢 Đã kick <b>${nm}</b>.`); }
    if (name === 'unban') { await unbanUser(chat, uid); return say(`✅ Đã gỡ ban <b>${nm}</b>.`); }
    const days = /^\d+(\.\d+)?$/.test(parts[0] || '') ? Number(parts.shift()) : 0;
    await banUser(chat, uid, days, parts.join(' '), raw);
    say(`🚫 Đã ban <b>${nm}</b> ${days ? days + ' ngày' : 'vĩnh viễn'}.`);
  } catch (e) { say(`Không thực hiện được: ${esc(e.message)}. Bot cần là quản trị viên có đủ quyền (chặn thành viên, xoá tin nhắn).`); }
}

const voteBtn = (key, v) => ({ inline_keyboard: [[{ text: `👍 Đồng ý kick (${v.voters.length}/${v.need})`, callback_data: 'vk:' + key }]] });
async function startVote(chat, from, target, say) {
  if (target.is_bot || target.id === ME.id) return say('Không thể vote kick bot.');
  if (target.id === from.id) return say('Bạn không thể vote kick chính mình.');
  if (await isAdmin(chat.id, target.id)) return say('Không thể vote kick quản trị viên.');
  if (Object.values(db.votes).some(x => x.chat === chat.id && x.target === target.id && x.exp > Date.now())) return say('Đang có phiên vote kick người này rồi.');
  const key = crypto.randomBytes(4).toString('hex'), { votes: need, voteMinutes: min } = db.settings;
  const v = { chat: chat.id, target: target.id, name: target.first_name || String(target.id), voters: [from.id], need, exp: Date.now() + min * 60000 };
  const msg = await tg('sendMessage', { chat_id: chat.id, parse_mode: 'HTML', reply_markup: voteBtn(key, v),
    text: `🗳 <b>Vote kick</b>: ${esc(v.name)}\nCần <b>${need}</b> phiếu trong ${min} phút. Bấm nút bên dưới để bỏ phiếu.` });
  v.msg = msg.message_id; db.votes[key] = v; save(); track(chat.id, msg.message_id, 'keep');
}
async function vote(q) {
  const v = db.votes[q.data.slice(3)];
  const ans = t => tg('answerCallbackQuery', { callback_query_id: q.id, text: t }).catch(() => {});
  if (!v || v.exp < Date.now()) return ans('Phiên vote đã kết thúc.');
  if (q.from.id === v.target) return ans('Bạn không thể bỏ phiếu cho chính mình.');
  if (v.voters.includes(q.from.id)) return ans('Bạn đã bỏ phiếu rồi.');
  v.voters.push(q.from.id); save();
  const edit = text => tg('editMessageText', { chat_id: v.chat, message_id: v.msg, text, parse_mode: 'HTML' }).catch(() => {});
  if (v.voters.length < v.need) {
    await ans('Đã ghi nhận phiếu của bạn.');
    return tg('editMessageReplyMarkup', { chat_id: v.chat, message_id: v.msg, reply_markup: voteBtn(q.data.slice(3), v) }).catch(() => {});
  }
  delete db.votes[q.data.slice(3)]; save();
  await ans('Đủ phiếu, đang kick…');
  try { await kickUser(v.chat, v.target); await edit(`👢 Đã kick <b>${esc(v.name)}</b> sau khi đủ ${v.need} phiếu.`); }
  catch (e) { await edit(`Không kick được: ${esc(e.message)}. Bot cần là quản trị viên có quyền chặn thành viên.`); }
}

// ---------- Dọn tin nhắn, tự xoá, từ khoá cấm, gậy ----------
// Telegram không cho bot đọc lịch sử chat, nên bot ghi lại ID tin nhắn nó thấy (tối đa 2000 tin mỗi nhóm, 48 giờ gần nhất)
const logMsg = (chat, id, uid) => { pend.push(rp([['RPUSH', 'm:' + chat, `${id},${uid},${Date.now()}`], ['LTRIM', 'm:' + chat, -2000, -1]])); };
const getLog = async chat => ((await redis('LRANGE', 'm:' + chat, 0, -1)) || []).map(x => x.split(',').map(Number));
function track(chat_id, message_id, ttl) { // ghi nhận tin bot gửi, và hẹn giờ xoá nếu có cài đặt
  if (!message_id) return;
  if (Number(chat_id) < 0) logMsg(chat_id, message_id, ME?.id);
  const sec = typeof ttl === 'number' ? ttl : ttl === 'keep' ? 0 : db.settings.autoDelete;
  if (sec <= 0) return;
  if (sec <= 45) waitUntil(sleep(sec * 1000).then(() => tg('deleteMessage', { chat_id, message_id })).catch(() => {})); // xoá đúng giờ
  else { db.dels.push({ c: chat_id, id: message_id, at: Date.now() + sec * 1000 }); save(); } // xoá khi có hoạt động tiếp theo
}
async function purge(chat_id, ids) {
  ids = [...new Set(ids)]; let okc = 0, err;
  for (let i = 0; i < ids.length; i += 100) {
    try { await tg('deleteMessages', { chat_id, message_ids: ids.slice(i, i + 100) }); okc++; } catch (e) { err = e; }
  }
  if (!okc && err) throw err;
  const gone = new Set(ids), keep = (await getLog(chat_id)).filter(e => !gone.has(e[0]));
  await rp([['DEL', 'm:' + chat_id], ...(keep.length ? [['RPUSH', 'm:' + chat_id, ...keep.map(e => e.join(','))]] : [])]);
  return ids.length;
}
const notice = (chat_id, text, ttl = 10) => tg('sendMessage', { chat_id, text, parse_mode: 'HTML' }).then(r => track(chat_id, r.message_id, ttl)).catch(() => {});

async function cleanCmd(m, name, target, parts, say) {
  const log = await getLog(m.chat.id); let ids;
  if (name === 'xoauser') {
    let uid = target?.id; if (!uid && parts[0]) uid = findUser(parts.shift());
    if (!uid) return say('Dùng: reply tin nhắn của người đó rồi gõ /xoauser, hoặc /xoauser @username [số tin]');
    const n = parseInt(parts[0], 10); let l = log.filter(e => e[1] === uid); if (n > 0) l = l.slice(-n);
    ids = l.map(e => e[0]);
  } else if (target) ids = [m.reply_to_message.message_id];
  else if ((parts[0] || '').toLowerCase() === 'all') ids = log.map(e => e[0]);
  else {
    const n = parseInt(parts[0], 10);
    if (!(n >= 1 && n <= 100)) return say('Dùng: /xoa (reply tin nhắn) · /xoa 1-100 · /xoa all · /xoauser @username [số tin]');
    ids = log.slice(-(n + 1)).map(e => e[0]);
  }
  ids.push(m.message_id);
  const k = await purge(m.chat.id, ids);
  await notice(m.chat.id, `🧹 Đã xoá ${k - 1} tin nhắn.`, 5);
}

// Từ khoá cấm: mặc định khớp nguyên từ/cụm từ; dấu * ở đầu = khớp khi nằm trong chữ khác
let badKey = '', badRes = [];
function badMatch(t) {
  const k = db.settings.badWords.join('\n');
  if (k !== badKey) {
    badKey = k;
    badRes = db.settings.badWords.map(w => {
      const sub = w.startsWith('*'), x = w.replace(/^\*/, '').trim().toLowerCase(); if (!x) return null;
      const e = x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(sub ? e : `(?<![\\p{L}\\p{N}_])${e}(?![\\p{L}\\p{N}_])`, 'iu');
    }).filter(Boolean);
  }
  return badRes.some(r => r.test(t));
}
async function filterMsg(m) {
  const t = m.text || m.caption;
  if (!t || !m.from || m.from.is_bot || !badMatch(t)) return false;
  const group = m.chat.type !== 'private';
  if (group && db.settings.exemptAdmins && await isAdmin(m.chat.id, m.from.id)) return false;
  await tg('deleteMessage', { chat_id: m.chat.id, message_id: m.message_id }).catch(() => {});
  if (!group) { await notice(m.chat.id, '🚫 Tin nhắn có từ khoá bị cấm nên đã bị xoá.'); return true; }
  const key = `${m.chat.id}:${m.from.id}`, name = m.from.first_name || String(m.from.id), max = db.settings.maxStrikes;
  const s = (db.strikes[key] ||= { key, chat_id: m.chat.id, chat: m.chat.title || '', user: m.from.id, name, n: 0 });
  s.n++; s.ts = Date.now(); s.name = name; save();
  if (s.n < max) await notice(m.chat.id, `⚠️ <b>${esc(name)}</b> dùng từ khoá bị cấm. Gậy: <b>${s.n}/${max}</b>`);
  else {
    try { await banUser(m.chat, m.from.id, 0, `Đủ ${max} gậy`, name); delete db.strikes[key]; save(); await notice(m.chat.id, `🚫 <b>${esc(name)}</b> đã đủ ${max} gậy và bị ban vĩnh viễn.`, 15); }
    catch (e) { await notice(m.chat.id, `⚠️ <b>${esc(name)}</b> đã đủ ${max} gậy nhưng bot không ban được: ${esc(e.message)}`, 15); }
  }
  return true;
}
// ---------- Gửi hàng loạt & hẹn giờ ----------
const targets = t => t === 'users' ? Object.values(db.users).filter(u => !u.blocked).map(u => u.id)
  : t === 'chats' ? Object.keys(db.chats) : [].concat(t);

async function broadcast(t, msg) {
  const ids = targets(t); let ok = 0, fail = 0;
  db.last = { total: ids.length, ok, fail, running: true, ts: Date.now() };
  for (const id of ids) {
    try { await deliver(id, msg, undefined, undefined, 'keep'); ok++; }
    catch (e) { fail++; if (/blocked|deactivated|chat not found/.test(e.message) && db.users[id]) db.users[id].blocked = true; }
    Object.assign(db.last, { ok, fail }); save();
    if ((ok + fail) % 20 === 0) await commit();
    await sleep(50); // ~20 tin/giây, dưới giới hạn 30/giây của Telegram
  }
  db.last.running = false; save(); await commit();
}
// ---------- Dashboard API và webhook ----------
const app = express();
app.set('trust proxy', true);
// Trang Dashboard nhúng sẵn trong file này, nên hiện được dù Vercel có phục vụ thư mục public hay không
const PAGE = "<!doctype html>\n<html lang=\"vi\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>Quản lý bot Telegram</title>\n<style>\n:root{--bg:#e8edf2;--pn:#fff;--tx:#15212c;--mu:#64768a;--ln:#d5dee7;--ac:#2481cc;--on:#fff;--er:#c8412f;--chat:#bcd3e4;--bub:#fff;--kb:rgba(36,129,204,.16)}\n@media(prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#0c131a;--pn:#141e28;--tx:#e5ecf2;--mu:#8a9db0;--ln:#233140;--ac:#4ea4ea;--on:#07121b;--er:#ef7b6b;--chat:#0e1822;--bub:#1d2b39;--kb:rgba(78,164,234,.2)}}\n:root[data-theme=dark]{--bg:#0c131a;--pn:#141e28;--tx:#e5ecf2;--mu:#8a9db0;--ln:#233140;--ac:#4ea4ea;--on:#07121b;--er:#ef7b6b;--chat:#0e1822;--bub:#1d2b39;--kb:rgba(78,164,234,.2)}\n*{box-sizing:border-box}\nbody{margin:0;background:var(--bg);color:var(--tx);font:15px/1.5 system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif}\nh1{font-size:26px;margin:0 0 16px;letter-spacing:-.01em}\nh2{font-size:15px;margin:0 0 12px}\nlabel{display:block;font-size:13px;color:var(--mu);margin:12px 0 4px}\ninput,textarea,select{width:100%;padding:9px 10px;border:1px solid var(--ln);border-radius:8px;background:transparent;color:var(--tx);font:inherit}\ntextarea{min-height:84px;resize:vertical}\ninput[type=checkbox]{width:auto}\n:focus-visible{outline:2px solid var(--ac);outline-offset:1px}\nbutton{padding:9px 16px;border:0;border-radius:8px;background:var(--ac);color:var(--on);font:inherit;font-weight:600;cursor:pointer}\nbutton.sec,button.link{background:transparent;color:var(--tx);border:1px solid var(--ln)}\nbutton.link{border:0;text-align:left;color:var(--mu);padding:7px 10px;font-weight:500}\nbutton.danger{background:transparent;color:var(--er);border:1px solid var(--ln)}\n.shell{display:none;min-height:100vh;grid-template-columns:220px 1fr}\naside{background:var(--pn);border-right:1px solid var(--ln);padding:18px 12px;position:sticky;top:0;height:100vh;display:flex;flex-direction:column;gap:2px}\n.brand{padding:0 10px 14px;display:flex;flex-direction:column}.brand span{color:var(--mu);font-size:13px}\nnav{display:flex;flex-direction:column;gap:2px;flex:1}\nnav button{background:transparent;color:var(--tx);text-align:left;font-weight:500;padding:9px 10px}\nnav button.on{background:var(--kb);color:var(--ac);font-weight:700}\nmain{padding:24px;max-width:1080px;width:100%}\n.view{display:none}.view.on{display:block}\n.panel{background:var(--pn);border:1px solid var(--ln);border-radius:12px;padding:16px;margin-bottom:16px}\n.split{display:grid;grid-template-columns:1fr 330px;gap:16px;align-items:start}\n.phone{background:var(--chat);border:1px solid var(--ln);border-radius:16px;padding:14px;min-height:180px;position:sticky;top:16px}\n.msg{background:var(--bub);border-radius:14px 14px 14px 4px;max-width:92%;overflow:hidden}\n.msg img{width:100%;display:block}\n.tx{padding:8px 12px;white-space:pre-wrap;word-break:break-word}\n.tx a{color:var(--ac)}\n.kb{display:flex;gap:4px;margin-top:4px;max-width:92%}\n.kb span{flex:1;text-align:center;background:var(--kb);border-radius:8px;padding:6px 8px;font-size:13px;font-weight:600}\n.meta{color:var(--mu);font-size:13px}\n.bar{display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap}\n.chips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}\n.chip{background:var(--pn);color:var(--tx);border:1px solid var(--ln);padding:6px 12px}\n.chip.on{border-color:var(--ac);color:var(--ac)}.chip.off{opacity:.5}\n.row2{display:flex;justify-content:space-between;align-items:center;margin-top:14px}\n.chk{display:flex;gap:8px;align-items:center;margin:0;color:var(--tx);font-size:14px}\n.kpis{display:flex;flex-wrap:wrap;background:var(--pn);border:1px solid var(--ln);border-radius:12px;margin-bottom:16px}\n.kpis>div{flex:1;min-width:150px;padding:16px 18px;border-right:1px solid var(--ln)}.kpis>div:last-child{border:0}\n.kpis b{display:block;font-size:30px;line-height:1.1;font-variant-numeric:tabular-nums}\n.kpis span{color:var(--mu);font-size:13px}\n.bars{display:flex;gap:10px;height:160px}\n.bars>div{flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;font-size:12px;color:var(--mu)}\n.bars i{display:block;width:100%;background:var(--ac);border-radius:5px 5px 0 0;min-height:2px;margin-top:4px}\n.list>div{display:flex;justify-content:space-between;gap:10px;align-items:center;padding:9px 0;border-top:1px solid var(--ln)}\n.list>div:first-child{border-top:0}\nhr{border:0;border-top:1px solid var(--ln);margin:18px 0}\n#login{max-width:340px;margin:16vh auto;padding:0 16px}\n#avatar{width:72px;height:72px;border-radius:50%;object-fit:cover;background:var(--ln)}\n#toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:var(--tx);color:var(--bg);padding:10px 16px;border-radius:8px;display:none;max-width:90%;z-index:9}\n.brow{border:1px solid var(--ln);border-radius:10px;padding:10px;margin-bottom:8px}\n.bh{display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--mu);margin-bottom:8px}\n.bbtn{display:grid;grid-template-columns:1fr 150px 1.4fr 36px;gap:6px;margin-bottom:6px;align-items:start}\n.bbtn textarea{min-height:0;height:40px}\nbutton.sm{padding:4px 10px;font-size:13px;font-weight:500;background:transparent;color:var(--tx);border:1px solid var(--ln)}\n@media(max-width:860px){.bbtn{grid-template-columns:1fr 1fr}}\n@media(max-width:860px){.shell{grid-template-columns:1fr}aside{position:static;height:auto}nav{flex-direction:row;flex-wrap:wrap}.split{grid-template-columns:1fr}.phone{position:static}main{padding:16px}}\n@media(prefers-reduced-motion:no-preference){.view.on{animation:in .15s ease-out}@keyframes in{from{opacity:.4}}}\n</style>\n</head>\n<body>\n<div id=\"login\"><div class=\"panel\">\n  <h1>Đăng nhập</h1>\n  <label for=\"pw\">Mật khẩu quản trị</label>\n  <input id=\"pw\" type=\"password\" autocomplete=\"current-password\">\n  <p><button onclick=\"login()\">Đăng nhập</button></p>\n</div></div>\n\n<div id=\"app\" class=\"shell\">\n  <aside>\n    <div class=\"brand\"><b id=\"bn\"></b><span id=\"bu\"></span></div>\n    <nav id=\"nav\"></nav>\n    <button class=\"link\" onclick=\"theme()\">Đổi giao diện sáng/tối</button>\n    <button class=\"link\" onclick=\"logout()\">Đăng xuất</button>\n  </aside>\n  <main>\n    <div class=\"view\" id=\"v-home\"></div><div class=\"view\" id=\"v-profile\"></div><div class=\"view\" id=\"v-welcome\"></div>\n    <div class=\"view\" id=\"v-commands\"></div><div class=\"view\" id=\"v-autos\"></div><div class=\"view\" id=\"v-send\"></div><div class=\"view\" id=\"v-chats\"></div><div class=\"view\" id=\"v-bot\"></div><div class=\"view\" id=\"v-menus\"></div><div class=\"view\" id=\"v-files\"></div>\n  </main>\n</div>\n<div id=\"toast\" role=\"status\"></div>\n\n<script>\nlet T=localStorage.getItem('t'),S={},CUR='home',PVsrc=null,avatar=null;\nconst SEL={commands:0,menus:0,autos:0},MSG={to:'chats',text:'',photo:'',file:'',buttons:'',at:''},MOD={chat:'all',user:'',days:'0',reason:'',hours:'24',single:true,out:''},CLN={chat:'',n:'10',un:'',user:'',out:''};\nconst $=id=>document.getElementById(id);\nconst esc=s=>String(s??'').replace(/[&<>\"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;'}[c]));\nconst NAV=[['home','Tổng quan'],['profile','Hồ sơ bot'],['welcome','Lời chào'],['commands','Lệnh'],['menus','Menu nút'],['autos','Tự động trả lời'],['files','Quản lý file'],['bot','Setting Bot'],['send','Gửi tin và hẹn giờ'],['chats','Nhóm, kênh và người dùng']];\nconst CFG={\n  commands:{title:'Lệnh',label:x=>'/'+(x.name||'…'),blank:{name:'',desc:'',text:'',photo:'',file:'',buttons:'',on:true},\n    fields:[['name','Tên lệnh (không có dấu /)'],['desc','Mô tả trong menu của Telegram'],['text','Nội dung trả lời','area'],['photo','Link ảnh (tuỳ chọn)'],['file','Tệp đính kèm (tuỳ chọn, thay cho ảnh)','file'],['buttons','Nút bấm','btn']]},\n  menus:{title:'Menu nút (nhóm nút)',label:x=>x.name||'…',blank:{name:'',text:'',photo:'',file:'',buttons:'',back:'',on:true},\n    fields:[['name','Tên menu (chữ thường không dấu, không khoảng trắng)'],['text','Nội dung hiện ra khi mở menu','area'],['photo','Link ảnh (tuỳ chọn)'],['file','Tệp đính kèm (tuỳ chọn, thay cho ảnh)','file'],['buttons','Các nút trong menu','btn'],['back','Nút quay lại (tuỳ chọn)','back']]},\n  autos:{title:'Tự động trả lời',label:x=>x.kw||'(từ khoá trống)',blank:{kw:'',text:'',photo:'',file:'',buttons:'',on:true},\n    fields:[['kw','Từ khoá: tin nhắn chứa cụm này sẽ được trả lời'],['text','Nội dung trả lời','area'],['photo','Link ảnh (tuỳ chọn)'],['file','Tệp đính kèm (tuỳ chọn, thay cho ảnh)','file'],['buttons','Nút bấm','btn']]}\n};\nconst KBHINT='Mỗi nút có thể mở link, gửi tin nhắn, hiện popup, mở menu, chạy lệnh hoặc sao chép văn bản.';\nconst KBHINT0='Mỗi dòng là một hàng nút (một nút lẻ thì chỉ ghi một nút), các nút cùng hàng cách nhau bằng dấu ;. Mỗi nút viết “Tên | link”, “Tên | /lệnh” hoặc “Tên | menu:ten_menu” để bấm vào là hiện ra cả nhóm nút.';\n\nfunction toast(m){const t=$('toast');t.textContent=m;t.style.display='block';clearTimeout(toast.i);toast.i=setTimeout(()=>t.style.display='none',3200)}\nasync function api(p,b){\n  const r=await fetch('/api/'+p,{method:b?'POST':'GET',headers:{'Content-Type':'application/json','x-token':T||''},body:b?JSON.stringify(b):undefined});\n  const j=await r.json();\n  if(r.status===401&&p!=='login')logout();\n  if(!r.ok)throw new Error(j.error||'Có lỗi xảy ra');\n  return j;\n}\nconst run=async(fn,ok)=>{try{await fn();if(ok)toast(ok)}catch(e){toast(e.message)}};\nfunction theme(){const r=document.documentElement,d=r.dataset.theme||(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light');r.dataset.theme=d==='dark'?'light':'dark';localStorage.setItem('th',r.dataset.theme)}\nif(localStorage.getItem('th'))document.documentElement.dataset.theme=localStorage.getItem('th');\n\nfunction logout(){localStorage.removeItem('t');T=null;$('app').style.display='none';$('login').style.display='block'}\n$('pw').addEventListener('keydown',e=>e.key==='Enter'&&login());\nconst login=()=>run(async()=>{const j=await api('login',{password:$('pw').value});T=j.token;localStorage.setItem('t',T);await load()});\n\nasync function load(){\n  S=await api('state');\n  S.w={welcome:S.welcome,welcomePhoto:S.welcomePhoto,welcomeFile:S.welcomeFile,welcomeButtons:S.welcomeButtons,groupWelcome:S.groupWelcome};\n  $('login').style.display='none';$('app').style.display='grid';\n  $('bn').textContent=S.p.name||'Bot';$('bu').textContent='@'+S.me.username+' · ID '+S.me.id;\n  $('nav').innerHTML=NAV.map(([k,l])=>`<button data-k=\"${k}\" onclick=\"go('${k}')\">${l}</button>`).join('');\n  go(CUR);\n}\n\n// ---- Xem trước tin nhắn kiểu Telegram ----\nconst KINDS=[['url','Mở link'],['text','Gửi tin nhắn'],['alert','Hiện popup'],['menu','Mở menu nút'],['cmd','Chạy lệnh'],['copy','Sao chép văn bản']];\nconst parseB=s=>{s=String(s||'').trim();if(s[0]==='['){try{return JSON.parse(s)}catch{return[]}}\n  return s.split('\\n').map(l=>l.split(';').map(b=>{const[t,v]=b.split('|').map(x=>x.trim());if(!t||!v)return null;\n    return /^(https?|tg):\\/\\//.test(v)?{t,k:'url',v}:/^menu:/i.test(v)?{t,k:'menu',v:v.slice(5).trim()}:{t,k:'cmd',v:v.replace(/^\\//,'')}}).filter(Boolean)).filter(r=>r.length)};\nconst parseKb=t=>parseB(t).map(r=>r.filter(b=>b.t&&b.v).map(b=>b.t)).filter(r=>r.length);\nconst fmt=s=>esc(s).replace(/{name}/g,'Minh').replace(/{username}/g,'@minh').replace(/{group}/g,'Nhóm của bạn')\n  .replace(/&lt;(\\/?)(b|i|u|s|code|pre|strong|em)&gt;/g,'<$1$2>')\n  .replace(/&lt;a href=&quot;(https?:\\/\\/[^&\"<>\\s]+)&quot;&gt;/g,'<a href=\"$1\" target=\"_blank\" rel=\"noopener\">').replace(/&lt;\\/a&gt;/g,'</a>');\nfunction bubble(m){\n  const f=m.file&&(S.files||[]).find(x=>x.id===m.file);\n  const head=f?`<div class=\"tx\" style=\"color:var(--mu);border-bottom:1px solid var(--ln);margin-bottom:4px;padding-bottom:6px\">📎 ${esc(f.name)}</div>`:(m.photo?`<img src=\"${esc(m.photo)}\" alt=\"\" onerror=\"this.remove()\">`:'');\n  return `<div class=\"msg\">${head}<div class=\"tx\">${fmt(m.text)||'<span class=\"meta\">Nội dung tin nhắn…</span>'}</div></div>`+\n    parseKb(m.buttons).map(r=>`<div class=\"kb\">${r.map(b=>`<span>${esc(b)}</span>`).join('')}</div>`).join('');\n}\nfunction pv(){const e=document.querySelector('.view.on .pv');if(e&&PVsrc)e.innerHTML=bubble(PVsrc())}\nfunction form(path,fields,o){\n  return fields.map(([k,l,t])=>`<label>${esc(l)}</label>`+(t==='file'?`<select onchange=\"${path}.${k}=this.value;pv()\"><option value=\"\">Không có tệp</option>${(S.files||[]).map(f=>`<option value=\"${esc(f.id)}\" ${o[k]===f.id?'selected':''}>${esc(f.name)} · ${(f.size/1024).toFixed(0)} KB</option>`).join('')}</select>`:t==='btn'?`<div id=\"${bid(path,k)}\">${btnEd(path,k)}</div>`:t==='back'?`<select onchange=\"${path}.${k}=this.value;pv()\"><option value=\"\">Không có nút quay lại</option>${S.menus.map(m=>`<option value=\"menu:${esc(m.name)}\" ${o[k]==='menu:'+m.name?'selected':''}>Về menu: ${esc(m.name)}</option>`).join('')}${['start',...S.commands.map(c=>c.name)].map(n=>`<option value=\"/${esc(n)}\" ${o[k]==='/'+n?'selected':''}>Chạy lệnh: /${esc(n)}</option>`).join('')}</select>`:t==='area'\n    ?`<textarea oninput=\"${path}.${k}=this.value;pv()\">${esc(o[k])}</textarea>`\n    :`<input value=\"${esc(o[k])}\" oninput=\"${path}.${k}=this.value;pv()\">`)).join('');\n}\nconst phone='<div class=\"phone\"><div class=\"pv\"></div></div>';\nconst KPH={url:'https://… hoặc @username',text:'Nội dung bot sẽ gửi khi bấm nút',alert:'Nội dung popup (tối đa 200 ký tự)',copy:'Văn bản sẽ được sao chép (tối đa 256 ký tự)'};\nconst ob=ref=>Function('return '+ref)();\nconst bid=(ref,k)=>'be_'+(ref+k).replace(/\\W/g,'_');\nfunction bval(a,b){\n  const on=`bs(${a},'v',this.value)`;\n  if(b.k==='menu'||b.k==='cmd'){\n    const L=b.k==='menu'?S.menus.map(m=>[m.name,m.name]):[['start','/start'],...S.commands.map(c=>[c.name,'/'+c.name])];\n    if(b.v&&!L.some(x=>x[0]===b.v))L.push([b.v,b.v]);\n    return `<select onchange=\"${on}\"><option value=\"\">${b.k==='menu'?'Chọn menu':'Chọn lệnh'}</option>${L.map(([v,l])=>`<option value=\"${esc(v)}\" ${v===b.v?'selected':''}>${esc(l)}</option>`).join('')}</select>`;\n  }\n  return b.k==='url'?`<input placeholder=\"${KPH.url}\" value=\"${esc(b.v)}\" oninput=\"${on}\">`:`<textarea placeholder=\"${esc(KPH[b.k])}\" oninput=\"${on}\">${esc(b.v)}</textarea>`;\n}\nfunction btnEd(ref,k){\n  const rows=parseB(ob(ref)[k]),a=(i,j)=>`'${ref}','${k}',${i},${j}`;\n  return rows.map((r,i)=>`<div class=\"brow\"><div class=\"bh\"><span>Hàng ${i+1}</span><span><button class=\"sm\" onclick=\"bm('${ref}','${k}',${i},-1)\">Lên</button> <button class=\"sm\" onclick=\"bm('${ref}','${k}',${i},1)\">Xuống</button></span></div>\n    ${r.map((b,j)=>`<div class=\"bbtn\"><input placeholder=\"Tên nút\" value=\"${esc(b.t)}\" oninput=\"bs(${a(i,j)},'t',this.value)\"><select onchange=\"bs(${a(i,j)},'k',this.value,1)\">${KINDS.map(([v,l])=>`<option value=\"${v}\" ${v===b.k?'selected':''}>${l}</option>`).join('')}</select>${bval(a(i,j),b)}<button class=\"sm\" title=\"Xoá nút\" onclick=\"bd(${a(i,j)})\">✕</button></div>`).join('')}\n    <button class=\"sm\" onclick=\"ba('${ref}','${k}',${i})\">Thêm nút cùng hàng</button></div>`).join('')+`<button class=\"sec\" onclick=\"ba('${ref}','${k}',-1)\">Thêm hàng nút</button>`;\n}\nfunction bset(ref,k,rows,re){ob(ref)[k]=rows.length?JSON.stringify(rows):'';if(re)$(bid(ref,k)).innerHTML=btnEd(ref,k);pv()}\nfunction bs(ref,k,i,j,f,val,re){const rows=parseB(ob(ref)[k]);rows[i][j][f]=val;if(f==='k')rows[i][j].v='';bset(ref,k,rows,re)}\nfunction ba(ref,k,i){const rows=parseB(ob(ref)[k]),n={t:'',k:'url',v:''};if(i<0)rows.push([n]);else rows[i].push(n);bset(ref,k,rows,1)}\nfunction bd(ref,k,i,j){const rows=parseB(ob(ref)[k]);rows[i].splice(j,1);if(!rows[i].length)rows.splice(i,1);bset(ref,k,rows,1)}\nfunction bm(ref,k,i,d){const rows=parseB(ob(ref)[k]),j=i+d;if(j<0||j>=rows.length)return;[rows[i],rows[j]]=[rows[j],rows[i]];bset(ref,k,rows,1)}\n\n// ---- Các màn hình ----\nconst R={\n  home(){\n    const d=S.days,mx=Math.max(1,...d.map(x=>x.msgs)),sum=k=>d.reduce((a,x)=>a+x[k],0);\n    const top=[...S.commands].filter(c=>c.uses).sort((a,b)=>b.uses-a.uses).slice(0,5);\n    $('v-home').innerHTML=`<h1>Tổng quan</h1>\n    <div class=\"kpis\"><div><b>${S.totals.active}</b><span>người dùng đang nhận tin (${S.totals.users} tổng cộng)</span></div>\n    <div><b>${S.totals.chats}</b><span>nhóm và kênh</span></div><div><b>${sum('cmds')}</b><span>lệnh được gọi trong 7 ngày</span></div><div><b>${sum('msgs')}</b><span>tin nhắn nhận trong 7 ngày</span></div></div>\n    <div class=\"panel\"><h2>Tin nhắn nhận mỗi ngày</h2><div class=\"bars\">${d.map(x=>`<div title=\"${x.msgs} tin nhắn, ${x.cmds} lệnh\">${x.msgs}<i style=\"height:${x.msgs/mx*110}px\"></i>${x.date.slice(5)}</div>`).join('')}</div></div>\n    <div class=\"panel\"><h2>Lệnh dùng nhiều nhất</h2><div class=\"list\">${top.map(c=>`<div><span>/${esc(c.name)}</span><b>${c.uses}</b></div>`).join('')||'<span class=\"meta\">Chưa có lượt dùng nào.</span>'}</div></div>`;\n  },\n  profile(){\n    $('v-profile').innerHTML=`<h1>Hồ sơ bot</h1><div class=\"panel\">\n    ${form('S.p',[['name','Tên hiển thị'],['short','Giới thiệu ngắn, hiện ở trang thông tin bot (tối đa 120 ký tự)'],['desc','Mô tả, hiện khi mở khung chat trống (tối đa 512 ký tự)','area']],S.p)}\n    <p><button onclick=\"saveProfile()\">Lưu hồ sơ</button></p><hr style=\"border:0;border-top:1px solid var(--ln);margin:18px 0\">\n    <div class=\"bar\" style=\"align-items:center\"><img id=\"avatar\" alt=\"Ảnh mới\" ${avatar?`src=\"${avatar}\"`:''}><input id=\"file\" type=\"file\" accept=\"image/*\" onchange=\"pick(this)\" style=\"flex:1\"><button onclick=\"saveAvatar()\">Đổi ảnh</button></div>\n    <p class=\"meta\">ID và username của bot do Telegram cấp theo token nên không đổi được. Muốn đổi username, dùng @BotFather rồi gửi /setusername.</p></div>`;\n  },\n  welcome(){\n    PVsrc=()=>({text:S.w.welcome,photo:S.w.welcomePhoto,buttons:S.w.welcomeButtons});\n    $('v-welcome').innerHTML=`<h1>Lời chào</h1><div class=\"bar\"><button onclick=\"saveConfig()\">Lưu thay đổi</button></div><div class=\"split\"><div class=\"panel\">\n    ${form('S.w',[['welcome','Lời chào khi người dùng gửi /start. Dùng {name} để chèn tên','area'],['welcomePhoto','Link ảnh (tuỳ chọn)'],['welcomeFile','Tệp đính kèm (tuỳ chọn, thay cho ảnh)','file'],['welcomeButtons','Nút bấm','btn']],S.w)}\n    <p class=\"meta\">${KBHINT} Nội dung hỗ trợ &lt;b&gt;, &lt;i&gt;, &lt;a href=\"...\"&gt;.</p>\n    ${form('S.w',[['groupWelcome','Chào thành viên mới vào nhóm (để trống nếu không dùng). Dùng {name} và {group}','area']],S.w)}</div>${phone}</div>`;pv();\n  },\n  commands:()=>lister('commands'),menus:()=>lister('menus'),autos:()=>lister('autos'),\n  bot(){\n    const s=S.settings,chats=[['all','Tất cả nhóm và kênh'],...S.chats.map(c=>[c.id,c.title])],now=Date.now();\n    CLN.chat=CLN.chat||String(S.chats[0]?.id??'');\n    const bans=S.bans.filter(b=>!b.until||b.until>now);\n    $('v-bot').innerHTML=`<h1>Setting Bot</h1>\n    <div class=\"panel\"><h2>Cài đặt kiểm duyệt trong nhóm</h2>\n    <label class=\"chk\"><input type=\"checkbox\" ${s.voteKick?'checked':''} onchange=\"S.settings.voteKick=this.checked\"> Bật vote kick: thành viên reply tin nhắn rồi gõ /votekick</label>\n    <div class=\"bar\" style=\"margin-top:8px\"><div style=\"flex:1\"><label>Số phiếu để kick (từ 2 trở lên)</label><input type=\"number\" min=\"2\" max=\"50\" value=\"${s.votes}\" oninput=\"S.settings.votes=+this.value\"></div>\n    <div style=\"flex:1\"><label>Thời gian bỏ phiếu (phút)</label><input type=\"number\" min=\"1\" value=\"${s.voteMinutes}\" oninput=\"S.settings.voteMinutes=+this.value\"></div></div>\n    <label class=\"chk\" style=\"margin-top:12px\"><input type=\"checkbox\" ${s.adminCmds?'checked':''} onchange=\"S.settings.adminCmds=this.checked\"> Bật lệnh cho quản trị viên: /kick, /ban [số ngày], /unban, /xoa, /xoauser</label>\n    <p><button onclick=\"saveSettings()\">Lưu cài đặt</button></p>\n    <p class=\"meta\">Bot cần là quản trị viên nhóm và có quyền chặn thành viên. Vote kick không áp dụng với quản trị viên.</p></div>\n    <div class=\"panel\"><h2>Kho lưu trữ file</h2>\n    <label>Chat lưu trữ (để tải file lên Telegram và lấy mã dùng lại)</label>\n    <select onchange=\"S.settings.storageChat=this.value\">\n    <option value=\"\">Chưa chọn</option>\n    ${S.privateUsers.map(u=>`<option value=\"${esc(u.id)}\" ${String(s.storageChat)===String(u.id)?'selected':''}>${esc(u.name)}${u.username?' @'+esc(u.username):''}</option>`).join('')}\n    </select>\n    <p class=\"meta\">Chọn chat riêng (private) giữa bot và một người, ví dụ chính anh — anh cần nhắn /start với bot trước để xuất hiện trong danh sách này. Khi tải file lên, bot gửi tạm vào chat đó rồi xoá ngay để lấy mã, không ảnh hưởng gì tới chat của anh.</p>\n    <p><button onclick=\"saveSettings()\">Lưu cài đặt</button></p></div>\n    <div class=\"panel\"><h2>Quản lý thành viên</h2>\n    <label>Nhóm hoặc kênh</label><select onchange=\"MOD.chat=this.value\">${chats.map(([v,l])=>`<option value=\"${esc(v)}\" ${String(MOD.chat)===String(v)?'selected':''}>${esc(l)}</option>`).join('')}</select>\n    <label>Người dùng (ID hoặc @username)</label><input list=\"ppl\" value=\"${esc(MOD.user)}\" oninput=\"MOD.user=this.value\">\n    <datalist id=\"ppl\">${S.people.map(p=>`<option value=\"${esc(p.id)}\">${esc(p.name)}${p.username?' @'+esc(p.username):''}</option>`).join('')}</datalist>\n    <p class=\"meta\">Danh sách gợi ý gồm những người bot đã thấy nhắn tin trong nhóm. Dùng @username thì người đó phải từng nhắn tin trong nhóm.</p>\n    <div class=\"bar\"><button class=\"sec\" onclick=\"doMod('kick')\">Kick</button><button class=\"sec\" onclick=\"doMod('unban')\">Gỡ ban</button></div>\n    <hr><h2>Ban</h2>\n    <div class=\"bar\"><div style=\"flex:1\"><label>Số ngày (0 = vĩnh viễn)</label><input type=\"number\" min=\"0\" value=\"${esc(MOD.days)}\" oninput=\"MOD.days=this.value\"></div>\n    <div style=\"flex:2\"><label>Lý do (tuỳ chọn)</label><input value=\"${esc(MOD.reason)}\" oninput=\"MOD.reason=this.value\"></div></div>\n    <p><button class=\"danger\" onclick=\"doMod('ban')\">Ban người dùng</button></p>\n    <hr><h2>Thêm user</h2>\n    <div class=\"bar\" style=\"align-items:flex-end\"><div style=\"flex:1\"><label>Link hết hạn sau (giờ, 0 = không hết hạn)</label><input type=\"number\" min=\"0\" value=\"${esc(MOD.hours)}\" oninput=\"MOD.hours=this.value\"></div>\n    <label class=\"chk\" style=\"flex:1;padding-bottom:10px\"><input type=\"checkbox\" ${MOD.single?'checked':''} onchange=\"MOD.single=this.checked\"> Link chỉ dùng 1 lần</label></div>\n    <p><button onclick=\"doMod('invite')\">Tạo link mời và gửi cho người này</button></p>\n    <p class=\"meta\">Telegram không cho bot tự thêm người vào nhóm, nên bot tạo link mời rồi nhắn riêng cho người đó (nếu họ từng nhắn tin cho bot). Nếu người đó đang bị ban ở nhóm, bot sẽ gỡ ban trước.</p>\n    <p class=\"meta\" style=\"word-break:break-all;user-select:all\">${esc(MOD.out)}</p></div>\n    <div class=\"panel\"><h2>Dọn tin nhắn</h2>\n    <label>Nhóm</label><select onchange=\"CLN.chat=this.value;R.bot()\">${S.chats.map(c=>`<option value=\"${esc(c.id)}\" ${String(CLN.chat)===String(c.id)?'selected':''}>${esc(c.title)}</option>`).join('')||'<option value=\"\">Chưa có nhóm nào</option>'}</select>\n    <p class=\"meta\">Bot đã ghi nhận <b>${S.logged[CLN.chat]||0}</b> tin trong nhóm này. Bot chỉ xoá được tin nó đã thấy và còn trong 48 giờ gần nhất, vì Telegram không cho bot đọc lại lịch sử chat.</p>\n    <p><button class=\"danger\" onclick=\"doClean('all')\">Xoá toàn bộ</button></p><hr>\n    <div class=\"bar\" style=\"align-items:flex-end\"><div style=\"flex:1\"><label>Xoá số tin vừa gửi (1 đến 100)</label><input type=\"number\" min=\"1\" max=\"100\" value=\"${esc(CLN.n)}\" oninput=\"CLN.n=this.value\"></div><button class=\"sec\" onclick=\"doClean('last')\">Xoá</button></div>\n    <div class=\"bar\" style=\"align-items:flex-end\"><div style=\"flex:2\"><label>Xoá tin của người dùng (ID hoặc @username)</label><input list=\"ppl\" value=\"${esc(CLN.user)}\" oninput=\"CLN.user=this.value\"></div><div style=\"flex:1\"><label>Số tin (bỏ trống = tất cả)</label><input type=\"number\" min=\"1\" value=\"${esc(CLN.un)}\" oninput=\"CLN.un=this.value\"></div><button class=\"sec\" onclick=\"doClean('user')\">Xoá</button></div>\n    <p class=\"meta\">Trong nhóm, quản trị viên reply một tin rồi gõ /xoa để xoá tin đó, hoặc dùng /xoa 20, /xoa all, /xoauser @username [số tin].</p>\n    <p class=\"meta\">${esc(CLN.out)}</p></div>\n    <div class=\"panel\"><h2>Tự xoá tin nhắn của bot</h2>\n    <label>Số giây trước khi xoá (0 = tắt)</label><input type=\"number\" min=\"0\" max=\"3600\" value=\"${s.autoDelete}\" oninput=\"S.settings.autoDelete=+this.value\">\n    <p class=\"meta\">Áp dụng cho tin bot trả lời lệnh, menu, lời chào và thông báo. Không áp dụng cho tin gửi từ mục \"Gửi tin\" và bảng vote kick. Đặt từ 1 đến 45 giây để xoá đúng giờ; trên 45 giây, bot xoá khi có hoạt động tiếp theo hoặc khi cron chạy.</p>\n    <p><button onclick=\"saveSettings()\">Lưu cài đặt</button></p></div>\n    <div class=\"panel\"><h2>Từ khoá cấm và gậy</h2>\n    <label>Từ khoá cấm (mỗi dòng một từ hoặc cụm từ)</label><textarea oninput=\"S.settings.badWords=this.value.split('\\n')\">${esc(s.badWords.join('\\n'))}</textarea>\n    <p class=\"meta\">Tin nhắn chứa từ khoá sẽ bị xoá và người gửi bị 1 gậy. Mặc định khớp nguyên từ, không phân biệt hoa thường. Thêm dấu * ở đầu dòng (ví dụ *t.me/) để khớp cả khi nằm trong chữ khác.</p>\n    <div class=\"bar\" style=\"align-items:flex-end\"><div style=\"flex:1\"><label>Số gậy để ban vĩnh viễn</label><input type=\"number\" min=\"1\" max=\"50\" value=\"${s.maxStrikes}\" oninput=\"S.settings.maxStrikes=+this.value\"></div>\n    <label class=\"chk\" style=\"flex:2;padding-bottom:10px\"><input type=\"checkbox\" ${s.exemptAdmins?'checked':''} onchange=\"S.settings.exemptAdmins=this.checked\"> Không áp dụng cho quản trị viên</label></div>\n    <p><button onclick=\"saveSettings()\">Lưu cài đặt</button></p>\n    <h2 style=\"margin-top:14px\">Danh sách gậy</h2><div class=\"list\">${S.strikes.map(x=>`<div><span>${esc(x.name)} <span class=\"meta\">(${esc(x.user)})</span><br><span class=\"meta\">${esc(x.chat)} · ${x.n}/${s.maxStrikes} gậy</span></span><button class=\"sec\" onclick=\"unstrike('${esc(x.key)}')\">Xoá gậy</button></div>`).join('')||'<span class=\"meta\">Chưa có ai bị đánh gậy.</span>'}</div></div>\n    <div class=\"panel\"><h2>Danh sách đang bị ban</h2><div class=\"list\">${bans.map(b=>`<div><span>${esc(b.name)} <span class=\"meta\">(${esc(b.user)})</span><br><span class=\"meta\">${esc(b.chat)} · ${b.until?'đến '+new Date(b.until).toLocaleString('vi-VN'):'vĩnh viễn'}${b.reason?' · '+esc(b.reason):''}</span></span><button class=\"sec\" onclick=\"unban('${esc(b.chat_id)}','${esc(b.user)}')\">Gỡ ban</button></div>`).join('')||'<span class=\"meta\">Chưa có ai bị ban qua bot.</span>'}</div></div>`;\n  },\n  send(){\n    PVsrc=()=>MSG;\n    const opts=[['chats',`Tất cả nhóm và kênh (${S.totals.chats})`],['users',`Tất cả người dùng đang nhận tin (${S.totals.active})`],...S.chats.map(c=>[c.id,`${c.title} (${c.type})`])];\n    $('v-send').innerHTML=`<h1>Gửi tin và hẹn giờ</h1><div class=\"split\"><div><div class=\"panel\"><label>Gửi tới</label>\n    <select onchange=\"MSG.to=this.value\">${opts.map(([v,l])=>`<option value=\"${esc(v)}\" ${String(MSG.to)===String(v)?'selected':''}>${esc(l)}</option>`).join('')}</select>\n    ${form('MSG',[['text','Nội dung (hỗ trợ b, i, a href)','area'],['photo','Link ảnh (tuỳ chọn)'],['file','Tệp đính kèm (tuỳ chọn, thay cho ảnh)','file'],['buttons','Nút bấm','btn']],MSG)}\n    <label>Hẹn giờ (bỏ trống để gửi ngay). Cần cron-job.org gọi /api/cron mỗi phút để gửi đúng giờ</label><input type=\"datetime-local\" value=\"${esc(MSG.at)}\" onchange=\"MSG.at=this.value\">\n    <p><button onclick=\"doSend()\">Gửi tin</button></p></div>\n    <div class=\"panel\"><h2>Tin đã hẹn giờ</h2><div class=\"list\">${S.scheduled.map(s=>`<div><span>${new Date(s.at).toLocaleString('vi-VN')}<br><span class=\"meta\">${esc((s.text||'(ảnh)').slice(0,60))}</span></span><button class=\"danger\" onclick=\"unsched('${s.id}')\">Huỷ</button></div>`).join('')||'<span class=\"meta\">Chưa có tin nào được hẹn giờ.</span>'}</div></div>\n    <div class=\"panel\"><h2>Đợt gửi gần nhất</h2><div id=\"last\"></div></div></div>${phone}</div>`;\n    lastHtml();pv();\n  },\n  files(){\n    $('v-files').innerHTML=`<h1>Quản lý file</h1>\n    <div class=\"panel\"><label for=\"fup\">Tải tệp lên (ảnh, video, âm thanh, tài liệu...)</label><input id=\"fup\" type=\"file\" onchange=\"upFile(this)\">\n    <p class=\"meta\">Cần chọn \"Chat lưu trữ file\" trong tab Setting Bot trước, và anh đã từng nhắn tin riêng cho bot (gửi /start cho bot bằng chính tài khoản Telegram của anh).</p></div>\n    <div class=\"panel\"><h2>Danh sách file (${S.files.length})</h2><div class=\"list\">${S.files.map(f=>`<div><span>${esc(f.name)}<br><span class=\"meta\">${esc(f.kind)} · ${(f.size/1024).toFixed(0)} KB</span></span><button class=\"danger\" onclick=\"delFile('${esc(f.id)}')\">Xoá</button></div>`).join('')||'<span class=\"meta\">Chưa có file nào.</span>'}</div></div>`;\n  },\n  chats(){\n    $('v-chats').innerHTML=`<h1>Nhóm, kênh và người dùng</h1><div class=\"panel\"><div class=\"list\">${S.chats.map(c=>`<div><span>${esc(c.title)}<br><span class=\"meta\">${esc(c.type)} · ${esc(c.id)}${c.username?' · @'+esc(c.username):''}</span></span><button class=\"sec\" onclick=\"MSG.to='${esc(c.id)}';go('send')\">Gửi tin</button></div>`).join('')||'<span class=\"meta\">Chưa có nhóm hoặc kênh nào. Hãy thêm bot vào một nhóm hoặc kênh.</span>'}</div></div>\n    <p class=\"meta\">Với kênh, bot cần quyền quản trị viên để đăng bài. Bot tự cập nhật danh sách khi được thêm vào hoặc bị xoá khỏi nhóm, kênh.</p>`;\n  }\n};\nfunction go(v){\n  CUR=v;PVsrc=null;R[v]();\n  document.querySelectorAll('.view').forEach(e=>e.classList.toggle('on',e.id==='v-'+v));\n  document.querySelectorAll('nav button').forEach(b=>b.classList.toggle('on',b.dataset.k===v));\n  pv();window.scrollTo(0,0);\n}\nfunction lister(kind){\n  const L=S[kind],c=CFG[kind],i=Math.max(0,Math.min(SEL[kind],L.length-1)),o=L[i];\n  $('v-'+kind).innerHTML=`<h1>${c.title}</h1><div class=\"bar\"><button onclick=\"saveConfig()\">Lưu thay đổi</button><button class=\"sec\" onclick=\"add('${kind}')\">Thêm mới</button></div>\n  <div class=\"split\"><div><div class=\"chips\">${L.map((x,j)=>`<button class=\"chip ${j===i?'on':''} ${x.on===false?'off':''}\" onclick=\"SEL.${kind}=${j};lister('${kind}')\">${esc(c.label(x))}</button>`).join('')}</div>\n  ${o?`<div class=\"panel\">${form(`S.${kind}[${i}]`,c.fields,o)}${kind==='menus'?`<p class=\"meta\">Để mở menu này, tạo một nút loại “Mở menu nút” ở lệnh, lời chào hoặc menu khác rồi chọn <b>${esc(o.name)}</b>.</p>`:''}<p class=\"meta\">${KBHINT} Nội dung hỗ trợ {name}, &lt;b&gt;, &lt;i&gt;, &lt;a href=\"...\"&gt;.</p>\n  <div class=\"row2\"><label class=\"chk\"><input type=\"checkbox\" ${o.on!==false?'checked':''} onchange=\"S.${kind}[${i}].on=this.checked;lister('${kind}')\"> Đang bật</label><button class=\"danger\" onclick=\"del('${kind}',${i})\">Xoá</button></div></div>`:'<p class=\"meta\">Chưa có mục nào. Bấm “Thêm mới”.</p>'}</div>${phone}</div>`;\n  PVsrc=()=>o||{};pv();\n}\nconst add=k=>{S[k].push({...CFG[k].blank});SEL[k]=S[k].length-1;lister(k)};\nconst del=(k,i)=>{S[k].splice(i,1);SEL[k]=Math.max(0,i-1);lister(k)};\n\n// ---- Hành động ----\nconst saveConfig=()=>run(async()=>{await api('config',{...S.w,commands:S.commands,menus:S.menus,autos:S.autos});await load()},'Đã lưu');\nconst saveProfile=()=>run(async()=>{await api('profile',S.p);await load()},'Đã lưu hồ sơ');\nconst saveAvatar=()=>avatar?run(()=>api('avatar',{dataUrl:avatar}),'Đã đổi ảnh đại diện'):toast('Hãy chọn ảnh trước');\nfunction pick(inp){\n  const f=inp.files[0];if(!f)return;const img=new Image();\n  img.onload=()=>{const c=document.createElement('canvas');c.width=c.height=512;const s=Math.min(img.width,img.height);\n    c.getContext('2d').drawImage(img,(img.width-s)/2,(img.height-s)/2,s,s,0,0,512,512);avatar=c.toDataURL('image/jpeg',.9);$('avatar').src=avatar};\n  img.src=URL.createObjectURL(f);\n}\nfunction upFile(inp){\n  const file=inp.files[0];if(!file)return;\n  const r=new FileReader();\n  r.onload=()=>run(async()=>{await api('upload',{dataUrl:r.result,name:file.name});inp.value='';await load();go('files')},'Đã tải file lên');\n  r.readAsDataURL(file);\n}\nconst delFile=id=>run(async()=>{await api('delfile',{id});await load();go('files')},'Đã xoá file');\nconst unstrike=key=>run(async()=>{await api('strike',{key});await load()},'Đã xoá gậy');\nfunction doClean(mode){\n  if(!CLN.chat)return toast('Chưa có nhóm nào');\n  if(mode==='user'&&!CLN.user.trim())return toast('Nhập ID hoặc @username');\n  if(mode==='last'&&!(+CLN.n>0))return toast('Nhập số tin từ 1 đến 100');\n  if(mode==='all'&&!confirm('Xoá toàn bộ tin nhắn bot đã ghi nhận trong nhóm này?'))return;\n  run(async()=>{const r=await api('clean',{chat_id:CLN.chat,mode,n:mode==='user'?+CLN.un||0:+CLN.n,user:CLN.user.trim()});CLN.out=`Đã xoá ${r.deleted} tin nhắn.`;await load()});\n}\nconst saveSettings=()=>run(async()=>{await api('settings',S.settings);await load()},'Đã lưu cài đặt');\nconst unban=(c,u)=>run(async()=>{await api('mod',{action:'unban',chat_id:c,user:u});await load()},'Đã gỡ ban');\nfunction doMod(a){\n  if(a!=='invite'&&!MOD.user.trim())return toast('Nhập ID hoặc @username');\n  if(a==='invite'&&MOD.chat==='all')return toast('Hãy chọn một nhóm hoặc kênh cụ thể');\n  const where=MOD.chat==='all'?'TẤT CẢ nhóm và kênh':'nhóm đã chọn';\n  if((a==='kick'||a==='ban')&&!confirm(`${a==='kick'?'Kick':'Ban'} ${MOD.user} khỏi ${where}?`))return;\n  run(async()=>{\n    const u=MOD.user.trim(),r=await api('mod',{action:a,chat_id:MOD.chat,user:u,days:+MOD.days||0,reason:MOD.reason,hours:+MOD.hours||0,single:MOD.single});\n    MOD.out=a==='invite'?`Link mời: ${r.link}${u?(r.sent?' (đã gửi riêng cho người này)':' (người này chưa nhắn tin cho bot, hãy gửi link thủ công)'):''}`:`Thành công ${r.ok} nơi${r.errors.length?'. Lỗi: '+r.errors.join('; '):''}`;\n    await load();\n  });\n}\nconst doSend=()=>run(async()=>{\n  const at=MSG.at?new Date(MSG.at).getTime():0,r=await api('send',{...MSG,at});\n  if(r.scheduled){toast('Đã hẹn giờ');MSG.text='';await load();}else{toast('Đang gửi…');pollLast();}\n});\nconst unsched=id=>run(async()=>{await api('unschedule',{id});await load()},'Đã huỷ');\nfunction lastHtml(){\n  const l=S.last;if(!$('last'))return;\n  $('last').innerHTML=l?`${l.running?'Đang gửi… ':''}Thành công <b>${l.ok}</b> / ${l.total}${l.fail?`, lỗi <b>${l.fail}</b>`:''}<br><span class=\"meta\">${new Date(l.ts).toLocaleString('vi-VN')}</span>`:'<span class=\"meta\">Chưa gửi đợt nào.</span>';\n}\nasync function pollLast(){try{S.last=await api('last');lastHtml();if(S.last?.running&&CUR==='send')setTimeout(pollLast,1500)}catch{}}\n\nif(T)load().catch(logout);\n</script>\n</body>\n</html>\n";
app.get(['/', '/index.html'], (req, res) => res.type('html').send(PAGE));
app.use(express.json({ limit: '8mb' }));
app.use(async (req, res, next) => {
  if (MISSING.length) return res.status(500).json({ error: 'Thiếu biến môi trường: ' + MISSING.join(', ') });
  try { await load(); ME ||= await tg('getMe'); await tick(); } catch (e) { return res.status(500).json({ error: e.message }); }
  const end = res.end.bind(res); // lưu dữ liệu trước khi trả lời, vì Vercel có thể dừng hàm ngay sau đó
  res.end = (...a) => { commit().catch(e => console.error('commit:', e.message)).finally(() => end(...a)); return res; };
  next();
});

const SECRET = crypto.createHash('sha256').update('sess:' + PASS + ':' + TOKEN).digest();
const sign = exp => crypto.createHmac('sha256', SECRET).update(String(exp)).digest('hex');
const okToken = t => { const [exp, sig] = String(t || '').split('.'); return Number(exp) > Date.now() && /^[0-9a-f]{64}$/.test(sig || '') && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign(exp))); };
const sha = s => crypto.createHash('sha256').update(String(s ?? '')).digest();
const h = fn => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(400).json({ error: e.message }); } };

app.post('/api/login', h(async (req, res) => {
  const key = 'fail:' + (req.ip || 'x');
  if ((Number(await redis('GET', key)) || 0) >= 5) return res.status(429).json({ error: 'Thử sai quá nhiều lần, hãy đợi 10 phút' });
  if (!crypto.timingSafeEqual(sha(req.body.password), sha(PASS))) { await rp([['INCR', key], ['EXPIRE', key, 600]]); return res.status(401).json({ error: 'Sai mật khẩu' }); }
  await ensureWebhook(req); // đăng nhập lần đầu sẽ kết nối bot với địa chỉ này
  await syncMenu().catch(() => {});
  const exp = Date.now() + 7 * 864e5;
  res.json({ token: exp + '.' + sign(exp) });
}));
app.post('/api/webhook', async (req, res) => {
  if (req.headers['x-telegram-bot-api-secret-token'] !== WH_SECRET) return res.sendStatus(401);
  try { await handle(req.body); } catch (e) { console.error('handle:', e.message); }
  res.sendStatus(200);
});
app.get('/api/cron', (req, res) => { // tick() đã chạy ở bước đầu mỗi yêu cầu
  const k = process.env.CRON_SECRET;
  if (!k || (req.headers.authorization !== `Bearer ${k}` && req.query.key !== k)) return res.sendStatus(401);
  res.json({ ok: true });
});
app.use('/api', (req, res, next) => okToken(req.headers['x-token']) ? next() : res.status(401).json({ error: 'Chưa đăng nhập' }));

app.get('/api/state', h(async (req, res) => {
  const keys = [6, 5, 4, 3, 2, 1, 0].map(i => day(Date.now() - i * 864e5)), ids = Object.keys(db.chats);
  const [[me, n, s, d], st, usesArr, lens] = await Promise.all([
    Promise.all([tg('getMe'), tg('getMyName'), tg('getMyShortDescription'), tg('getMyDescription')]),
    rp(keys.map(k => ['HGETALL', 'st:' + k])), redis('HGETALL', 'uses'), rp(ids.map(id => ['LLEN', 'm:' + id]))
  ]);
  const kv = a => { const o = {}; for (let i = 0; i < (a || []).length; i += 2) o[a[i]] = Number(a[i + 1]); return o; };
  const days = keys.map((k, i) => { const o = kv(st[i].result); return { date: k, msgs: o.msgs || 0, cmds: o.cmds || 0 }; });
  const uses = kv(usesArr), us = Object.values(db.users);
  res.json({
    me, p: { name: n.name, short: s.short_description, desc: d.description },
    welcome: db.welcome, welcomePhoto: db.welcomePhoto, welcomeButtons: db.welcomeButtons, groupWelcome: db.groupWelcome,
    commands: db.commands.map(c => ({ ...c, uses: uses[c.name] || 0 })), autos: db.autos, menus: db.menus, settings: db.settings,
    bans: db.bans.slice(-100).reverse(), strikes: Object.values(db.strikes).sort((a, b) => b.ts - a.ts).slice(0, 100),
    logged: Object.fromEntries(ids.map((id, i) => [id, lens[i].result || 0])), people: Object.values(db.people).slice(-500),
    chats: Object.values(db.chats), scheduled: db.scheduled.filter(s => !s.done), last: db.last, days,
    files: Object.values(db.files), welcomeFile: db.welcomeFile, privateUsers: us.map(u => ({ id: u.id, name: u.name, username: u.username })),
    totals: { users: us.length, active: us.filter(u => !u.blocked).length, chats: ids.length }
  });
}));
app.get('/api/last', (req, res) => res.json(db.last));

app.post('/api/config', h(async (req, res) => {
  const b = req.body, str = x => String(x || ''), uses = Object.fromEntries(db.commands.map(c => [c.name, c.uses || 0]));
  Object.assign(db, { welcome: str(b.welcome), welcomePhoto: str(b.welcomePhoto), welcomeFile: str(b.welcomeFile), welcomeButtons: str(b.welcomeButtons), groupWelcome: str(b.groupWelcome) });
  db.commands = (b.commands || []).map(c => {
    const name = str(c.name).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32);
    return { name, desc: str(c.desc), text: str(c.text), photo: str(c.photo), file: str(c.file), buttons: str(c.buttons), on: c.on !== false, uses: uses[name] || 0 };
  }).filter(c => c.name && !RES.includes(c.name));
  db.autos = (b.autos || []).map(a => ({ kw: str(a.kw).trim(), text: str(a.text), photo: str(a.photo), file: str(a.file), buttons: str(a.buttons), on: a.on !== false })).filter(a => a.kw);
  db.menus = (b.menus || []).map(x => ({ name: str(x.name).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40), text: str(x.text), photo: str(x.photo), file: str(x.file), buttons: str(x.buttons), back: str(x.back).trim(), on: x.on !== false })).filter(x => x.name);
  save(); await syncMenu(); res.json({ ok: true });
}));

app.post('/api/profile', h(async (req, res) => {
  const { name, short, desc } = req.body;
  await tg('setMyName', { name: String(name || '').slice(0, 64) });
  await tg('setMyShortDescription', { short_description: String(short || '').slice(0, 120) });
  await tg('setMyDescription', { description: String(desc || '').slice(0, 512) });
  res.json({ ok: true });
}));


app.post('/api/upload', h(async (req, res) => {
  const m = /^data:([^;]+);base64,(.*)$/.exec(String(req.body.dataUrl || ''));
  if (!m) throw new Error('Tệp không hợp lệ');
  const mime = m[1], buf = Buffer.from(m[2], 'base64'), name = String(req.body.name || 'file').slice(0, 100);
  if (buf.length > 4 * 1024 * 1024) throw new Error('Tệp quá lớn (tối đa 4MB trên Vercel)');
  const chat_id = db.settings.storageChat;
  if (!chat_id) throw new Error('Hãy chọn "Chat lưu trữ file" trong tab Setting Bot trước');
  const kind = kindOf(mime), method = FILE_METHOD[kind] || 'sendDocument', field = kind === 'document' ? 'document' : kind;
  const fd = new FormData();
  fd.append('chat_id', String(chat_id));
  fd.append(field, new Blob([buf], { type: mime }), name);
  let r;
  try { r = await tg(method, fd); } catch (e) { throw new Error('Không tải lên được, hãy kiểm tra chat lưu trữ: ' + e.message); }
  tg('deleteMessage', { chat_id, message_id: r.message_id }).catch(() => {});
  const file_id = kind === 'photo' ? r.photo[r.photo.length - 1].file_id : kind === 'video' ? r.video.file_id : kind === 'audio' ? r.audio.file_id : r.document.file_id;
  const id = crypto.randomBytes(6).toString('hex');
  db.files[id] = { id, name, kind, mime, size: buf.length, file_id, ts: Date.now() };
  const ks = Object.keys(db.files); if (ks.length > 300) delete db.files[ks[0]];
  save();
  res.json({ id, name, kind, size: buf.length });
}));
app.post('/api/delfile', h(async (req, res) => { delete db.files[req.body.id]; save(); res.json({ ok: true }); }));

app.post('/api/avatar', h(async (req, res) => {
  const f = new FormData();
  f.append('photo', JSON.stringify({ type: 'static', photo: 'attach://img' }));
  f.append('img', new Blob([Buffer.from(String(req.body.dataUrl).split(',')[1], 'base64')], { type: 'image/jpeg' }), 'avatar.jpg');
  await tg('setMyProfilePhoto', f);
  res.json({ ok: true });
}));

app.post('/api/send', h(async (req, res) => {
  const { to, text, photo, file, buttons, at } = req.body;
  if (!text && !photo && !file) throw new Error('Cần có nội dung, ảnh hoặc tệp');
  const msg = { to, text: text || '', photo: photo || '', file: file || '', buttons: buttons || '' };
  if (at && at > Date.now() + 30000) { db.scheduled.push({ ...msg, id: crypto.randomUUID(), at, done: false }); save(); return res.json({ scheduled: true }); }
  if (db.last?.running && Date.now() - db.last.ts < 120000) throw new Error('Đang có đợt gửi khác, hãy đợi xong');
  if (!targets(to).length) throw new Error('Không có người nhận');
  bg(broadcast(to, msg));
  res.json({ started: true });
}));
app.post('/api/unschedule', h(async (req, res) => { db.scheduled = db.scheduled.filter(s => s.id !== req.body.id); save(); res.json({ ok: true }); }));

app.post('/api/settings', h(async (req, res) => {
  const b = req.body;
  const clamp = (x, lo, hi, d) => Math.min(hi, Math.max(lo, Math.round(x) || d));
  db.settings = {
    voteKick: !!b.voteKick, adminCmds: !!b.adminCmds, exemptAdmins: b.exemptAdmins !== false,
    votes: clamp(b.votes, 2, 50, 5), voteMinutes: clamp(b.voteMinutes, 1, 1440, 10),
    autoDelete: Math.min(3600, Math.max(0, Math.round(b.autoDelete) || 0)), maxStrikes: clamp(b.maxStrikes, 1, 50, 5),
    badWords: [...new Set((b.badWords || []).map(w => String(w).trim().toLowerCase()).filter(Boolean))].slice(0, 500),
    storageChat: String(b.storageChat || '').trim()
  };
  save(); await syncMenu(); res.json({ ok: true });
}));

app.post('/api/mod', h(async (req, res) => {
  const { action, chat_id, user: u, days, reason, hours, single } = req.body;
  const user = u ? findUser(u) : null;
  if (user === ME.id) throw new Error('Không thể thao tác với chính bot');
  const chats = chat_id === 'all' ? Object.values(db.chats) : [db.chats[chat_id] || { id: chat_id, title: String(chat_id) }];
  if (action === 'invite') { // Telegram không cho bot tự thêm người vào nhóm, nên tạo link mời và gửi riêng cho người đó
    const c = chats[0], now = Math.floor(Date.now() / 1000);
    const link = await tg('createChatInviteLink', { chat_id: c.id, name: 'Dashboard', member_limit: single ? 1 : undefined, expire_date: hours > 0 ? now + Math.round(hours * 3600) : undefined });
    let sent = false;
    if (user) {
      await tg('unbanChatMember', { chat_id: c.id, user_id: user, only_if_banned: true }).catch(() => {});
      if (db.users[user] && !db.users[user].blocked) sent = await deliver(user, { text: `Bạn được mời vào <b>${esc(c.title)}</b>:\n${link.invite_link}` }, undefined, undefined, 'keep').then(() => true, () => false);
    }
    return res.json({ link: link.invite_link, sent });
  }
  if (!user) throw new Error('Cần ID hoặc @username');
  const fn = {
    kick: c => kickUser(c.id, user), unban: c => unbanUser(c, user),
    ban: c => banUser(c, user, Number(days) || 0, String(reason || ''), db.people[user]?.name || db.users[user]?.name || String(user))
  }[action];
  if (!fn) throw new Error('Thao tác không hợp lệ');
  let ok = 0; const errors = [];
  for (const c of chats) try { await fn(c); ok++; } catch (e) { errors.push(`${c.title}: ${e.message}`); }
  if (!ok) throw new Error(errors[0] || 'Chưa có nhóm nào');
  res.json({ ok, errors });
}));

app.post('/api/clean', h(async (req, res) => {
  const { chat_id, mode, n, user } = req.body;
  if (!chat_id || chat_id === 'all') throw new Error('Hãy chọn một nhóm cụ thể');
  const log = await getLog(chat_id), k = Math.max(1, Math.round(n) || 0); let ids;
  if (mode === 'all') ids = log.map(e => e[0]);
  else if (mode === 'last') { if (!n) throw new Error('Nhập số tin từ 1 đến 100'); ids = log.slice(-Math.min(100, k)).map(e => e[0]); }
  else if (mode === 'user') { const uid = findUser(user); let l = log.filter(e => e[1] === uid); if (n) l = l.slice(-k); ids = l.map(e => e[0]); }
  else throw new Error('Thao tác không hợp lệ');
  if (!ids.length) throw new Error('Bot chưa ghi nhận tin nhắn phù hợp (chỉ xoá được tin bot đã thấy, trong 48 giờ gần nhất)');
  res.json({ deleted: await purge(chat_id, ids) });
}));
app.post('/api/strike', h(async (req, res) => { delete db.strikes[req.body.key]; save(); res.json({ ok: true }); }));

module.exports = app;
