const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const sqlite3 = require('sqlite3').verbose();

let runScraper = async () => {};
let scraperDb = null;
let scraperHashCode = (code) =>
  crypto.createHash('sha256').update(String(code || '').trim()).digest('hex');

try {
  const scraper = require('./scraper');
  if (typeof scraper.runScraper === 'function') {
    runScraper = scraper.runScraper;
  }
  if (scraper.db) {
    scraperDb = scraper.db;
  }
  if (typeof scraper.hashCode === 'function') {
    scraperHashCode = scraper.hashCode;
  }
} catch (err) {
  console.error('Scraper load error:', err.message);
}

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || 'Murtoza@1971';

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.static('Public'));

const dbPath = process.env.SQLITE_PATH || './news.db';
const db =
  scraperDb ||
  new sqlite3.Database(dbPath, (err) => {
    if (err) console.error('SQLite connection error:', err.message);
  });

function runAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}

function getAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row);
    });
  });
}

function allAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows || []);
    });
  });
}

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
  db.run(`ALTER TABLE articles ADD COLUMN summary TEXT`, () => {});

  db.run(`
    CREATE TABLE IF NOT EXISTS reporter_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code_hash TEXT UNIQUE,
      reporter_name TEXT,
      district TEXT,
      is_active INTEGER DEFAULT 1,
      created_at TEXT
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS reporter_submissions (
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
    )
  `);
});

