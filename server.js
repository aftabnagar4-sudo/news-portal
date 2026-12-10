let runScraper = async () => {};
try {
  const scraper = require('./scraper');
  if (typeof scraper.runScraper === 'function') {
    runScraper = scraper.runScraper;
  }
} catch (err) {
  console.error('Scraper load error:', err.message);
}

const express = require('express');
const cors = require('cors');
const sqlite3 = require('sqlite3').verbose();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static('Public'));

const db = new sqlite3.Database('./news.db');

db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT UNIQUE,
      link TEXT,
      source TEXT,
      category TEXT,
      pubDate TEXT,
      isBreaking INTEGER DEFAULT 0,
      image TEXT,
      summary TEXT
    )
  `);
});

app.get('/api/news', (req, res) => {
  const category = req.query.category;
  let query = 'SELECT * FROM articles ORDER BY id DESC LIMIT 60';
  let params = [];

  if (category && category !== 'সব') {
    query = 'SELECT * FROM articles WHERE category = ? ORDER BY id DESC LIMIT 40';
    params = [category];
  }

  db.all(query, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

app.post('/api/news', (req, res) => {
  const { title, link, source, category, isBreaking, image, summary } = req.body;
  if (!title) return res.status(400).json({ error: 'শিরোনাম আবশ্যক' });

  db.run(
    `INSERT OR IGNORE INTO articles (title, link, source, category, pubDate, isBreaking, image, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      title.trim(),
      link || '#',
      source || 'দৈনিক কবলা-৭১',
      category || 'জাতীয়',
      new Date().toISOString(),
      isBreaking ? 1 : 0,
      image || '',
      summary || ''
    ],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true, id: this.lastID });
    }
  );
});

app.put('/api/news/:id', (req, res) => {
  const { id } = req.params;
  const { title, link, source, category, isBreaking, image, summary } = req.body;
  if (!title) return res.status(400).json({ error: 'শিরোনাম আবশ্যক' });

  db.run(
    `UPDATE articles SET title = ?, link = ?, source = ?, category = ?, isBreaking = ?, image = ?, summary = ? WHERE id = ?`,
    [
      title.trim(),
      link || '#',
      source || 'দৈনিক কবলা-৭১',
      category || 'জাতীয়',
      isBreaking ? 1 : 0,
      image || '',
      summary || '',
      id
    ],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true, changes: this.changes });
    }
  );
});

app.delete('/api/news/:id', (req, res) => {
  const { id } = req.params;
  db.run(`DELETE FROM articles WHERE id = ?`, [id], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true, changes: this.changes });
  });
});

app.get('/api/market', async (req, res) => {
  try {
    const response = await fetch('https://stockchartbd.com/api/v1.php?endpoint=market', {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (response.ok) {
      const data = await response.json();
      const dsexVal =
        (data && (data.dsex || data.DSEX || (data.data && data.data.dsex))) ||
        5142.80;

      return res.json({
        ok: true,
        source: 'live-feed',
        dsex: Number(dsexVal) || 5142.80,
        stocks: [
          { name: 'DSEX', chg: '+18.45' },
          { name: 'DS30', chg: '+6.20' },
          { name: 'USD/BDT', chg: '৳119.50' }
        ]
      });
    }
  } catch (err) {
    // লাইভ ফিড না পেলে ফলব্যাক রেসপন্স যাবে
  }

  res.json({
    ok: true,
    source: 'server-fallback',
    dsex: 5142.80,
    stocks: [
      { name: 'DSEX', chg: '+18.45' },
      { name: 'DS30', chg: '+6.20' },
      { name: 'USD/BDT', chg: '৳119.50' }
    ]
  });
});

app.get('/api/widgets', (req, res) => {
  res.json({
    panjika: 'অগ্রহায়ণ ২৬, ১৪৩৩ বঙ্গাব্দ | সূর্যোদয়: ভোর ৬:৩১, সূর্যাস্ত: সন্ধ্যা ৫:১২',
    stock: [
      { name: 'DSEX', value: '5,142.80', change: '+18.45' },
      { name: 'DS30', value: '1,894.12', change: '+6.20' },
      { name: 'USD/BDT', value: '৳119.50', change: '0.00' }
    ],
    horoscope: 'মেষ: কর্মক্ষেত্রে নতুন সুযোগ। বৃষ: আর্থিক বিষয়ে সতর্ক থাকুন। মিথুন: পুরনো বন্ধুর সাথে দেখা হতে পারে।'
  });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
