const Parser = require('rss-parser');
const cron = require('node-cron');
const sqlite3 = require('sqlite3').verbose();

const parser = new Parser();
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
      isBreaking INTEGER DEFAULT 0
    )
  `);
});

const FEEDS = [
  { url: 'https://www.prothomalo.com/feed', source: 'প্রথম আলো', category: 'জাতীয়' },
  { url: 'https://www.thedailystar.net/frontpage/rss.xml', source: 'ডেইলি স্টার', category: 'আন্তর্জাতিক' },
  { url: 'https://feeds.bbci.co.uk/bengali/rss.xml', source: 'বিবিসি বাংলা', category: 'বিশ্ব' }
];

async function runScraper() {
  for
