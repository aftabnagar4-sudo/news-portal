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
    return newsMatch[1].replace(/^news-/i, '').replace(/[\[\]()\s]/g, '').trim();
  }

  if (/^https?:\/\//i.test(target)) {
    return '';
  }

  return target.replace(/^news-/i, '').replace(/[\[\]()\s]/g, '').trim();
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

function parseAnyTimestamp(raw = '', idStr = '') {
  const fromId = Number(String(idStr || '').replace(/\D+/g, ''));
  const idTs = String(idStr || '').startsWith('art-') && Number.isFinite(fromId) ? fromId : 0;

  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.max(raw, idTs);
  }
  const s = String(raw || '').trim();
  const parsed = s ? Date.parse(s) : 0;
  const dateTs = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  return Math.max(dateTs, idTs);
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

async function findArticleInAppsScript(targetId) {
  const cleanTarget = sanitizeSlugId(targetId);
  if (!cleanTarget) return null;

  const rows = await fetchAppsScriptRows(false);
  if (!rows.length) return null;

  const matched = rows.find((row, idx) => {
    const candidates = [
      row?.id,
      row?.articleId,
      row?.slug,
      extractLinkId(row?.link || row?.url || ''),
      `sheet-${idx + 1}` ] .map((v) => sanitizeSlugId(v \vert{}\vert{} '')) .filter(Boolean);  return candidates.includes(cleanTarget); });  if (!matched) return null;  const resolvedId = sanitizeSlugId(matched.id ?? cleanTarget) \vert{}\vert{} cleanTarget; return { id: resolvedId, title: String(matched.title \vert{}\vert{} 'শিরোনামহীন সংবাদ').trim(), category: String(matched.category \vert{}\vert{} 'জাতীয়').trim(), source: String(matched.source \vert{}\vert{} 'দৈনিক কবলা-৭১').trim(), summary: String(matched.content \vert{}\vert{} matched.summary \vert{}\vert{} '').trim(), image: sanitizeImageUrl(matched.image \vert{}\vert{} ''), pubDate: String(matched.pubDate \vert{}\vert{} matched.date \vert{}\vert{} '').trim(), link: `/news/${resolvedId}`,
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
  const numericId = Number(cleanId);

  if (cleanId) {
    const gasArticle = await findArticleInAppsScript(cleanId);
    if (gasArticle) {
      return { article: gasArticle, cleanId };
    }
  }

  let article = null;
  if (Number.isInteger(numericId) && numericId > 0) {
    const sub = await getAsync(
      `SELECT * FROM reporter_submissions WHERE id = ? AND status = 'approved'`,
      [numericId]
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
        ? `প্রতিনিধি: ${sub.reporter_name || 'সংবাদদাতা'} (${sub.district})` : `প্রতিনিধি: ${sub.reporter_name || 'সংবাদদাতা'}`;

      article = {
        id: sub.id,
        title: sub.title,
        category: sub.category || 'জাতীয়',
        source: sourceLabel,
        summary: sub.summary || '',
        image: sanitizeImageUrl(leadImage),
        canonicalId: String(sub.id),
        _source: 'reporter_submissions'
      };
    }
  }

  if (!article && Number.isInteger(numericId) && numericId > 0) {
    article = await getAsync(
      `SELECT * FROM articles WHERE id = ? AND (source IS NULL OR source NOT LIKE '%প্রথম আলো%')`,
      [numericId]
    );
    if (article) article._source = 'sqlite';
  }

  if (!article && cleanId) {
    article = await getAsync(
      `SELECT * FROM articles WHERE link LIKE ? AND (source IS NULL OR source NOT LIKE '%প্রথম আলো%')`,
      [`%/news/${cleanId}`]
    );
    if (article) article._source = 'sqlite';
  }

  return { article, cleanId };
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
    a { display: inline-block; padding: 10px 18px; border-radius: 8px; background: #0f2942; color: #fff; text-decoration
