const express = require("express");
const { Client } = require("@notionhq/client");
const fs     = require("fs");
const path   = require("path");
const crypto = require("crypto");

const app = express();
app.set('trust proxy', 1); // nginx の背後で実際のクライアントIPを取得
app.use(express.json({ limit: "5mb" }));

const UPLOADS_DIR = "/var/www/satoyu/uploads/cards";
// メッセージカード画像。/uploads/cards/ 配下に置くことで nginx の Basic 認証
//（location /uploads/cards/ の前方一致）がそのまま効き、nginx を変更せずに済む
const MESSAGE_UPLOADS_DIR = "/var/www/satoyu/uploads/cards/messages";

// ── IPレート制限（メッセージ送信：1時間に3回まで） ──
const msgRateMap = new Map();
// 同じWi-Fi（家族・学校・会場）からの送信は同一IPになる。3件だと3人目で弾かれていた
const MSG_RATE_LIMIT  = 10;
const MSG_RATE_WINDOW = 60 * 60 * 1000;

function checkMsgRateLimit(ip) {
  const now = Date.now();
  const rec = msgRateMap.get(ip);
  if (!rec || now > rec.resetAt) {
    msgRateMap.set(ip, { count: 1, resetAt: now + MSG_RATE_WINDOW });
    return true;
  }
  if (rec.count >= MSG_RATE_LIMIT) return false;
  rec.count++;
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of msgRateMap) if (now > v.resetAt) msgRateMap.delete(k);
}, MSG_RATE_WINDOW);

// ── IPレート制限（カード送信：1時間に5回まで） ──
const cardRateMap = new Map();
const CARD_RATE_LIMIT = 10;

function checkCardRateLimit(ip) {
  const now = Date.now();
  const rec = cardRateMap.get(ip);
  if (!rec || now > rec.resetAt) {
    cardRateMap.set(ip, { count: 1, resetAt: now + MSG_RATE_WINDOW });
    return true;
  }
  if (rec.count >= CARD_RATE_LIMIT) return false;
  rec.count++;
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of cardRateMap) if (now > v.resetAt) cardRateMap.delete(k);
}, MSG_RATE_WINDOW);

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const notion = new Client({ auth: process.env.NOTION_TOKEN });

const DB = {
  quiz:       process.env.DB_QUIZ,
  committee:  process.env.DB_COMMITTEE_NEWS,
  activities: process.env.DB_ACTIVITIES,
  x:          process.env.DB_X,
  tiktok:     process.env.DB_TIKTOK,
  instagram:  process.env.DB_INSTAGRAM,
  youtube:    process.env.DB_YOUTUBE,
  lemino:     process.env.DB_LEMINO,
  messages:   process.env.DB_MESSAGES,
  cards:      process.env.DB_CARDS,
  memberblog: process.env.DB_MEMBER_BLOG,
  history:    process.env.DB_HISTORY,
  topnews:    process.env.DB_TOP_NEWS,
};

