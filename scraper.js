const Parser = require('rss-parser');
const cron = require('node-cron');
const sqlite3 = require('sqlite3').verbose();
const http = require('http');

const parser = new Parser({
  timeout: 15000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (compatible; DainikKobla71Bot/1.0; +https://render.com)'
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

db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT UNIQUE,
      link TEXT,
      source TEXT,
      category TEXT,
      pubDate TEXT,
      isBreaking INTEGER DEFAULT 0
    )
  `, (err) => {
    if (err) {
      console.error('Error creating articles table:', err.message);
    }
  });
});

const FEEDS = [
  { url: 'https://www.prothomalo.com/feed', source: 'প্রথম আলো', category: 'জাতীয়' },
  { url: 'https://www.thedailystar.net/frontpage/rss.xml', source: 'ডেইলি স্টার', category: 'ইংরেজি' }
];

function insertArticle(article) {
  return new Promise((resolve) => {
    const title = (article.title || '').trim();
    const link = (article.link || '').trim();
    const pubDate = article.pubDate || article.isoDate || new Date().toISOString();

    if (!title || !link) {
      return resolve(false);
    }

    db.run(
      `INSERT OR IGNORE INTO articles (title, link, source, category, pubDate, isBreaking)
       VALUES (?, ?, ?, ?, ?, 0)`,
      [title, link, article.source, article.category, pubDate],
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
          pubDate: item.pubDate || item.isoDate
        });
        if (inserted) addedCount++;
      }

      console.log(`Scraped ${feedInfo.source}: ${addedCount} new items added.`);
    } catch (err) {
      console.error(`Failed to scrape ${feedInfo.source} (${feedInfo.url}):`, err.message);
    }
  }
}

scrapeFeeds();

cron.schedule('*/15 * * * *', () => {
  scrapeFeeds();
});

const port = process.env.PORT || 10000;
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({
    status: 'ok',
    service: 'dainik-kobla-71-scraper',
    timestamp: new Date().toISOString()
  }));
});

server.listen(port, () => {
  console.log(`Scraper health server listening on port ${port}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}. Closing resources...`);
  server.close(() => {
    db.close((err) => {
      if (err) {
        console.error('Error closing database:', err.message);
      }
      process.exit(0);
    });
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
