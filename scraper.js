const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

let scraperDb = null;
let scraperHashCode = (code) =>
  crypto.createHash('sha256').update(String(code || '').trim()).digest('hex');

try {
  const scraper = require('./scraper');
  if (scraper && scraper.db) {
    scraperDb = scraper.db;
  }
  if (scraper && typeof scraper.hashCode === 'function') {
    scraperHashCode = scraper.hashCode;
  }
} catch (err) {
  console.error('Scraper load error:', err.message);
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || 'Murtoza@1971';
const APPS_SCRIPT_WEB_APP_URL =
  process.env.APPS_SCRIPT_WEB_APP_URL ||
  'https://script.google.com/macros/s/AKfycbz-DncGDJ9ApGaeatmEUx0secictOYJ6Z1VKz51NzTDNpWmBG2bfzEjhzYL0bU4kzzQ/exec';

let gasCache = { items: [], expiresAt: 0 };

app.use(cors());
app.use(express.json({ limit: '25mb' }));

function setNoCache(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

const publicDir = fs.existsSync(path.join(__dirname, 'Public'))
  ? path.join(__dirname, 'Public')
  : path.join(__dirname, 'public');

app.use(
  express.static(publicDir, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) {
        setNoCache(res);
      }
    }
  })
);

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

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeImageUrl(raw = '') {
  const s = String(raw || '').trim();
  const mdMatch = s.match(/\]\((https?:\/\/[^\s)]+)\)/i);
  const clean = mdMatch ? mdMatch[1] : s.replace(/[\[\]()]/g, '').trim();
  return clean;
}

