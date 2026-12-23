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
  return crypto
    .createHash('sha256')
    .update(String(code || '').trim())
    .digest('hex');
}

function extractImage(item) {
  if (!item) return '';
  if (item.enclosure && item.enclosure.url) return String(item.enclosure.url);
  if (item.mediaContent && item.mediaContent.$ && item.mediaContent.$.url) {
    return String(item.mediaContent.$.url);
  }
  if (item['media:content'] && item['media:content'].$ && item['media:content'].$.url) {
    return String(item['media:content'].$.url);
  }
  if (item.mediaThumbnail && item.mediaThumbnail.$ && item.mediaThumbnail.$.url) {
    return String(item.mediaThumbnail.$.url);
  }
  if (item['media:thumbnail'] && item['media:thumbnail'].$ && item['media:thumbnail'].$.url) {
    return String(item['media:thumbnail'].$.url);
  }
  if (item.image && typeof item.image === 'string') return item.image;

  const html =
    (typeof item.contentEncoded === 'string' ? item.contentEncoded : '') ||
    (typeof item['content:encoded'] === 'string' ? item['content:encoded'] : '') ||
    (typeof item.content === 'string' ? item.content : '') ||
    (typeof item.description === 'string' ? item.description : '');

  const match = html.match(/<img[^>]+src=["']([^"']+)["']/i);
  return match ? match[1] : '';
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
      isBreaking INTEGER DEFAULT 0,
      image TEXT
    )`,
    (err) => {
      if (err) {
        console.error('Error creating articles table:', err.message);
      } else {
        db.run(`ALTER TABLE articles ADD COLUMN image TEXT`, () => {});
      }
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
    )`,
    (err) => {
      if (err) {
        console.error('Error creating reporter_codes table:', err.message);
      }
    }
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
    )`,
    (err) => {
      if (err) {
        console.error('Error creating reporter_submissions table:', err.message);
      }
    }
  );
});

const FEEDS = [
  { url: 'https://www.prothomalo.com/feed', source: 'প্রথম আলো', category: 'জাতীয়' },
  { url: 'https://www.thedailystar.net/frontpage/rss.xml', source: 'ডেইলি স্টার', category: 'ইংরেজি' },
  { url: 'https://www.prothomalo.com/sports/feed', source: 'প্রথম আলো', category: 'খেলাধুলা' },
  { url: 'https://www.prothomalo.com/entertainment/feed', source: 'প্রথম আলো', category: 'বিনোদন' },
  { url: 'https://www.prothomalo.com/opinion/feed', source: 'প্রথম আলো', category: 'সম্পাদকীয়' }
];

function insertArticle(article) {
  return new Promise((resolve) => {
    const rawTitle = typeof article.title === 'string' ? article.title : (article.title && article.title._) || '';
    const rawLink = typeof article.link === 'string' ? article.link : '';
    const title = String(rawTitle).trim();
    const link = String(rawLink).trim();
    const pubDate = article.pubDate || article.isoDate || new Date().toISOString();
    const isBreaking = article.isBreaking ? 1 : 0;
    const image = String(article.image || '').trim();

    if (!title || !link) {
      return resolve(false);
    }

    db.run(
      `INSERT OR IGNORE INTO articles (title, link, source, category, pubDate, isBreaking, image)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [title, link, article.source, article.category, pubDate, isBreaking, image],
      function (err) {
        if (err) {
          console.error(`Insert error (${article.source}):`, err.message);
          return resolve(false);
        }
        resolve(this.changes > 0);
      }
    );
  });
}

async function scrapeFeeds() {
  console.log(`[${new Date().toISOString()}] Starting RSS scrape...`);

  for (const feedInfo of FEEDS) {
    try {
      const feed = await parser.parseURL(feedInfo.url);
      const items = Array.isArray(feed.items) ? feed.items : [];
      let addedCount = 0;

      for (const item of items) {
        const inserted = await insertArticle({
          title: item.title,
          link: item.link,
          source: feedInfo.source,
          category: feedInfo.category,
          pubDate: item.pubDate || item.isoDate,
          image: extractImage(item)
        });
        if (inserted) addedCount++;
      }

      console.log(`Scraped ${feedInfo.source} (${feedInfo.category}): ${addedCount} new items added.`);
    } catch (err) {
      console.error(`Failed to scrape ${feedInfo.source} (${feedInfo.url}):`, err.message);
    }
  }
}

setTimeout(() => {
  scrapeFeeds().catch((err) => console.error('Initial scrape error:', err.message));
}, 3000);

cron.schedule('*/15 * * * *', () => {
  scrapeFeeds();
});

function shutdown(signal) {
  console.log(`Received ${signal}. Closing database...`);
  db.close((err) => {
    if (err) {
      console.error('Error closing database:', err.message);
    }
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = {
  db,
  hashCode,
  insertArticle,
  runScraper: scrapeFeeds
};
