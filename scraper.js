const path = require('path');
const express = require('express');
const Parser = require('rss-parser');
const cron = require('node-cron');
const sqlite3 = require('sqlite3').verbose();
const crypto = require('crypto');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '6mb' }));

// Health check endpoint for Render
app.get('/healthz', (req, res) => {
  res.status(200).json({ ok: true, uptime: process.uptime() });
});

const parser = new Parser({
  timeout: 15000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (compatible; DainikKobla71Bot/1.0; +https://render.com)'
  },
  customFields: {
    item: [
      ['media:content', 'mediaContent'],
      ['media:thumbnail', 'mediaThumbnail'],
      ['content:encoded', 'contentEncoded']
    ]
  }
});

const dbPath = process.env.SQLITE_PATH || path.join(__dirname, 'news.db');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('SQLite connection error:', err.message);
  } else {
    console.log('Connected to SQLite database at:', dbPath);
  }
});

function sanitizeUrl(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) return '';
  if (value.startsWith('data:image/')) return value;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : '';
  } catch {
    return '';
  }
}

function parsePubTimestamp(rawDate, fallbackMs) {
  if (!rawDate) return fallbackMs;
  const parsed = Date.parse(String(rawDate).trim());
  if (!Number.isFinite(parsed)) return fallbackMs;
  if (parsed > Date.now() + 24 * 60 * 60 * 1000) return fallbackMs;
  return parsed;
}

function extractImage(item) {
  if (!item) return '';
  const candidates = [
    item.enclosure && item.enclosure.url,
    item.mediaContent && item.mediaContent.$ && item.mediaContent.$.url,
    item['media:content'] && item['media:content'].$ && item['media:content'].$.url,
    item.mediaThumbnail && item.mediaThumbnail.$ && item.mediaThumbnail.$.url,
    item['media:thumbnail'] && item['media:thumbnail'].$ && item['media:thumbnail'].$.url,
    typeof item.image === 'string' ? item.image : ''
  ];
  for (const c of candidates) {
    const safe = sanitizeUrl(c);
    if (safe) return safe;
  }
  const html =
    (typeof item.contentEncoded === 'string' ? item.contentEncoded : '') ||
    (typeof item['content:encoded'] === 'string' ? item['content:encoded'] : '') ||
    (typeof item.content === 'string' ? item.content : '') ||
    (typeof item.description === 'string' ? item.description : '');
  const match = html.match(/<img[^>]+src=["']([^"']+)["']/i);
  return match ? sanitizeUrl(match[1]) : '';
}

function ensureColumn(table, columnDef) {
  db.run(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`, (err) => {
    if (err && !/duplicate column name/i.test(err.message)) {
      console.error(`ALTER TABLE ${table} (${columnDef}) error:`, err.message);
    }
  });
}

db.serialize(() => {
  db.run(
    `CREATE TABLE IF NOT EXISTS articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      external_id TEXT UNIQUE,
      title TEXT,
      summary TEXT,
      link TEXT,
      source TEXT,
      category TEXT,
      pubDate TEXT,
      pub_ts INTEGER DEFAULT 0,
      updated_ts INTEGER DEFAULT 0,
      isBreaking INTEGER DEFAULT 0,
      approved INTEGER DEFAULT 1,
      image TEXT,
      created_at TEXT,
      updated_at TEXT
    )`,
    (err) => {
      if (err) {
        console.error('Error creating articles table:', err.message);
        return;
      }
      ensureColumn('articles', 'external_id TEXT');
      ensureColumn('articles', 'summary TEXT');
      ensureColumn('articles', 'image TEXT');
      ensureColumn('articles', 'pub_ts INTEGER DEFAULT 0');
      ensureColumn('articles', 'updated_ts INTEGER DEFAULT 0');
      ensureColumn('articles', 'approved INTEGER DEFAULT 1');
      ensureColumn('articles', 'created_at TEXT');
      ensureColumn('articles', 'updated_at TEXT');
      db.run(`UPDATE articles SET external_id = 'db-' || id WHERE external_id IS NULL OR external_id = ''`);
      db.run(`UPDATE articles SET pub_ts = id * 1000 WHERE pub_ts IS NULL OR pub_ts = 0`);
      db.run(`UPDATE articles SET updated_ts = pub_ts WHERE updated_ts IS NULL OR updated_ts = 0`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_articles_newest ON articles (updated_ts DESC, pub_ts DESC, id DESC)`);
    }
  );
});

const FEEDS = [
  { url: 'https://www.prothomalo.com/feed', source: 'প্রথম আলো', category: 'জাতীয়' },
  { url: 'https://www.thedailystar.net/frontpage/rss.xml', source: 'ডেইলি স্টার', category: 'ইংরেজি' },
  { url: 'https://www.prothomalo.com/sports/feed', source: 'প্রথম আলো', category: 'খেলা' },
  { url: 'https://www.prothomalo.com/entertainment/feed', source: 'প্রথম আলো', category: 'বিনোদন' },
  { url: 'https://www.prothomalo.com/opinion/feed', source: 'প্রথম আলো', category: 'সম্পাদকীয়' }
];

