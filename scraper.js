const Parser = require('rss-parser');
const cron = require('node-cron');
const sqlite3 = require('sqlite3').verbose();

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

function extractImage(item) {
  if (!item) return '';
  if (item.enclosure && item.enclosure.url) return item.enclosure.url;
  if (item.mediaContent && item.mediaContent.$ && item.mediaContent.$.url) {
    return item.mediaContent.$.url;
  }
  if (item['media:content'] && item['media:content'].$ && item['media:content'].$.url) {
    return item['media:content'].$.url;
  }
  if (item.mediaThumbnail && item.mediaThumbnail.$ && item.mediaThumbnail.$.url) {
    return item.mediaThumbnail.$.url;
  }
  if (item['media:thumbnail'] && item['media:thumbnail'].$ && item['media:thumbnail'].$.url) {
    return item['media:thumbnail'].$.url;
  }
  if (item.image && typeof item.image === 'string') return item.image;

  const html = item.contentEncoded || item['content:encoded'] || item.content || item.description || '';
  const match = String(html).match(/<img[^>]+src=["']([^"']+)["']/i);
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
});

const FEEDS = [
  { url: 'https://www.prothomalo.com/feed', source: 'প্রথম আলো', category: 'জাতীয়' },
  { url: 'https://www.thedailystar.net/frontpage/rss.xml', source: 'ডেইলি স্টার', category: 'ইংরেজি' },
  { url: 'https://www.prothomalo.com/sports/feed', source: 'প্রথম আলো', category: 'খেলাধুলা' },
  { url: 'https://www.prothomalo.com/entertainment/feed', source: 'প্রথম আলো', category: 'বিনোদন' },
  { url: 'https://www.prothomalo.com/opinion/feed', source: 'প্রথম আলো', category: 'সম্পাদকীয়' }
];

function insertArticle(article) {
  return new Promise((resolve) => {
    const title = (article.title || '').trim();
    const link = (article.link || '').trim();
    const pubDate = article.pubDate || article.isoDate || new Date().toISOString();
    const image = (article.image || '').trim();

    if (!title || !link) {
      return resolve(false);
    }

    db.run(
      `INSERT OR IGNORE INTO articles (title, link, source, category, pubDate, isBreaking, image)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
      [title, link, article.source, article.category, pubDate, image],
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

module.exports = { runScraper: scrapeFeeds };
```[span_7](start_span)[span_7](end_span)[span_8](start_span)[span_8](end_span)[span_9](start_span)[span_9](end_span)[span_10](start_span)[span_10](end_span)[span_11](start_span)[span_11](end_span)[span_12](start_span)[span_12](end_span)

### পরের করণীয়
* এই আপডেটেড `scraper.js` সেভ করে কমিট ও পুশ করুন[span_13](start_span)[span_13](end_span)[span_14](start_span)[span_14](end_span)[span_15](start_span)[span_15](end_span)[span_16](start_span)[span_16](end_span)[span_17](start_span)[span_17](end_span)[span_18](start_span)[span_18](end_span)।
* এরপর `server.js` (যেখানে `/api/news` এবং `/api/widgets` আছে) ও ফ্রন্টএন্ড HTML/JS ফাইলে আগের দেওয়া কোডগুলো বসিয়ে Render-এ নতুন ডিপ্লয় দিন।

কোনো ফিডের URL থেকে ছবি না এলে বা ফ্রন্টএন্ড ফাইলের কোড দেখাতে চাইলে শেয়ার করুন, আমি সাথে সাথে ঠিক করে দিচ্ছি।
