const Parser = require('rss-parser');
const cron = require('node-cron');
const sqlite3 = require('sqlite3').verbose();
const crypto = require('crypto');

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

const dbPath = process.env.SQLITE_PATH || './news.db';
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('SQLite connection error:', err.message);
  } else {
    console.log('Connected to SQLite database at:', dbPath);
  }
});

function hashCode(code) {
  return crypto.createHash('sha256').update(String(code || '').trim()).digest('hex');
}

function sanitizeUrl(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) return '';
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
      title TEXT UNIQUE,
      link TEXT,
      source TEXT,
      category TEXT,
      pubDate TEXT,
      pub_ts INTEGER DEFAULT 0,
      updated_ts INTEGER DEFAULT 0,
      isBreaking INTEGER DEFAULT 0,
      image TEXT,
      created_at TEXT,
      updated_at TEXT
    )`,
    (err) => {
      if (err) {
        console.error('Error creating articles table:', err.message);
        return;
      }
      ensureColumn('articles', 'image TEXT');
      ensureColumn('articles', 'pub_ts INTEGER DEFAULT 0');
      ensureColumn('articles', 'updated_ts INTEGER DEFAULT 0');
      ensureColumn('articles', 'created_at TEXT');
      ensureColumn('articles', 'updated_at TEXT');
      db.run(`UPDATE articles SET pub_ts = id * 1000 WHERE pub_ts IS NULL OR pub_ts = 0`);
      db.run(`UPDATE articles SET updated_ts = pub_ts WHERE updated_ts IS NULL OR updated_ts = 0`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_articles_newest ON articles (updated_ts DESC, pub_ts DESC, id DESC)`);
    }
  );

  db.run(
    `CREATE TABLE IF NOT EXISTS reporter_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code_hash TEXT UNIQUE,
      reporter_name TEXT,
      district TEXT,
      is_active INTEGER DEFAULT 1,
      created_at TEXT
    )`
  );

  db.run(
    `CREATE TABLE IF NOT EXISTS reporter_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code_id INTEGER,
      reporter_name TEXT,
      district TEXT,
      title TEXT,
      category TEXT,
      summary TEXT,
      images_json TEXT,
      status TEXT DEFAULT 'pending',
      created_at TEXT
    )`
  );
});

const FEEDS = [
  { url: 'https://www.prothomalo.com/feed', source: 'প্রথম আলো', category: 'জাতীয়' },
  { url: 'https://www.thedailystar.net/frontpage/rss.xml', source: 'ডেইলি স্টার', category: 'ইংরেজি' },
  { url: 'https://www.prothomalo.com/sports/feed', source: 'প্রথম আলো', category: 'খেলাধুলা' },
  { url: 'https://www.prothomalo.com/entertainment/feed', source: 'প্রথম আলো', category: 'বিনোদন' },
  { url: 'https://www.prothomalo.com/opinion/feed', source: 'প্রথম আলো', category: 'সম্পাদকীয়' }
];