function upsertRssArticle(article, itemIndex = 0) {
  return new Promise((resolve) => {
    const rawTitle = typeof article.title === 'string' ? article.title : (article.title && article.title._) || '';
    const title = String(rawTitle).replace(/\s+/g, ' ').trim();
    const link = sanitizeUrl(typeof article.link === 'string' ? article.link : '');
    if (!title || !link) return resolve(false);

    const extId = 'rss-' + crypto.createHash('sha1').update(title).digest('hex').slice(0, 16);
    const nowMs = Date.now() - itemIndex * 1000;
    const pubMs = parsePubTimestamp(article.pubDate || article.isoDate, nowMs);
    const nowIso = new Date(nowMs).toISOString();
    const image = sanitizeUrl(article.image);

    db.run(
      `INSERT INTO articles (
        external_id, title, summary, link, source, category, pubDate, pub_ts, updated_ts, isBreaking, approved, image, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)
      ON CONFLICT(external_id) DO UPDATE SET
        link = excluded.link,
        source = excluded.source,
        category = excluded.category,
        pub_ts = CASE WHEN excluded.pub_ts > articles.pub_ts THEN excluded.pub_ts ELSE articles.pub_ts END,
        pubDate = CASE WHEN excluded.pub_ts > articles.pub_ts THEN excluded.pubDate ELSE articles.pubDate END,
        image = CASE WHEN excluded.image != '' THEN excluded.image ELSE articles.image END,
        updated_ts = CASE
          WHEN excluded.pub_ts > articles.pub_ts OR (excluded.image != '' AND excluded.image != COALESCE(articles.image, ''))
          THEN excluded.updated_ts ELSE articles.updated_ts
        END,
        updated_at = CASE
          WHEN excluded.pub_ts > articles.pub_ts OR (excluded.image != '' AND excluded.image != COALESCE(articles.image, ''))
          THEN excluded.updated_at ELSE articles.updated_at
        END`,
      [extId, title, title, link, article.source, article.category, new Date(pubMs).toISOString(), pubMs, pubMs, image, nowIso, nowIso],
      function (err) {
        if (err) return resolve(false);
        resolve(this.changes > 0);
      }
    );
  });
}

let isScraping = false;
async function scrapeFeeds() {
  if (isScraping) return;
  isScraping = true;
  try {
    for (const feedInfo of FEEDS) {
      try {
        const feed = await parser.parseURL(feedInfo.url);
        const items = Array.isArray(feed.items) ? feed.items : [];
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          await upsertRssArticle({
            title: item.title,
            link: item.link,
            source: feedInfo.source,
            category: feedInfo.category,
            pubDate: item.pubDate || item.isoDate,
            image: extractImage(item)
          }, i);
        }
      } catch (err) {
        console.error(`Failed to scrape ${feedInfo.source}:`, err.message);
      }
    }
  } finally {
    isScraping = false;
  }
}

app.get('/api/articles', (req, res) => {
  const safeLimit = Math.max(1, Math.min(Number(req.query.limit) || 100, 200));
  const category = String(req.query.category || '').trim();
  const params = [];
  let sql = `SELECT * FROM articles`;
  if (category && category !== 'সব') {
    sql += ` WHERE category = ?`;
    params.push(category);
  }
  sql += ` ORDER BY COALESCE(updated_ts, 0) DESC, COALESCE(pub_ts, 0) DESC, id DESC LIMIT ?`;
  params.push(safeLimit);

  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const formatted = (rows || []).map((r) => ({
      id: r.external_id || String(r.id),
      title: r.title,
      summary: r.summary || r.title,
      category: r.category || 'জাতীয়',
      image: r.image || '',
      date: r.created_at || r.pubDate || '',
      updatedAt: r.updated_at || '',
      pub_ts: Number(r.pub_ts) || 0,
      updated_ts: Number(r.updated_ts) || 0,
      pinned: Boolean(r.isBreaking),
      approved: r.approved !== 0
    }));
    res.json({ articles: formatted });
  });
});

app.post('/api/articles', (req, res) => {
  const { action = 'create', article = {} } = req.body || {};
  const id = String(article.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Missing article id' });

  if (action === 'delete') {
    db.run(`DELETE FROM articles WHERE external_id = ?`, [id], function (err) {
      if (err) return res.status(500).json({ error: err.message });
      return res.json({ ok: true, deleted: this.changes });
    });
    return;
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const title = String(article.title || '').trim();
  const summary = String(article.summary || '').trim();
  const category = String(article.category || 'জাতীয়').trim();
  const image = sanitizeUrl(article.image || '');
  const isBreaking = article.pinned ? 1 : 0;
  const approved = article.approved === false ? 0 : 1;
  const pubTs = Number(article.pub_ts) || nowMs;
  const updatedTs = Math.max(nowMs, Number(article.updated_ts) || 0);

  db.run(
    `INSERT INTO articles (
      external_id, title, summary, link, source, category, pubDate, pub_ts, updated_ts, isBreaking, approved, image, created_at, updated_at
    )
    VALUES (?, ?, ?, '', 'দৈনিক কবলা-৭১', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(external_id) DO UPDATE SET
      title = excluded.title,
      summary = excluded.summary,
      category = excluded.category,
      image = excluded.image,
      isBreaking = excluded.isBreaking,
      approved = excluded.approved,
      updated_ts = excluded.updated_ts,
      updated_at = excluded.updated_at`,
    [id, title, summary, category, nowIso, pubTs, updatedTs, isBreaking, approved, image, article.createdAt || nowIso, nowIso],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ ok: true, id, updated_ts: updatedTs });
    }
  );
});

const htmlPath = path.join(__dirname, 'index.html');
app.get('/news/:id', (req, res) => res.sendFile(htmlPath));
app.get('/market', (req, res) => res.sendFile(htmlPath));
app.get('/', (req, res) => res.sendFile(htmlPath));

// Global error guards so transient errors don't silently crash the process
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Dainik Kobla-71 server running on 0.0.0.0:${PORT}`);
  setTimeout(() => scrapeFeeds().catch(() => {}), 3000);
  cron.schedule('*/15 * * * *', () => scrapeFeeds());
});

server.on('error', (err) => {
  console.error('HTTP Server error:', err.code || err.message, err);
  if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
    process.exit(1);
  }
});