function sanitizeSlugId(raw = '') {
  const decoded = decodeURIComponent(String(raw || '')).trim();
  if (!decoded) return '';

  const mdMatch = decoded.match(/\]\((https?:\/\/[^\s)]+)\)/i);
  const target = mdMatch ? mdMatch[1] : decoded;

  const newsMatch = target.match(/\/news\/([^/?#]+)/i);
  if (newsMatch) {
    return newsMatch[1].replace(/[\[\]()\s]/g, '').trim();
  }

  if (/^https?:\/\//i.test(target)) {
    return '';
  }

  return target.replace(/[\[\]()\s]/g, '').trim();
}

function extractLinkId(link = '') {
  const s = String(link || '').trim();
  if (!s) return '';
  const newsMatch = s.match(/\/news\/([^/?#]+)/i);
  if (newsMatch) return sanitizeSlugId(newsMatch[1]);
  const idParam = s.match(/[?&](?:id|articleId|slug)=([^&#]+)/i);
  if (idParam) return sanitizeSlugId(idParam[1]);
  return '';
}

function getBaseUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .split(',')[0]
    .trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

async function fetchAppsScriptRows(forceRefresh = false) {
  if (!APPS_SCRIPT_WEB_APP_URL) return [];
  const now = Date.now();
  if (!forceRefresh && gasCache.expiresAt > now && gasCache.items.length) {
    return gasCache.items;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`${APPS_SCRIPT_WEB_APP_URL}?t=${now}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    });
    clearTimeout(timeout);

    if (!res.ok) return gasCache.items || [];
    const data = await res.json();
    const rows = Array.isArray(data)
      ? data
      : Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.articles)
      ? data.articles
      : [];
    gasCache = { items: rows, expiresAt: now + 30 * 1000 };
    return rows;
  } catch (_) {
    return gasCache.items || [];
  }
}

function buildGasId(row, idx) {
  const raw = sanitizeSlugId(
    row?.id ?? row?.articleId ?? row?.slug ?? extractLinkId(row?.link || row?.url || '')
  );
  if (raw) {
    return raw.startsWith('gas-') ? raw : `gas-${raw}`;
  }
  return `gas-row-${idx + 1}`;
}

async function findArticleInAppsScript(targetId) {
  const cleanTarget = sanitizeSlugId(targetId);
  if (!cleanTarget) return null;

  const rows = await fetchAppsScriptRows(false);
  if (!rows.length) return null;

  const normalizedTarget = cleanTarget.startsWith('gas-') ? cleanTarget : `gas-${cleanTarget}`;

  const matched = rows.find((row, idx) => {
    const builtId = buildGasId(row, idx);
    const rawCandidates = [
      row?.id,
      row?.articleId,
      row?.slug,
      extractLinkId(row?.link || row?.url || '')
    ]
      .map((v) => sanitizeSlugId(v || ''))
      .filter(Boolean);

    return (
      builtId === cleanTarget ||
      builtId === normalizedTarget ||
      rawCandidates.includes(cleanTarget)
    );
  });

  if (!matched) return null;

  const matchedIdx = rows.indexOf(matched);
  const resolvedId = buildGasId(matched, matchedIdx >= 0 ? matchedIdx : 0);

  return {
    id: resolvedId,
    title: String(matched.title || 'শিরোনামহীন সংবাদ').trim(),
    category: String(matched.category || 'জাতীয়').trim(),
    source: String(matched.source || 'দৈনিক কবলা-৭১').trim(),
    summary: String(matched.content || matched.summary || '').trim(),
    image: sanitizeImageUrl(matched.image || ''),
    pubDate: String(matched.pubDate || matched.date || '').trim(),
    link: `/news/${resolvedId}`,
    canonicalId: resolvedId,
    _source: 'gas'
  };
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

async function resolveArticleById(rawId) {
  const cleanId = sanitizeSlugId(rawId);
  if (!cleanId) return { article: null, cleanId: '' };

  if (cleanId.startsWith('gas-')) {
    const gasArticle = await findArticleInAppsScript(cleanId);
    return { article: gasArticle, cleanId };
  }

  if (cleanId.startsWith('rep-')) {
    const subId = Number(cleanId.replace(/^rep-/i, ''));
    if (Number.isInteger(subId) && subId > 0) {
      const sub = await getAsync(
        `SELECT * FROM reporter_submissions WHERE id = ? AND status = 'approved'`,
        [subId]
      );
      if (sub) {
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

        return {
          article: {
            id: `rep-${sub.id}`,
            title: sub.title,
            category: sub.category || 'জাতীয়',
            source: sourceLabel,
            summary: sub.summary || '',
            image: sanitizeImageUrl(leadImage),
            canonicalId: `rep-${sub.id}`,
            _source: 'reporter_submissions'
          },
          cleanId
        };
      }
    }
    return { article: null, cleanId };
  }

  const numericId = Number(cleanId.replace(/^db-/i, ''));
  if (Number.isInteger(numericId) && numericId > 0) {
    const row = await getAsync(
      `SELECT * FROM articles WHERE id = ? AND (source IS NULL OR source NOT LIKE '%প্রথম আলো%')`,
      [numericId]
    );
    if (row) {
      return {
        article: { ...row, canonicalId: `db-${row.id}`, _source: 'sqlite' },
        cleanId
      };
    }
  }

  const byLink = await getAsync(
    `SELECT * FROM articles WHERE link LIKE ? AND (source IS NULL OR source NOT LIKE '%প্রথম আলো%')`,
    [`%/news/${cleanId}`]
  );
  if (byLink) {
    return {
      article: { ...byLink, canonicalId: `db-${byLink.id}`, _source: 'sqlite' },
      cleanId
    };
  }

  const gasFallback = await findArticleInAppsScript(cleanId);
  if (gasFallback) {
    return { article: gasFallback, cleanId };
  }

  return { article: null, cleanId };
}

async function renderArticlePage(req, res, rawId) {
  setNoCache(res);
  const baseUrl = getBaseUrl(req);
  const { article, cleanId } = await resolveArticleById(rawId);

  if (!article) {
    res.set('X-Article-Source', 'not-found');
    return res.status(404).send(`<!doctype html>
<html lang="bn">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>সংবাদ পাওয়া যায়নি — দৈনিক কবলা-৭১</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; background: #f4f6f9; color: #111827; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 16px; }
    .box { max-width: 480px; width: 100%; background: #fff; padding: 28px; border-radius: 12px; box-shadow: 0 2px 12px rgba(0,0,0,0.08); text-align: center; }
    h1 { margin: 0 0 10px; font-size: 22px; color: #0f2942; }
    p { margin: 0 0 20px; color: #4b5563; line-height: 1.6; }
    a { display: inline-block; padding: 10px 18px; border-radius: 8px; background: #0f2942; color: #fff; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <div class="box">
    <h1>সংবাদ পাওয়া যায়নি</h1>
    <p>অনুরোধ করা খবরের লিংকটি (${escapeHtml(cleanId)}) ডাটাবেসে পাওয়া যায়নি বা মুছে ফেলা হয়েছে।</p>
    <a href="/">হোমপেজে ফিরে যান</a>
  </div>
</body>
</html>`);
  }

  const articleSlug = encodeURIComponent(
    sanitizeSlugId(article.canonicalId || article.id || cleanId) || cleanId
  );
  const title = escapeHtml(article.title || 'দৈনিক কবলা-৭১');
  const summaryText = (article.summary || article.title || '').replace(/\s+/g, ' ').trim();
  const description = escapeHtml(summaryText.slice(0, 220));
  const canonicalUrl = `${baseUrl}/news/${articleSlug}`;
  const rawImage = sanitizeImageUrl(article.image || '');
  const ogImage = rawImage.startsWith('data:')
    ? `${baseUrl}/logo.png`
    : rawImage.startsWith('http')
      ? rawImage
      : rawImage
        ? `${baseUrl}${rawImage.startsWith('/') ? '' : '/'}${rawImage}`
        : `${baseUrl}/logo.png`;
  const imgSrc = rawImage.startsWith('data:') || rawImage.startsWith('http')
    ? rawImage
    : rawImage
      ? `${baseUrl}${rawImage.startsWith('/') ? '' : '/'}${rawImage}`
      : '';

  const html = `<!doctype html>
<html lang="bn">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} — দৈনিক কবলা-৭১</title>
  <meta name="description" content="${description}" />
  <meta property="og:type" content="article" />
  <meta property="og:site_name" content="দৈনিক কবলা-৭১" />
  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${description}" />
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />
  <meta property="og:image" content="${escapeHtml(ogImage)}" />
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; background: #f4f6f9; color: #111827; }
    .topbar { background: #0f2942; color: #fff; padding: 14px 16px; display: flex; justify-content: space-between; align-items: center; }
    .topbar a { color: #fff; text-decoration: none; font-weight: 600; }
    .container { max-width: 780px; margin: 18px auto; background: #fff; padding: 18px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.06); }
    .meta { color: #4b5563; font-size: 14px; margin-bottom: 12px; }
    .lead-img { width: 100%; max-height: 440px; object-fit: cover; border-radius: 8px; margin-bottom: 16px; }
    .summary { font-size: 18px; line-height: 1.75; white-space: pre-line; }
    .actions { margin-top: 20px; display: flex; gap: 10px; flex-wrap: wrap; }
    .btn { display: inline-block; padding: 10px 14px; border-radius: 8px; text-decoration: none; font-weight: 600; background: #0f2942; color: #fff; border: none; cursor: pointer; font-size: 15px; }
    .btn.secondary { background: #e5e7eb; color: #111827; }
  </style>
</head>
<body>
  <header class="topbar">
    <a href="/">দৈনিক কবলা-৭১</a>
    <a href="/">সব সংবাদ</a>
  </header>
  <main class="container">
    <h1>${title}</h1>
    <div class="meta">${escapeHtml(article.category || 'সংবাদ')} • ${escapeHtml(article.source || 'দৈনিক কবলা-৭১')}</div>
    ${imgSrc ? `<img class="lead-img" src="${escapeHtml(imgSrc)}" alt="${title}" />` : ''}
    <div class="summary">${escapeHtml(article.summary || '')}</div>
    <div class="actions">
      <a class="btn" href="/">হোমপেজে যান</a>
      <button class="btn secondary" type="button" onclick="copyArticleLink(this)">লিংক কপি করুন</button>
      <button class="btn secondary" type="button" onclick="location.reload()">↻ রিফ্রেশ</button>
    </div>
  </main>
  <script>
    function copyArticleLink(btn) {
      const url = ${JSON.stringify(canonicalUrl)};
      navigator.clipboard.writeText(url).then(() => {
        const old = btn.textContent;
        btn.textContent = 'কপি হয়েছে ✓';
        setTimeout(() => btn.textContent = old, 2000);
      }).catch(() => prompt('লিংকটি কপি করুন:', url));
    }
  </script>
</body>
</html>`;

  res.set('X-Article-Source', article._source || 'gas');
  res.status(200).send(html);
}

app.get('/news/:id', async (req, res) => {
  try {
    await renderArticlePage(req, res, req.params.id);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.get('/api/news', async (req, res) => {
  try {
    setNoCache(res);
    const category = req.query.category;
    const gasRows = await fetchAppsScriptRows(false);

    if (gasRows.length) {
      const normalized = gasRows
        .map((row, idx) => {
          const id = buildGasId(row, idx);
          return {
            id,
            title: String(row?.title || 'শিরোনামহীন সংবাদ').trim(),
            link: `/news/${id}`,
            source: String(row?.source || 'দৈনিক কবলা-৭১').trim(),
            category: String(row?.category || 'জাতীয়').trim(),
            pubDate: String(row?.pubDate || row?.date || '').trim(),
            isBreaking: 0,
            image: sanitizeImageUrl(row?.image || ''),
            summary: String(row?.content || row?.summary || '').trim()
          };
        })
        .filter((item) => item.title && (!category || category === 'সব' || item.category === category));

      return res.json(normalized.slice(0, 60));
    }

    let query =
      "SELECT * FROM articles WHERE (source IS NULL OR source NOT LIKE '%প্রথম আলো%') ORDER BY id DESC LIMIT 60";
    let params = [];

    if (category && category !== 'সব') {
      query =
        "SELECT * FROM articles WHERE category = ? AND (source IS NULL OR source NOT LIKE '%প্রথম আলো%') ORDER BY id DESC LIMIT 40";
      params = [category];
    }

    const rows = await allAsync(query, params);
    const mapped = rows.map((r) => ({
      ...r,
      id: `db-${r.id}`,
      link: `/news/db-${r.id}`
    }));
    res.json(mapped);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/news/:id', async (req, res) => {
  try {
    setNoCache(res);
    const { article } = await resolveArticleById(req.params.id);
    if (!article) {
      return res.status(404).json({ error: 'সংবাদ পাওয়া যায়নি' });
    }
    res.json(article);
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

    const cleanTitle = String(title).trim();
    const cleanImage = sanitizeImageUrl(image || '');
    const insertRes = await runAsync(
      `INSERT OR IGNORE INTO articles (title, link, source, category, pubDate, isBreaking, image, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        cleanTitle,
        link || '#',
        source || 'দৈনিক কবলা-৭১',
        category || 'জাতীয়',
        new Date().toISOString(),
        isBreaking ? 1 : 0,
        cleanImage,
        summary || ''
      ]
    );

    let articleId = insertRes.lastID || null;
    if (!articleId) {
      const existing = await getAsync(`SELECT id FROM articles WHERE title = ?`, [cleanTitle]);
      articleId = existing ? existing.id : null;
    }

    if (articleId && (!link || link === '#')) {
      await runAsync(`UPDATE articles SET link = ? WHERE id = ?`, [`/news/db-${articleId}`, articleId]);
    }
    res.json({ success: true, id: articleId ? `db-${articleId}` : null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/news/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(String(req.params.id || '').replace(/^db-/i, ''));
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'অবৈধ সংবাদ ID' });
    }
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
        link || `/news/db-${id}`,
        source || 'দৈনিক কবলা-৭১',
        category || 'জাতীয়',
        isBreaking ? 1 : 0,
        sanitizeImageUrl(image || ''),
        summary || '',
        id
      ]
    );
    if (result.changes === 0) {
      return res.status(404).json({ error: 'সংবাদ পাওয়া যায়নি' });
    }
    res.json({ success: true, changes: result.changes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/news/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(String(req.params.id || '').replace(/^db-/i, ''));
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'অবৈধ সংবাদ ID' });
    }
    const result = await runAsync(`DELETE FROM articles WHERE id = ?`, [id]);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'সংবাদ পাওয়া যায়নি' });
    }
    res.json({ success: true, changes: result.changes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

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
    const leadImage = Array.isArray(images) && images.length > 0 ? sanitizeImageUrl(images[0]) : '';
    const sourceLabel = sub.district
      ? `প্রতিনিধি: ${sub.reporter_name || 'সংবাদদাতা'} (${sub.district})`
      : `প্রতিনিধি: ${sub.reporter_name || 'সংবাদদাতা'}`;

    const insertRes = await runAsync(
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

    let articleId = insertRes.lastID || null;
    if (!articleId) {
      const existing = await getAsync(`SELECT id FROM articles WHERE title = ?`, [sub.title]);
      articleId = existing ? existing.id : null;
    }

    if (articleId) {
      await runAsync(
        `UPDATE articles
         SET link = CASE WHEN link IS NULL OR link = '' OR link = '#' THEN ? ELSE link END
         WHERE id = ?`,
        [`/news/db-${articleId}`, articleId]
      );
    }

    await runAsync(`UPDATE reporter_submissions SET status = 'approved' WHERE id = ?`, [subId]);
    res.json({
      ok: true,
      id: subId,
      articleId: articleId ? `db-${articleId}` : null,
      url: articleId ? `/news/db-${articleId}` : null,
      status: 'approved',
      published: true
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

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

app.get('/api/market', async (req, res) => {
  try {
    setNoCache(res);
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
  setNoCache(res);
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

app.get('*', (req, res) => {
  setNoCache(res);
  const indexPath = path.join(publicDir, 'index.html');
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  return res.status(404).send('index.html পাওয়া যায়নি');
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});

server.on('error', (err) => {
  console.error('HTTP Server error:', err.code || err.message, err);
  if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
    process.exit(1);
  }
});