// CORS
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin === "https://satoyu.info" || origin === "https://www.satoyu.info") {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, PATCH, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

// 公開エンドポイントで受け取る選択値の許可リスト（未認証入力をそのままNotionに入れない）
// message.html の FONTS 配列と対応（先頭のフォント名で照合する）
const ALLOWED_FONTS = ["Zen Maru Gothic", "Yusei Magic", "Zen Kurenaido", "Yomogi", "Hachi Maru Pop", "Noto Sans JP", "Shippori Mincho", "Caveat"];
const ALLOWED_SIZES = ["small", "medium", "large"];
function pickAllowed(value, allowed, fallback) {
  const v = String(value || "").replace(/['"]/g, "").split(",")[0].trim();
  return allowed.includes(v) ? v : fallback;
}

// 認証ミドルウェア
// ADMIN_PASSWORD への総当たりを抑止するため、IP単位で失敗回数を制限する。
// 管理画面のログインは「/add/quiz に空ボディを投げて401か否か」で判定しており、
// 副作用のない判定オラクルが公開されているため、無制限だと試行し放題だった。
const authFailMap = new Map();
const AUTH_MAX_FAILS = 10;              // この回数を超えたら
const AUTH_LOCK_MS   = 10 * 60 * 1000;  // 10分ロックする

function authFailState(ip) {
  const now = Date.now();
  for (const [k, v] of authFailMap) if (now > v.resetAt) authFailMap.delete(k);
  return authFailMap.get(ip);
}

function auth(req, res, next) {
  const ip = req.ip;
  const st = authFailState(ip);
  if (st && st.count >= AUTH_MAX_FAILS) {
    return res.status(429).json({ error: "試行回数が多すぎます。しばらく時間をおいてください。" });
  }
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/, "");
  // タイミング差を減らすため長さを揃えてから定数時間比較する
  let ok = false;
  if (ADMIN_PASSWORD) {
    const a = Buffer.from(String(token));
    const b = Buffer.from(String(ADMIN_PASSWORD));
    ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  if (!ok) {
    const now = Date.now();
    const cur = st || { count: 0, resetAt: now + AUTH_LOCK_MS };
    cur.count++; cur.resetAt = now + AUTH_LOCK_MS;
    authFailMap.set(ip, cur);
    return res.status(401).json({ error: "認証エラー" });
  }
  authFailMap.delete(ip);   // 成功したら失敗カウントを消す
  next();
}

function t(content) {
  return content ? [{ text: { content: String(content) } }] : [];
}

// base64がPNGとして妥当かを検証し、問題なければBufferを返す（不正ならnull）
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function isValidPng(base64) {
  if (typeof base64 !== "string" || base64.length === 0) return null;
  let buf;
  try { buf = Buffer.from(base64, "base64"); } catch { return null; }
  if (buf.length < 8 || buf.length > MAX_IMAGE_BYTES) return null;
  return buf.subarray(0, 8).equals(PNG_MAGIC) ? buf : null;
}
// PNG に加えて JPEG（FF D8 FF）も検証して受け付ける。メッセージカードは不透明なので
// JPEG で送らせて転送量を 1/5 程度にしている（2688px で PNG 約2MB → JPEG 約0.4MB）
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
function isValidImage(base64) {
  if (typeof base64 !== "string" || base64.length === 0) return null;
  let buf;
  try { buf = Buffer.from(base64, "base64"); } catch { return null; }
  if (buf.length < 8 || buf.length > MAX_IMAGE_BYTES) return null;
  if (buf.subarray(0, 8).equals(PNG_MAGIC)) return { buf, ext: "png" };
  if (buf.subarray(0, 3).equals(JPEG_MAGIC)) return { buf, ext: "jpg" };
  return null;
}

// クイズ
app.post("/add/quiz", auth, async (req, res) => {
  const { q, optionA, optionB, optionC, optionD, answer, explanation, sourceUrl, sourceTitle } = req.body;
  if (!q) return res.status(400).json({ error: "問題文は必須です" });
  try {
    await notion.pages.create({
      parent: { database_id: DB.quiz },
      properties: {
        Name:        { title: t(q) },
        OptionA:     { rich_text: t(optionA) },
        OptionB:     { rich_text: t(optionB) },
        OptionC:     { rich_text: t(optionC) },
        OptionD:     { rich_text: t(optionD) },
        Answer:      { select: { name: answer || "A" } },
        Explanation: { rich_text: t(explanation) },
        SourceUrl:   { url: sourceUrl || null },
        SourceTitle: { rich_text: t(sourceTitle) },
        Published:   { checkbox: true },
      },
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// 委員会News
app.post("/add/committee", auth, async (req, res) => {
  const { name, date, url, status, deadline, description, mediaUrl } = req.body;
  if (!name) return res.status(400).json({ error: "タイトルは必須です" });
  try {
    const props = { Name: { title: t(name) }, Published: { checkbox: true } };
    if (date)     props.Date        = { date: { start: date } };
    if (url)      props.URL         = { url };
    if (status)   props.Status      = { select: { name: status } };
    if (deadline) props["締め切り"] = { date: { start: deadline } };
    if (description) props.Description = { rich_text: t(description) };
    if (mediaUrl) props.Media = { files: [{ name: "image", type: "external", external: { url: mediaUrl } }] };
    await notion.pages.create({ parent: { database_id: DB.committee }, properties: props });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// 活動報告
app.post("/add/activities", auth, async (req, res) => {
  const { name, date, url, status, description, mediaUrl } = req.body;
  if (!name) return res.status(400).json({ error: "タイトルは必須です" });
  try {
    const props = { Name: { title: t(name) }, Published: { checkbox: true } };
    if (date)     props.Date   = { date: { start: date } };
    if (url)      props.URL    = { url };
    if (status)   props.Status = { select: { name: status } };
    if (description) props.Description = { rich_text: t(description) };
    if (mediaUrl) props.Media = { files: [{ name: "image", type: "external", external: { url: mediaUrl } }] };
    await notion.pages.create({ parent: { database_id: DB.activities }, properties: props });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// X
app.post("/add/x", auth, async (req, res) => {
  const { name, date, url, tags } = req.body;
  if (!name) return res.status(400).json({ error: "タイトルは必須です" });
  try {
    const props = { Name: { title: t(name) }, Published: { checkbox: true } };
    if (date) props.Date = { date: { start: date } };
    if (url)  props.URL  = { url };
    if (tags) {
      const tagList = tags.split(",").map(s => s.trim()).filter(Boolean);
      if (tagList.length) props.Tag = { multi_select: tagList.map(n => ({ name: n })) };
    }
    await notion.pages.create({ parent: { database_id: DB.x }, properties: props });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// TikTok
app.post("/add/tiktok", auth, async (req, res) => {
  const { name, date, url } = req.body;
  if (!url) return res.status(400).json({ error: "URLは必須です" });
  try {
    const props = { Name: { title: t(name || url) }, Published: { checkbox: true } };
    // 日付を省いたときは、動画IDの上位32ビット（UNIX秒）から投稿日（JST）を入れる
    let d = date;
    if (!d) { const m = String(url).match(/\/video\/(\d+)/); try { if (m) d = new Date(Number(BigInt(m[1]) >> 32n) * 1000 + 9 * 3600e3).toISOString().slice(0, 10); } catch {} }
    if (d) props.Date = { date: { start: d } };
    props.URL = { url };
    await notion.pages.create({ parent: { database_id: DB.tiktok }, properties: props });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// Instagram
app.post("/add/instagram", auth, async (req, res) => {
  const { name, date, url, account } = req.body;
  if (!url) return res.status(400).json({ error: "URLは必須です" });
  try {
    const props = { Name: { title: t(name || url) }, Published: { checkbox: true } };
    if (date)    props.Date    = { date: { start: date } };
    props.URL = { url };
    if (account) props.Account = { select: { name: account } };
    await notion.pages.create({ parent: { database_id: DB.instagram }, properties: props });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// YouTube
app.post("/add/youtube", auth, async (req, res) => {
  const { name, date, url, channel } = req.body;
  if (!name) return res.status(400).json({ error: "タイトルは必須です" });
  try {
    const props = { Name: { title: t(name) }, Published: { checkbox: true } };
    if (date)    props.Date    = { date: { start: date } };
    if (url)     props.URL     = { url };
    if (channel) props.Channel = { select: { name: channel } };
    await notion.pages.create({ parent: { database_id: DB.youtube }, properties: props });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// 他メンバーブログ
app.post("/add/memberblog", auth, async (req, res) => {
  const { name, date, url, members, description } = req.body;
  // URLだけあれば登録可。タイトル/日付/メンバーは未入力ならビルド時に自動補完される
  if (!url) return res.status(400).json({ error: "URLは必須です（タイトル・日付・メンバーは自動補完されます）" });
  try {
    const props = { Published: { checkbox: true }, URL: { url } };
    if (name) props.Name = { title: t(name) };
    if (date) props.Date = { date: { start: date } };
    if (members) {
      const memberList = members.split(",").map(s => s.trim()).filter(Boolean);
      if (memberList.length) props.Member = { multi_select: memberList.map(n => ({ name: n })) };
    }
    if (description) props.Description = { rich_text: t(description) };
    await notion.pages.create({ parent: { database_id: DB.memberblog }, properties: props });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// Lemino
app.post("/add/lemino", auth, async (req, res) => {
  const { name, date, url, description, program, expiryDate } = req.body;
  if (!name) return res.status(400).json({ error: "タイトルは必須です" });
  try {
    const props = { Name: { title: t(name) }, Published: { checkbox: true } };
    if (date)        props.Date        = { date: { start: date } };
    if (url)         props.URL         = { url };
    if (description) props.Description = { rich_text: t(description) };
    if (program)     props.Program     = { select: { name: program } };
    if (expiryDate)  props["配信終了予定"] = { date: { start: expiryDate } };
    await notion.pages.create({ parent: { database_id: DB.lemino }, properties: props });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// プロパティを表示用文字列に変換
function formatProperty(prop) {
  if (!prop) return null;
  switch (prop.type) {
    case 'title':         return prop.title.map(s => s.plain_text).join('') || null;
    case 'rich_text':     return prop.rich_text.map(s => s.plain_text).join('') || null;
    case 'number':        return prop.number;
    case 'select':        return prop.select?.name || null;
    case 'multi_select':  return prop.multi_select.map(s => s.name).join(', ') || null;
    case 'date':          return prop.date ? (prop.date.end ? `${prop.date.start} → ${prop.date.end}` : prop.date.start) : null;
    case 'checkbox':      return prop.checkbox;
    case 'url':           return prop.url;
    case 'email':         return prop.email;
    case 'phone_number':  return prop.phone_number;
    case 'files':         return prop.files.map(f => f.external?.url || f.file?.url || '').filter(Boolean).join('\n') || null;
    case 'created_time':  return prop.created_time;
    case 'last_edited_time': return prop.last_edited_time;
    default:              return null;
  }
}

// レコード詳細取得
app.get("/get/:db/:pageId", auth, async (req, res) => {
  const { db: dbKey, pageId } = req.params;
  if (!DB[dbKey]) return res.status(404).json({ error: "不明なDB" });
  try {
    const page = await notion.pages.retrieve({ page_id: pageId });
    const properties = {};
    for (const [key, prop] of Object.entries(page.properties)) {
      properties[key] = { type: prop.type, value: formatProperty(prop) };
    }
    res.json({
      id: page.id,
      created_time: page.created_time,
      last_edited_time: page.last_edited_time,
      archived: page.archived,
      properties,
    });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// レコード削除（アーカイブ）
app.delete("/delete/:db/:pageId", auth, async (req, res) => {
  const { db: dbKey, pageId } = req.params;
  if (!DB[dbKey]) return res.status(404).json({ error: "不明なDB" });
  try {
    await notion.pages.update({ page_id: pageId, archived: true });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// レコード非公開化（Published = false）
// 公開に戻す（他メンバーブログの確認画面から）
app.patch("/publish/:db/:pageId", auth, async (req, res) => {
  const { db: dbKey, pageId } = req.params;
  if (!DB[dbKey]) return res.status(404).json({ error: "不明なDB" });
  if (!/^[0-9a-f-]{32,36}$/i.test(pageId)) return res.status(400).json({ error: "不正なID" });
  try {
    await notion.pages.update({ page_id: pageId, properties: { Published: { checkbox: true } } });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/unpublish/:db/:pageId", auth, async (req, res) => {
  const { db: dbKey, pageId } = req.params;
  if (!DB[dbKey]) return res.status(404).json({ error: "不明なDB" });
  try {
    await notion.pages.update({ page_id: pageId, properties: { Published: { checkbox: false } } });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// DBスキーマ取得（select / multi_select のオプション一覧）
app.get("/schema/:db", auth, async (req, res) => {
  const { db: dbKey } = req.params;
  const dbId = DB[dbKey];
  if (!dbId) return res.status(404).json({ error: "不明なDB" });
  try {
    const db = await notion.databases.retrieve({ database_id: dbId });
    const schema = {};
    for (const [key, prop] of Object.entries(db.properties)) {
      if (prop.type === "select") {
        schema[key] = { type: "select", options: (prop.select?.options || []).map(o => o.name) };
      } else if (prop.type === "multi_select") {
        schema[key] = { type: "multi_select", options: (prop.multi_select?.options || []).map(o => o.name) };
      }
    }
    res.json(schema);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// ヘルスチェック
app.get("/health", (req, res) => res.json({ ok: true }));

// テキスト取得ヘルパー
function getText(prop) {
  if (!prop) return "";
  if (prop.title)     return prop.title.map(s => s.plain_text).join("");
  if (prop.rich_text) return prop.rich_text.map(s => s.plain_text).join("");
  return "";
}

// 一覧取得
app.get("/list/:db", auth, async (req, res) => {
  const dbKey = req.params.db;
  const dbId = DB[dbKey];
  if (!dbId) return res.status(404).json({ error: "不明なDB: " + dbKey });
  try {
    const results = [];
    let cursor;
    do {
      const r = await notion.databases.query({
        database_id: dbId,
        start_cursor: cursor,
        page_size: 100,
        sorts: [{ timestamp: "created_time", direction: "descending" }],
      });
      results.push(...r.results);
      cursor = r.has_more ? r.next_cursor : null;
    } while (cursor);

    const items = results.map(p => ({
      id: p.id,
      name: getText(p.properties.Name),
      date: p.properties.Date?.date?.start || null,
      url: p.properties.URL?.url || null,
      published: p.properties.Published?.checkbox ?? null,
      body: p.properties.Body ? getText(p.properties.Body) : null,
      // 他メンバーブログの確認画面用：サムネイル（Media / media の先頭）と執筆メンバー
      image: (() => {
        const k = Object.keys(p.properties).find(n => n.toLowerCase() === "media");
        const f = k && (p.properties[k].files || [])[0];
        return f ? (f.external?.url || f.file?.url || null) : null;
      })(),
      members: (p.properties.Member?.multi_select || []).map(o => o.name),
    }));
    res.json({ items, total: items.length });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── メッセージカード（公開エンドポイント・認証不要） ──
app.post("/messages", async (req, res) => {
  const { message, name, xid, font, size, color, _hp, imageBase64, kind } = req.body;
  // 生誕委員専用カード（message_member.html）からの送信は Type=生誕委員 で区別する
  const isMember = kind === "member";

  // ハニーポットチェック（ボットは隠しフィールドを埋める）
  if (_hp) return res.status(400).json({ error: "送信に失敗しました" });

  // IPレート制限
  if (!checkMsgRateLimit(req.ip)) {
    return res.status(429).json({ error: "同じネットワークからの送信が多いため、しばらく時間をおいてから再度お試しください。" });
  }

  // 型チェックを必ず先に行う。文字列以外（数値・オブジェクト等）が来ると
  // .trim() が TypeError になり、try の外なので unhandled rejection でプロセスが落ちる
  if (typeof message !== "string" || !message.trim()) return res.status(400).json({ error: "メッセージは必須です" });
  if (typeof name    !== "string" || !name.trim())    return res.status(400).json({ error: "お名前は必須です" });
  if (message.trim().length > 200) return res.status(400).json({ error: "メッセージは200文字以内です" });
  if (name.trim().length > 30)     return res.status(400).json({ error: "お名前は30文字以内です" });
  if (!DB.messages) return res.status(503).json({ error: "メッセージDBが未設定です（DB_MESSAGES環境変数を設定してください）" });

  // カード画像を保存する。画像が不正・保存失敗でもメッセージ本文の登録は止めない（/cards と同じ方針）
  let imageUrl = null;
  if (imageBase64) {
    try {
      const img = isValidImage(imageBase64);
      if (!img) {
        console.warn("メッセージ画像を拒否: PNG/JPEGではない、またはサイズ超過");
      } else {
        fs.mkdirSync(MESSAGE_UPLOADS_DIR, { recursive: true });
        const filename = `${crypto.randomUUID()}.${img.ext}`;
        fs.writeFileSync(path.join(MESSAGE_UPLOADS_DIR, filename), img.buf);
        imageUrl = `https://satoyu.info/uploads/cards/messages/${filename}`;
      }
    } catch (imgErr) {
      console.error("メッセージ画像の保存エラー:", imgErr.message);
    }
  }

  try {
    const create = withType => notion.pages.create({
      parent: { database_id: DB.messages },
      properties: {
        ...(withType ? { Type: { select: { name: isMember ? "生誕委員" : "通常" } } } : {}),
        Name:      { title: t(name.trim()) },
        Message:   { rich_text: t(message.trim()) },
        // 未認証で送られる値なので許可リストに丸める。
        // 以前は任意文字列がそのまま multi_select のオプション名になり、
        // Notion が未知の値を自動追加するためDBのセレクト定義を無限に汚染できた
        Font:      { multi_select: [{ name: pickAllowed(font, ALLOWED_FONTS, "Zen Maru Gothic") }] },
        Size:      { multi_select: [{ name: pickAllowed(size, ALLOWED_SIZES, "medium") }] },
        Color:     { rich_text: t(/^#[0-9a-fA-F]{3,8}$/.test(String(color || "")) ? color : "#1a1a1a") },
        X:         { rich_text: t(String(xid || "").slice(0, 100)) },
        // UTC だと JST の 0〜9 時の送信が前日扱いになる
        Date:      { date: { start: jstToday() } },
        Published: { checkbox: false },
        // 画像URLは URL プロパティ（url型）に入れる。あわせて files プロパティ（小文字の media）にも
        // 外部URLとして入れておくと Notion 上でサムネイルが出る
        ...(imageUrl ? {
          URL:   { url: imageUrl },
          media: { files: [{ name: "message-card", external: { url: imageUrl } }] },
        } : {}),
      },
    });
    // Type プロパティが DB から消されていても、メッセージそのものは失わない（Type なしで登録し直す）
    try { await create(true); }
    catch (e) {
      if (e.code !== "validation_error") throw e;
      console.warn("Type 付きの登録に失敗 → Type なしで再試行:", e.message);
      await create(false);
    }
    res.json({ ok: true, imageUrl });
  } catch (e) {
    console.error(e.message);
    // 未認証エンドポイントなのでNotionの内部エラー文（DB IDやプロパティ名を含む）は返さない
    res.status(500).json({ error: "送信に失敗しました。時間をおいて再度お試しください。" });
  }
});

// ── プロフィールカード（公開エンドポイント・認証不要） ──
app.post("/cards", async (req, res) => {
  const { _hp, template, fanName, handle, birthYear, birthMD, gender, mbti,
          ohishamaHistory, song, nickname, selfIntro, otherOshi,
          bestLive1, bestLive2, bestLive3, bestVar1, bestVar2, bestVar3,
          oshiName, oshiReason, oshiLike, oshiLikeFree, oshiLove,
          // 推しぷろふぃーる（2026-07 リニューアル）
          wroteDate, favLive, favGoods, yuCallName, kikkake, request,
          best1, best2, best3, freeNote, illusts,
          imageBase64 } = req.body;

  if (_hp) return res.status(400).json({ error: "送信に失敗しました" });
  if (!checkCardRateLimit(req.ip)) {
    return res.status(429).json({ error: "送信が多すぎます。しばらく時間をおいてから再度お試しください。" });
  }
  // 文字列以外が来ると .trim() が TypeError → try の外なのでプロセスが落ちる
  if (typeof fanName !== "string" || !fanName.trim()) return res.status(400).json({ error: "ファン名は必須です" });
  if (!DB.cards) return res.status(503).json({ error: "カードDBが未設定です（DB_CARDS環境変数を設定してください）" });

  try {
    // カード画像をVPSに保存
    let cardImageUrl = null;
    if (imageBase64) {
      try {
        // 未認証で保存されるファイルなので、本当にPNGかを検証してから書く。
        // 以前は任意のバイト列が .png として公開ディレクトリに置けたため、
        // 自ドメインを任意ファイルのホスティングに使われる恐れがあった
        const buf = isValidPng(imageBase64);
        if (!buf) {
          console.warn("画像を拒否: PNGではない、またはサイズ超過");
        } else {
          fs.mkdirSync(UPLOADS_DIR, { recursive: true });
          const filename = `${crypto.randomUUID()}.png`;
          const filepath = path.join(UPLOADS_DIR, filename);
          fs.writeFileSync(filepath, buf);
          cardImageUrl = `https://satoyu.info/uploads/cards/${filename}`;
        }
      } catch (imgErr) {
        console.error("画像保存エラー:", imgErr.message);
      }
    }

    const props = {
      Name:     { title: t(fanName.trim()) },
      Date:     { date: { start: new Date().toISOString().slice(0, 10) } },
      Published:{ checkbox: false },
    };
    if (handle)          props.Handle          = { rich_text: t(handle) };
    if (birthYear)       props.BirthYear       = { rich_text: t(birthYear) };
    if (birthMD)         props.BirthMD         = { rich_text: t(birthMD) };
    if (gender)          props.Gender          = { rich_text: t(gender) };
    if (mbti)            props.MBTI            = { rich_text: t(mbti) };
    if (ohishamaHistory) props.OhisamaHistory = { rich_text: t(ohishamaHistory) };
    if (song)            props.Song            = { rich_text: t(song) };
    if (nickname)        props.Nickname        = { rich_text: t(nickname) };
    if (selfIntro)       props.SelfIntro       = { rich_text: t(selfIntro) };
    if (otherOshi)       props.OtherOshi       = { rich_text: t(otherOshi) };
    if (bestLive1)       props.BestLive1       = { rich_text: t(bestLive1) };
    if (bestLive2)       props.BestLive2       = { rich_text: t(bestLive2) };
    if (bestLive3)       props.BestLive3       = { rich_text: t(bestLive3) };
    if (bestVar1)        props.BestVar1        = { rich_text: t(bestVar1) };
    if (bestVar2)        props.BestVar2        = { rich_text: t(bestVar2) };
    if (bestVar3)        props.BestVar3        = { rich_text: t(bestVar3) };
    if (oshiName)        props.OshiName        = { rich_text: t(oshiName) };
    if (oshiReason)      props.OshiReason      = { rich_text: t(oshiReason) };
    if (oshiLike)        props.OshiLike        = { rich_text: t(oshiLike) };
    if (oshiLikeFree)    props.OshiLikeFree    = { rich_text: t(oshiLikeFree) };
    if (oshiLove)        props.OshiLove        = { rich_text: t(oshiLove) };
    if (template)        props.Template        = { rich_text: t(template) };
    // 推しぷろふぃーる（新カード）
    if (wroteDate)       props.WroteDate       = { rich_text: t(wroteDate) };
    if (favLive)         props.FavLive         = { rich_text: t(favLive) };   // 思い出に残っているライブ
    if (favGoods)        props.FavGoods        = { rich_text: t(favGoods) };  // 好きなグッズ
    if (yuCallName)      props.YuCallName      = { rich_text: t(yuCallName) };
    if (kikkake)         props.Kikkake         = { rich_text: t(kikkake) };
    if (request)         props.Request         = { rich_text: t(request) };   // お願いしたいこと
    if (best1)           props.Best1           = { rich_text: t(best1) };
    if (best2)           props.Best2           = { rich_text: t(best2) };
    if (best3)           props.Best3           = { rich_text: t(best3) };
    if (freeNote)        props.FreeNote        = { rich_text: t(freeNote) };
    if (illusts)         props.Illusts         = { rich_text: t(illusts) };
    if (cardImageUrl)    props.CardImage       = { url: cardImageUrl };

    // 同一X IDの既存レコードをアーカイブ（最新のみ保持）
    if (handle && handle.trim()) {
      const existing = await notion.databases.query({
        database_id: DB.cards,
        filter: { property: "Handle", rich_text: { equals: handle.trim() } },
      });
      for (const page of existing.results) {
        await notion.pages.update({ page_id: page.id, archived: true });
      }
    }

    await notion.pages.create({ parent: { database_id: DB.cards }, properties: props });
    res.json({ ok: true, cardImageUrl });
  } catch (e) {
    console.error(e.message);
    // 未認証エンドポイントなのでNotionの内部エラー文（DB IDやプロパティ名を含む）は返さない
    res.status(500).json({ error: "送信に失敗しました。時間をおいて再度お試しください。" });
  }
});

// ── メッセージ一覧取得（管理者のみ） ──
app.get("/messages", auth, async (req, res) => {
  if (!DB.messages) return res.status(503).json({ error: "DB_MESSAGESが未設定です" });
  try {
    const results = [];
    let cursor;
    do {
      const resp = await notion.databases.query({
        database_id: DB.messages,
        sorts: [{ timestamp: "created_time", direction: "descending" }],
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      for (const page of resp.results) {
        results.push({
          id:        page.id,
          name:      page.properties.Name?.title?.[0]?.plain_text || "",
          message:   page.properties.Message?.rich_text?.[0]?.plain_text || "",
          font:      page.properties.Font?.multi_select?.[0]?.name || "",
          size:      page.properties.Size?.multi_select?.[0]?.name || "",
          color:     page.properties.Color?.rich_text?.[0]?.plain_text || "",
          date:      page.properties.Date?.date?.start || "",
          published: page.properties.Published?.checkbox || false,
          type:      page.properties.Type?.select?.name || "",
          image:     page.properties.URL?.url
                  || page.properties.media?.files?.[0]?.external?.url
                  || page.properties.media?.files?.[0]?.file?.url || "",
        });
      }
      cursor = resp.has_more ? resp.next_cursor : null;
    } while (cursor);
    res.json(results);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── さとうゆ推しぷろふぃーる一覧取得（管理者のみ） ──
// 委員会に共有されたカード（DB_CARDS）。送り直しでアーカイブされた古いものは出ない。
app.get("/cards", auth, async (req, res) => {
  if (!DB.cards) return res.status(503).json({ error: "DB_CARDSが未設定です" });
  try {
    const txt = (p, k) => (p.properties[k]?.rich_text || p.properties[k]?.title || []).map(x => x.plain_text).join("");
    const results = [];
    let cursor;
    do {
      const resp = await notion.databases.query({
        database_id: DB.cards,
        sorts: [{ timestamp: "created_time", direction: "descending" }],
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      for (const p of resp.results) {
        results.push({
          id:         p.id,
          name:       txt(p, "Name"),
          handle:     txt(p, "Handle"),
          date:       p.properties.Date?.date?.start || "",
          wroteDate:  txt(p, "WroteDate"),
          otherOshi:  txt(p, "OtherOshi"),
          birthYear:  txt(p, "BirthYear"),
          birthMD:    txt(p, "BirthMD"),
          gender:     txt(p, "Gender"),
          nickname:   txt(p, "Nickname"),
          mbti:       txt(p, "MBTI"),
          ohisama:    txt(p, "OhisamaHistory"),
          selfIntro:  txt(p, "SelfIntro"),
          song:       txt(p, "Song"),
          favLive:    txt(p, "FavLive"),
          favGoods:   txt(p, "FavGoods"),
          yuCallName: txt(p, "YuCallName"),
          kikkake:    txt(p, "Kikkake"),
          request:    txt(p, "Request"),
          best1:      txt(p, "Best1"),
          best2:      txt(p, "Best2"),
          best3:      txt(p, "Best3"),
          freeNote:   txt(p, "FreeNote"),
          image:      p.properties.CardImage?.url || "",
        });
      }
      cursor = resp.has_more ? resp.next_cursor : null;
    } while (cursor);
    res.json(results);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── 画像の一括ダウンロード（管理者のみ） ──
// GET /download/images/messages … メッセージカード（DB_MESSAGES の URL / media）
// GET /download/images/cards    … さとうゆ推しぷろふぃーる（DB_CARDS の CardImage）
// Notion に残っているレコードの画像だけを、VPS のファイルから ZIP（無圧縮）にまとめて返す。
// PNG / JPEG は圧縮しても縮まないので無圧縮でよい。ファイル名は「日付_名前」（同名は連番）。
// 送り直しでアーカイブされた古いカードは Notion に無いので入らない。
// 外部ライブラリは使わない（コンテナに入れるものを増やさないため）。
const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; tbl[n] = c >>> 0; }
  return tbl;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
// Windows で使えない文字を除いたファイル名（長すぎる名前は切る）
function zipSafeName(s) {
  return String(s || "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 40) || "noname";
}
const IMAGE_SOURCES = {
  messages: {
    db: () => DB.messages, dir: MESSAGE_UPLOADS_DIR, prefix: "message",
    url: p => p.properties.URL?.url || p.properties.media?.files?.[0]?.external?.url || "",
  },
  cards: {
    db: () => DB.cards, dir: UPLOADS_DIR, prefix: "profile",
    url: p => p.properties.CardImage?.url || "",
  },
};
// ── ヒストリー（年表）の CSV ダウンロード（管理者のみ） ──
// DB_HISTORY の全件（非公開も含む・「公開」列で見分ける）を日付の古い順に返す。
// Excel でそのまま開けるよう BOM 付き UTF-8・CRLF。
app.get("/download/history.csv", auth, async (req, res) => {
  if (!DB.history) return res.status(503).json({ error: "DB_HISTORYが未設定です" });
  try {
    const txt = (p, k) => (p.properties[k]?.rich_text || p.properties[k]?.title || []).map(x => x.plain_text).join("");
    const rows = [];
    let cursor;
    do {
      const resp = await notion.databases.query({
        database_id: DB.history,
        sorts: [{ property: "Date", direction: "ascending" }],
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      for (const p of resp.results) {
        rows.push([
          p.properties.Date?.date?.start || "",
          txt(p, "Year"), txt(p, "Month"), txt(p, "Day"),
          txt(p, "Name"),
          (p.properties.Type?.multi_select || []).map(o => o.name).join("、"),
          p.properties.URL?.url || "",
          txt(p, "備考"),
          p.properties.Published?.checkbox ? "公開" : "非公開",
        ]);
      }
      cursor = resp.has_more ? resp.next_cursor : null;
    } while (cursor);
    // 先頭が = + - @ のセルは Excel が数式として実行するので、' を付けて文字として扱わせる
    const cell = v => { let s = String(v ?? ""); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
    const header = ["日付", "年", "月", "日", "タイトル", "種類", "URL", "備考", "公開"];
    const csv = "﻿" + [header, ...rows].map(r => r.map(cell).join(",")).join("\r\n") + "\r\n";
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="history_${jstToday()}.csv"`);
    res.setHeader("X-Row-Count", String(rows.length));
    res.send(csv);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get("/download/images/:kind", auth, async (req, res) => {
  const src = IMAGE_SOURCES[req.params.kind];
  if (!src) return res.status(404).json({ error: "不明な種類です" });
  if (!src.db()) return res.status(503).json({ error: "DBが未設定です" });
  try {
    // Notion のレコード（古い順）から「画像ファイル → ZIP 内の名前」を決める
    const entries = [];
    const used = new Set();
    let cursor;
    do {
      const resp = await notion.databases.query({
        database_id: src.db(),
        sorts: [{ timestamp: "created_time", direction: "ascending" }],
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      for (const page of resp.results) {
        const url = src.url(page);
        // 保存先ディレクトリ直下のファイル名だけを受け付ける（パスをたどらせない）
        const file = path.basename(String(url).split("?")[0]);
        if (!url || !/^[0-9a-f-]{36}\.(png|jpe?g)$/i.test(file)) continue;
        const full = path.join(src.dir, file);
        if (!fs.existsSync(full)) continue;
        // 生誕委員専用カードは名前の前に「委員_」を付けて見分けられるようにする
        const who  = (page.properties.Type?.select?.name === "生誕委員" ? "委員_" : "")
                   + zipSafeName(page.properties.Name?.title?.map(x => x.plain_text).join(""));
        const date = page.properties.Date?.date?.start || page.created_time.slice(0, 10);
        const ext  = path.extname(file).toLowerCase();
        let name = `${date}_${who}${ext}`;
        for (let n = 2; used.has(name); n++) name = `${date}_${who}_${n}${ext}`;
        used.add(name);
        entries.push({ full, name });
      }
      cursor = resp.has_more ? resp.next_cursor : null;
    } while (cursor);
    if (!entries.length) return res.status(404).json({ error: "ダウンロードできる画像がありません" });

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${src.prefix}_images_${jstToday()}.zip"`);
    res.setHeader("X-Image-Count", String(entries.length));
    const central = [];
    let offset = 0;
    const now = new Date(Date.now() + 9 * 3600e3);
    const dosTime = (now.getUTCHours() << 11) | (now.getUTCMinutes() << 5) | (now.getUTCSeconds() >> 1);
    const dosDate = ((now.getUTCFullYear() - 1980) << 9) | ((now.getUTCMonth() + 1) << 5) | now.getUTCDate();
    for (const e of entries) {
      const data = fs.readFileSync(e.full);
      const nameBuf = Buffer.from(e.name, "utf8");
      const crc = crc32(data);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);            // 展開に必要なバージョン
      local.writeUInt16LE(0x0800, 6);        // ファイル名は UTF-8
      local.writeUInt16LE(0, 8);             // 無圧縮
      local.writeUInt16LE(dosTime, 10);
      local.writeUInt16LE(dosDate, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      res.write(local); res.write(nameBuf);
      // 回線が遅いときに画像をメモリへ溜め込まないよう、送り終わるのを待つ
      if (!res.write(data)) await new Promise(r => res.once("drain", r));
      const cen = Buffer.alloc(46);
      cen.writeUInt32LE(0x02014b50, 0);
      cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6);
      cen.writeUInt16LE(0x0800, 8);
      cen.writeUInt16LE(0, 10);
      cen.writeUInt16LE(dosTime, 12); cen.writeUInt16LE(dosDate, 14);
      cen.writeUInt32LE(crc, 16);
      cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
      cen.writeUInt16LE(nameBuf.length, 28);
      cen.writeUInt32LE(offset, 42);
      central.push(cen, nameBuf);
      offset += 30 + nameBuf.length + data.length;
    }
    const cenBuf = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(cenBuf.length, 12);
    end.writeUInt32LE(offset, 16);
    res.write(cenBuf);
    res.end(end);
  } catch (e) {
    console.error(e.message);
    if (res.headersSent) res.destroy(); else res.status(500).json({ error: e.message });
  }
});

// ── 「weekly さとうゆ」週次まとめ生成 ──
function jstToday() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
// 指定日を含む週の月曜〜日曜を返す（日付文字列演算・タイムゾーン非依存）
function weekRange(dateStr) {
  const d = new Date((dateStr || jstToday()) + "T00:00:00Z");
  const dow = d.getUTCDay();                 // 0=日 .. 6=土
  const offMon = dow === 0 ? -6 : 1 - dow;   // その週の月曜まで
  const mon = new Date(d); mon.setUTCDate(d.getUTCDate() + offMon);
  const sun = new Date(mon); sun.setUTCDate(mon.getUTCDate() + 6);
  const fmt = x => x.toISOString().slice(0, 10);
  return { start: fmt(mon), end: fmt(sun) };
}
function mdShort(dateStr) {
  if (!dateStr) return "";
  const p = dateStr.slice(0, 10).split("-");
  return `${parseInt(p[1], 10)}/${parseInt(p[2], 10)}`;
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function isMonday(dateStr) {
  return new Date(dateStr + "T00:00:00Z").getUTCDay() === 1;
}
// 「日向坂で会いましょう」「まだまだ！日向坂で会いましょう」は日曜の深夜放送のため、
// カレンダー上が月曜のものは前日（日曜）に放送されたものとして扱う
function effectiveDate(name, dateStr) {
  if (!dateStr) return "";
  if (name && name.includes("日向坂で会いましょう") && isMonday(dateStr)) return addDays(dateStr, -1);
  return dateStr;
}
function plainText(prop) {
  if (!prop) return "";
  if (prop.title)     return prop.title.map(s => s.plain_text).join("");
  if (prop.rich_text) return prop.rich_text.map(s => s.plain_text).join("");
  return "";
}
function multiNames(prop) {
  return prop && prop.multi_select ? prop.multi_select.map(o => o.name) : [];
}
function truncate(s, n) {
  s = String(s || "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
// onlyPublished：他メンバーブログは自動検出で「下書き（Published=false）」を作るので、公開分だけに絞る
async function queryByDate(dbId, start, end, onlyPublished = false) {
  const results = [];
  let cursor;
  do {
    const r = await notion.databases.query({
      database_id: dbId,
      start_cursor: cursor,
      page_size: 100,
      filter: { and: [
        { property: "Date", date: { on_or_after: start } },
        { property: "Date", date: { on_or_before: end } },
        ...(onlyPublished ? [{ property: "Published", checkbox: { equals: true } }] : []),
      ] },
      sorts: [{ property: "Date", direction: "ascending" }],
    });
    results.push(...r.results);
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);
  return results;
}
// rich_text は1オブジェクト2000文字上限のため分割
function richChunks(str) {
  const out = [];
  let s = String(str || "");
  while (s.length > 1900) { out.push({ text: { content: s.slice(0, 1900) } }); s = s.slice(1900); }
  if (s.length) out.push({ text: { content: s } });
  return out.length ? out : [{ text: { content: "" } }];
}

app.post("/generate/weekly", auth, async (req, res) => {
  if (!DB.history || !DB.topnews) {
    return res.status(503).json({ error: "DB_HISTORY / DB_TOP_NEWS が未設定です" });
  }
  try {
    const { start, end } = weekRange(req.body && req.body.date);
    // 年表は翌月曜まで拾う（日曜深夜放送の「日向坂で会いましょう」系が月曜日付で入るため）
    const [histRaw, tt, mb] = await Promise.all([
      queryByDate(DB.history, start, addDays(end, 1)),
      DB.tiktok     ? queryByDate(DB.tiktok, start, end)     : Promise.resolve([]),
      DB.memberblog ? queryByDate(DB.memberblog, start, end, true) : Promise.resolve([]),
    ]);

    // 実効日付（日曜深夜放送の補正）を付けて、この週に入るものだけに絞る
    const histItems = histRaw
      .map(p => ({ p, d: effectiveDate(plainText(p.properties.Name), p.properties.Date?.date?.start) }))
      .filter(x => x.d && x.d >= start && x.d <= end)
      .sort((a, b) => a.d.localeCompare(b.d));

    const urlOf = p => (p.properties.URL && p.properties.URL.url) ? "\n" + p.properties.URL.url : "";
    // 年表：本人ブログ（Type=ブログ）は「できごと」から分けて「ブログ」に
    const isBlogType = x => multiNames(x.p.properties.Type).some(name => name.includes("ブログ"));
    const histEvents = histItems.filter(x => !isBlogType(x));
    const histBlogs  = histItems.filter(isBlogType);

    const eventLines = histEvents.map(({ p, d }) => {
      const nm = plainText(p.properties.Name).replace(/\s+/g, " ").trim();
      const types = multiNames(p.properties.Type);
      const tag = types.length ? `[${types.join("/")}] ` : "";
      return `・${mdShort(d)} ${tag}${nm}`.trim() + urlOf(p);
    });
    const blogLines = histBlogs.map(({ p, d }) => {
      const nm = plainText(p.properties.Name).replace(/\s+/g, " ").trim();
      return `・${mdShort(d)} ${nm}`.trim() + urlOf(p);
    });
    const ttLines = tt.map(p =>
      `・${mdShort(p.properties.Date?.date?.start)} ${truncate(plainText(p.properties.Name), 34)}`.trim() + urlOf(p));
    const mbLines = mb.map(p => {
      const members = multiNames(p.properties.Member).join("・");
      const nm = truncate(plainText(p.properties.Name), 30);
      return `・${mdShort(p.properties.Date?.date?.start)} ${members ? members + " " : ""}「${nm}」`.trim() + urlOf(p);
    });

    const sec = [];
    if (eventLines.length) sec.push(`▼できごと（${eventLines.length}件）\n` + eventLines.join("\n"));
    if (blogLines.length)  sec.push(`▼ブログ（${blogLines.length}件）\n` + blogLines.join("\n"));
    if (ttLines.length)    sec.push(`▼TikTok（${ttLines.length}本）\n` + ttLines.join("\n"));
    if (mbLines.length)    sec.push(`▼他メンバーブログ登場（${mbLines.length}件）\n` + mbLines.join("\n"));

    const rangeLabel = `${mdShort(start)}〜${mdShort(end)}`;
    const title = `weekly さとうゆ（${rangeLabel}）`;
    const body =
      `📅weekly さとうゆ（${rangeLabel}）\n\n` +
      (sec.length ? sec.join("\n\n") : "今週は大きな更新はありませんでした。");

    // 同名の既存レコードをアーカイブ（重複防止）
    const existing = await notion.databases.query({
      database_id: DB.topnews,
      filter: { property: "Name", title: { equals: title } },
    });
    // 自動生成（deploy.yml から毎回呼ばれる）では、既にあれば作り直さない。
    // 作り直すと管理ページで手直しした本文が毎回上書きされてしまう
    if (req.body && req.body.onlyIfMissing && existing.results.length) {
      return res.json({ ok: true, skipped: true, title, start, end });
    }
    for (const pg of existing.results) {
      await notion.pages.update({ page_id: pg.id, archived: true });
    }

    const page = await notion.pages.create({
      parent: { database_id: DB.topnews },
      properties: {
        Name:      { title: t(title) },
        Body:      { rich_text: richChunks(body) },
        Date:      { date: { start: end } },
        URL:       { url: `https://satoyu.info/weekly.html#w-${end}` },
        Published: { checkbox: true },
      },
    });

    res.json({
      ok: true, pageId: page.id, title, body, start, end, range: rangeLabel,
      counts: { events: eventLines.length, tiktok: ttLines.length, memberblog: mbLines.length },
    });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// weekly さとうゆ 本文（Body）を更新
app.patch("/topnews/:pageId/body", auth, async (req, res) => {
  const { pageId } = req.params;
  const { body } = req.body || {};
  try {
    await notion.pages.update({
      page_id: pageId,
      properties: { Body: { rich_text: richChunks(body || "") } },
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// weekly さとうゆ OGP画像を保存（毎週作り変え）
const OGP_DIR = "/var/www/satoyu/ogp";
app.post("/ogp/weekly", auth, async (req, res) => {
  const { imageBase64 } = req.body || {};
  if (!imageBase64) return res.status(400).json({ error: "画像がありません" });
  const pngBuf = isValidPng(imageBase64);
  if (!pngBuf) return res.status(400).json({ error: "PNG画像として不正です（または5MB超）" });
  try {
    fs.mkdirSync(OGP_DIR, { recursive: true });
    fs.writeFileSync(path.join(OGP_DIR, "weekly.png"), pngBuf);
    res.json({ ok: true, url: "https://satoyu.info/ogp/weekly.png" });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// さとうゆすごろく（公開エンドポイント。ルール・マスの文面・ランキングは sugoroku.js）
require("./sugoroku").register(app, auth);

app.listen(3001, () => console.log("satoyu admin API running on :3001"));