function insertArticle(article, itemIndex = 0) {
  return new Promise((resolve) => {
    const rawTitle = typeof article.title === 'string' ? article.title : (article.title && article.title._) || '';
    const title = String(rawTitle).replace(/\s+/g, ' ').trim();
    const link = sanitizeUrl(typeof article.link === 'string' ? article.link : '');
    const isBreaking = article.isBreaking ? 1 : 0;
    const image = sanitizeUrl(article.image);
    if (!title || !link) return resolve({ inserted: false, updated: false });

    const nowMs = Date.now() - itemIndex * 1000;
    const pubMs = parsePubTimestamp(article.pubDate || article.isoDate, nowMs);
    const pubDateIso = new Date(pubMs).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    const bumpUpdatedTs = article.forceTop === true ? nowMs : pubMs;

    db.run(
      `INSERT INTO articles (
        title, link, source, category, pubDate, pub_ts, updated_ts, isBreaking, image, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(title) DO UPDATE SET
        link = excluded.link,
        source = excluded.source,
        category = excluded.category,
        pubDate = CASE WHEN excluded.pub_ts > articles.pub_ts THEN excluded.pubDate ELSE articles.pubDate END,
        pub_ts = CASE WHEN excluded.pub_ts > articles.pub_ts THEN excluded.pub_ts ELSE articles.pub_ts END,
        image = CASE WHEN excluded.image != '' THEN excluded.image ELSE articles.image END,
        updated_ts = CASE
          WHEN excluded.updated_ts > articles.updated_ts
            OR excluded.pub_ts > articles.pub_ts
            OR (excluded.image != '' AND excluded.image != COALESCE(articles.image, ''))
          THEN MAX(excluded.updated_ts, articles.updated_ts + 1)
          ELSE articles.updated_ts
        END,
        updated_at = CASE
          WHEN excluded.updated_ts > articles.updated_ts
            OR excluded.pub_ts > articles.pub_ts
            OR (excluded.image != '' AND excluded.image != COALESCE(articles.image, ''))
          THEN excluded.updated_at
          ELSE articles.updated_at
        END`,
      [title, link, article.source, article.category, pubDateIso, pubMs, bumpUpdatedTs, isBreaking, image, nowIso, nowIso],
      function (err) {
        if (err) {
          console.error(`Insert/update error (${article.source}):`, err.message);
          return resolve({ inserted: false, updated: false });
        }
        resolve({ inserted: this.changes > 0, updated: this.changes > 0 });
      }
    );
  });
}

function touchArticleToTop(title) {
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();
  if (!cleanTitle) return Promise.resolve(false);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  return new Promise((resolve) => {
    db.run(
      `UPDATE articles
       SET updated_ts = ?, updated_at = ?
       WHERE title = ?`,
      [nowMs, nowIso, cleanTitle],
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
  console.log(`[${new Date().toISOString()}] Starting RSS scrape...`);
  try {
    for (const feedInfo of FEEDS) {
      try {
        const feed = await parser.parseURL(feedInfo.url);
        const items = Array.isArray(feed.items) ? feed.items : [];
        let touched = 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const res = await insertArticle(
            {
              title: item.title,
              link: item.link,
              source: feedInfo.source,
              category: feedInfo.category,
              pubDate: item.pubDate || item.isoDate,
              image: extractImage(item)
            },
            i
          );
          if (res.inserted || res.updated) touched++;
        }
        console.log(`Scraped ${feedInfo.source} (${feedInfo.category}): ${touched} items.`);
      } catch (err) {
        console.error(`Failed to scrape ${feedInfo.source}:`, err.message);
      }
    }
  } finally {
    isScraping = false;
  }
}

function getLatestArticles(limit = 50, category = '') {
  return new Promise((resolve, reject) => {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
    const params = [];
    let sql = `SELECT * FROM articles`;
    if (category && category !== 'সব') {
      sql += ` WHERE category = ?`;
      params.push(category);
    }
    sql += ` ORDER BY updated_ts DESC, pub_ts DESC, id DESC LIMIT ?`;
    params.push(safeLimit);
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows || []);
    });
  });
}

const initialTimer = setTimeout(() => {
  scrapeFeeds().catch((err) => console.error('Initial scrape error:', err.message));
}, 3000);

const cronTask = cron.schedule('*/15 * * * *', () => {
  scrapeFeeds().catch((err) => console.error('Cron scrape error:', err.message));
});

function shutdown(signal) {
  console.log(`Received ${signal}. Closing database...`);
  clearTimeout(initialTimer);
  if (cronTask && typeof cronTask.stop === 'function') cronTask.stop();
  db.close(() => process.exit(0));
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = {
  db,
  hashCode,
  insertArticle,
  touchArticleToTop,
  getLatestArticles,
  runScraper: scrapeFeeds
};