function getAdminPinFromReq(req) {
  const headerPin = req.headers['x-admin-pin'];
  if (headerPin) return String(headerPin).trim();
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

function requireAdmin(req, res, next) {
  const provided = getAdminPinFromReq(req);
  if (!provided || provided !== ADMIN_PIN) {
    return res.status(401).json({ error: 'অ্যাডমিন অনুমোদন ব্যর্থ হয়েছে' });
  }
  next();
}

// --- বিদ্যমান নিউজ API ---
app.get('/api/news', async (req, res) => {
  try {
    const category = req.query.category;
    let query = 'SELECT * FROM articles ORDER BY id DESC LIMIT 60';
    let params = [];

    if (category && category !== 'সব') {
      query = 'SELECT * FROM articles WHERE category = ? ORDER BY id DESC LIMIT 40';
      params = [category];
    }

    const rows = await allAsync(query, params);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/news', async (req, res) => {
  try {
    const { title, link, source, category, isBreaking, image, summary } = req.body || {};
    if (!title || !String(title).trim()) {
      return res.status(400).json({ error: 'শিরোনাম আবশ্যক' });
    }

    const result = await runAsync(
      `INSERT OR IGNORE INTO articles (title, link, source, category, pubDate, isBreaking, image, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        String(title).trim(),
        link || '#',
        source || 'দৈনিক কবলা-৭১',
        category || 'জাতীয়',
        new Date().toISOString(),
        isBreaking ? 1 : 0,
        image || '',
        summary || ''
      ]
    );
    res.json({ success: true, id: result.lastID });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/news/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { title, link, source, category, isBreaking, image, summary } = req.body || {};
    if (!title || !String(title).trim()) {
      return res.status(400).json({ error: 'শিরোনাম আবশ্যক' });
    }

    const result = await runAsync(
      `UPDATE articles
       SET title = ?, link = ?, source = ?, category = ?, isBreaking = ?, image = ?, summary = ?
       WHERE id = ?`,
      [
        String(title).trim(),
        link || '#',
        source || 'দৈনিক কবলা-৭১',
        category || 'জাতীয়',
        isBreaking ? 1 : 0,
        image || '',
        summary || '',
        id
      ]
    );
    res.json({ success: true, changes: result.changes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/news/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await runAsync(`DELETE FROM articles WHERE id = ?`, [id]);
    res.json({ success: true, changes: result.changes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- প্রতিনিধি ড্রপ বক্স API ---

// 1. প্রতিনিধি কোড যাচাই
app.post('/api/reporter/auth', async (req, res) => {
  try {
    const code = String((req.body && req.body.code) || '').trim();
    if (!code) {
      return res.status(400).json({ ok: false, error: 'প্রতিনিধি কোড দিন' });
    }

    const codeHash = scraperHashCode(code);
    const rep = await getAsync(
      `SELECT id, reporter_name, district, is_active FROM reporter_codes WHERE code_hash = ?`,
      [codeHash]
    );

    if (!rep || !rep.is_active) {
      return res.status(401).json({ ok: false, error: 'অবৈধ বা নিষ্ক্রিয় প্রতিনিধি কোড' });
    }

    res.json({
      ok: true,
      reporter: {
        id: rep.id,
        name: rep.reporter_name || '',
        district: rep.district || ''
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 2. প্রতিনিধি সংবাদ ও ছবি জমা
app.post('/api/reporter/submit', async (req, res) => {
  try {
    const body = req.body || {};
    const code = String(body.code || '').trim();
    const title = String(body.title || '').trim();
    const summary = String(body.summary || body.description || '').trim();
    const category = String(body.category || 'জাতীয়').trim();
    const images = Array.isArray(body.images) ? body.images.slice(0, 3) : [];

    if (!code) {
      return res.status(400).json({ ok: false, error: 'প্রতিনিধি কোড আবশ্যক' });
    }
    if (!title || !summary) {
      return res.status(400).json({ ok: false, error: 'শিরোনাম ও বিস্তারিত বিবরণ আবশ্যক' });
    }

    const codeHash = scraperHashCode(code);
    const rep = await getAsync(
      `SELECT id, reporter_name, district, is_active FROM reporter_codes WHERE code_hash = ?`,
      [codeHash]
    );

    if (!rep || !rep.is_active) {
      return res.status(401).json({ ok: false, error: 'অবৈধ বা নিষ্ক্রিয় প্রতিনিধি কোড' });
    }

    const reporterName = String(body.reporter_name || body.reporterName || rep.reporter_name || '').trim();
    const district = String(body.district || rep.district || '').trim();
    const createdAt = new Date().toISOString();

    const result = await runAsync(
      `INSERT INTO reporter_submissions
       (code_id, reporter_name, district, title, category, summary, images_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [rep.id, reporterName, district, title, category, summary, JSON.stringify(images), createdAt]
    );

    res.json({
      ok: true,
      id: result.lastID,
      status: 'pending',
      message: 'সংবাদ কিউতে জমা হয়েছে'
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 3. অ্যাডমিন কিউ দেখা
app.get('/api/reporter/queue', requireAdmin, async (req, res) => {
  try {
    const status = String(req.query.status || 'pending').trim();
    const rows =
      status === 'all'
        ? await allAsync(`SELECT * FROM reporter_submissions ORDER BY id DESC LIMIT 100`)
        : await allAsync(
            `SELECT * FROM reporter_submissions WHERE status = ? ORDER BY id DESC LIMIT 100`,
            [status]
          );

    const items = rows.map((r) => {
      let images = [];
      try {
        images = r.images_json ? JSON.parse(r.images_json) : [];
      } catch (_) {
        images = [];
      }
      return {
        id: r.id,
        code_id: r.code_id,
        reporter_name: r.reporter_name,
        district: r.district,
        title: r.title,
        category: r.category,
        summary: r.summary,
        images,
        status: r.status,
        created_at: r.created_at
      };
    });

    res.json({ ok: true, items });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 4. অ্যাডমিন অনুমোদন / বাতিল সিদ্ধান্ত
app.post('/api/reporter/decision', requireAdmin, async (req, res) => {
  try {
    const { id, decision } = req.body || {};
    const subId = Number(id);
    if (!subId || !['approve', 'reject'].includes(decision)) {
      return res.status(400).json({ ok: false, error: 'সঠিক id এবং decision (approve/reject) দিন' });
    }

    const sub = await getAsync(`SELECT * FROM reporter_submissions WHERE id = ?`, [subId]);
    if (!sub) {
      return res.status(404).json({ ok: false, error: 'সাবমিশন পাওয়া যায়নি' });
    }

    if (decision === 'reject') {
      await runAsync(`UPDATE reporter_submissions SET status = 'rejected' WHERE id = ?`, [subId]);
      return res.json({ ok: true, id: subId, status: 'rejected' });
    }

    let images = [];
    try {
      images = sub.images_json ? JSON.parse(sub.images_json) : [];
    } catch (_) {
      images = [];
    }
    const leadImage = Array.isArray(images) && images.length > 0 ? images[0] : '';
    const sourceLabel = sub.district
      ? `প্রতিনিধি: ${sub.reporter_name || 'সংবাদদাতা'} (${sub.district})`
      : `প্রতিনিধি: ${sub.reporter_name || 'সংবাদদাতা'}`;

    await runAsync(
      `INSERT OR IGNORE INTO articles (title, link, source, category, pubDate, isBreaking, image, summary)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      [
        sub.title,
        '#',
        sourceLabel,
        sub.category || 'জাতীয়',
        new Date().toISOString(),
        leadImage,
        sub.summary || ''
      ]
    );

    await runAsync(`UPDATE reporter_submissions SET status = 'approved' WHERE id = ?`, [subId]);
    res.json({ ok: true, id: subId, status: 'approved', published: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 5. অ্যাডমিনের জন্য প্রতিনিধি কোড তালিকা ও নতুন কোড যুক্ত করা
app.get('/api/reporter/codes', requireAdmin, async (req, res) => {
  try {
    const rows = await allAsync(
      `SELECT id, reporter_name, district, is_active, created_at FROM reporter_codes ORDER BY id DESC`
    );
    res.json({ ok: true, codes: rows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/reporter/codes', requireAdmin, async (req, res) => {
  try {
    const { code, reporter_name, district, is_active } = req.body || {};
    const cleanCode = String(code || '').trim();
    if (!cleanCode) {
      return res.status(400).json({ ok: false, error: 'কোড আবশ্যক' });
    }

    const codeHash = scraperHashCode(cleanCode);
    await runAsync(
      `INSERT INTO reporter_codes (code_hash, reporter_name, district, is_active, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(code_hash) DO UPDATE SET
         reporter_name = excluded.reporter_name,
         district = excluded.district,
         is_active = excluded.is_active`,
      [
        codeHash,
        String(reporter_name || '').trim(),
        String(district || '').trim(),
        is_active === 0 || is_active === false ? 0 : 1,
        new Date().toISOString()
      ]
    );

    res.json({ ok: true, message: 'প্রতিনিধি কোড সংরক্ষিত হয়েছে' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// --- উইজেট ও মার্কেট API ---
app.get('/api/market', async (req, res) => {
  try {
    const response = await fetch('https://stockchartbd.com/api/v1.php?endpoint=market', {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (response.ok) {
      const data = await response.json();
      const dsexVal =
        (data && (data.dsex || data.DSEX || (data.data && data.data.dsex))) || 5142.8;

      return res.json({
        ok: true,
        source: 'live-feed',
        dsex: Number(dsexVal) || 5142.8,
        stocks: [
          { name: 'DSEX', chg: '+18.45' },
          { name: 'DS30', chg: '+6.20' },
          { name: 'USD/BDT', chg: '৳119.50' }
        ]
      });
    }
  } catch (_) {}

  res.json({
    ok: true,
    source: 'server-fallback',
    dsex: 5142.8,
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
