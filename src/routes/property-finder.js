const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const PDFDocument = require('pdfkit');
const cheerio = require('cheerio');
const { getDb } = require('../database');
const { scrapeProperty, extractProperty, searchCity, calculatePriceStats } = require('../scraper');
const { ingestImageVariants } = require('../image-ingest');
const { getImageBlob } = require('../image-service');
const { callLLM, getAIConfig } = require('../ai-service');

const htmlUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    if (/\.html?$/i.test(file.originalname)) callback(null, true);
    else callback(new Error('Please upload a saved HTML page'));
  },
});

async function searchGoogleCityInfo(city, lang) {
  const url = new URL('https://www.google.com/search');
  url.searchParams.set('q', `${city} Hungary population infrastructure safety`);
  url.searchParams.set('hl', lang === 'en' ? 'en' : 'hu');

  const response = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; HouseHunt/1.0)' },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Google search returned ${response.status}`);

  const $ = cheerio.load(await response.text());
  const sources = [];
  $('div.MjjYud').each((_, element) => {
    const card = $(element);
    const title = card.find('h3').first().text().trim();
    const snippet = card.find('.VwiC3b').first().text().replace(/\s+/g, ' ').trim();
    const href = card.find('a').filter((__, anchor) => $(anchor).find('h3').length > 0).first().attr('href');
    if (title && snippet && href && /^https?:\/\//i.test(href)) {
      sources.push({ title, snippet, url: href });
    }
  });

  if (!sources.length) throw new Error('Google search returned no readable city information');
  return {
    population: null,
    gdpInfo: null,
    securityInfo: null,
    infrastructure: null,
    currentMayor: null,
    previousMayor: null,
    generalInfo: sources.map(source => `${source.title}: ${source.snippet}`).join('\n\n'),
    extraData: { sources: sources.slice(0, 5).map(({ title, url }) => ({ title, url })) },
  };
}

function normalizeCityInfo(data) {
  const populationText = String(data.population || '').replace(/[\s,]/g, '');
  const population = Number(populationText);
  return {
    population: Number.isSafeInteger(population) && population > 0 ? population : null,
    gdpInfo: data.gdpInfo || data.gdp_info || null,
    securityInfo: data.securityInfo || data.security_info || null,
    infrastructure: data.infrastructure || null,
    currentMayor: data.currentMayor || data.current_mayor || null,
    previousMayor: data.previousMayor || data.previous_mayor || null,
    generalInfo: data.generalInfo || data.general_info || null,
    extraData: {},
  };
}

async function findExistingScrapedProperty(db, data) {
  if (data.url) {
    const exact = await db.prepare('SELECT * FROM scraped_properties WHERE url = ?').get(data.url);
    if (exact) return exact;
  }
  if (data.listingId) {
    const byListing = await db.prepare(
      'SELECT * FROM scraped_properties WHERE listing_id = ? ORDER BY created_at ASC LIMIT 1'
    ).get(data.listingId);
    if (byListing) return byListing;
  }
  if (data.title && data.city) {
    const byTitle = await db.prepare(
      "SELECT * FROM scraped_properties WHERE (url IS NULL OR url = '') AND title = ? AND city = ? ORDER BY created_at ASC LIMIT 1"
    ).get(data.title, data.city);
    if (byTitle) return byTitle;
  }
  return null;
}

async function removeDuplicateScrapedProperties(db, data, keepId) {
  if (!data.listingId) return;
  const duplicates = await db.prepare(
    "SELECT id FROM scraped_properties WHERE id != ? AND (listing_id = ? OR (url IS NULL AND title = ? AND city = ?))"
  ).all(keepId, data.listingId, data.title, data.city);
  for (const duplicate of duplicates) {
    await db.prepare('DELETE FROM scraped_properties WHERE id = ?').run(duplicate.id);
  }
}

async function saveScrapedProperty(db, data, existingId = null) {
  const id = existingId || crypto.randomUUID();
  const scrapedData = JSON.stringify({
    parameters: data.parameters,
    structuredData: data.structuredData,
    imageSources: data.imageSources || [],
    imageVariants: data.imageVariants || [],
    imageCount: Array.isArray(data.imageUrls) ? data.imageUrls.length : 0,
    imageIngestedAt: data.imageIngestedAt || null
  });

  if (existingId) {
    await db.prepare(`UPDATE scraped_properties SET
      url = ?, title = ?, price = ?, price_text = ?, location = ?, city = ?,
      size_sqm = ?, rooms = ?, description = ?, property_type = ?, listing_id = ?,
      image_urls = ?, scraped_data = ?, updated_at = datetime('now')
      WHERE id = ?`).run(
      data.url, data.title, data.price, data.priceText,
      data.location, data.city, data.sizeSqm, data.rooms,
      data.description, data.propertyType, data.listingId,
      JSON.stringify(data.imageUrls), scrapedData, id
    );
  } else {
    await db.prepare(`INSERT INTO scraped_properties (id, url, title, price, price_text, location, city, size_sqm, rooms, description, property_type, listing_id, image_urls, scraped_data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, data.url, data.title, data.price, data.priceText,
      data.location, data.city, data.sizeSqm, data.rooms,
      data.description, data.propertyType, data.listingId,
      JSON.stringify(data.imageUrls), scrapedData
    );
  }
  return db.prepare('SELECT * FROM scraped_properties WHERE id = ?').get(id);
}

// Price classification thresholds (HUF)
const PRICE_PREMIUM_THRESHOLD = 50000000;
const PRICE_MIDRANGE_THRESHOLD = 25000000;

// GET /property-finder — Main page
router.get('/', async (req, res) => {
  const db = await getDb();
  try {
    const properties = await db.prepare('SELECT * FROM scraped_properties ORDER BY created_at DESC').all();
    const reports = await db.prepare('SELECT * FROM property_reports ORDER BY created_at DESC').all();
    const cities = await db.prepare('SELECT * FROM city_info ORDER BY city_name ASC').all();

    res.render('property-finder', {
      pageTitle: res.locals.t.property_finder || 'Property Finder',
      currentPath: '/property-finder',
      properties,
      reports,
      cities,
    });
  } finally {
    await db.close();
  }
});

// GET /property-finder/property/:id — View single scraped property
router.get('/property/:id', async (req, res) => {
  const db = await getDb();
  try {
    const property = await db.prepare('SELECT * FROM scraped_properties WHERE id = ?').get(req.params.id);
    if (!property) return res.redirect('/property-finder');

    // Parse JSON fields
    property.imageUrls = safeJsonParse(property.image_urls, []);
    property.scrapedData = safeJsonParse(property.scraped_data, {});
    property.llmAnalysis = safeJsonParse(property.llm_analysis, null);
    property.imageVariants = Array.isArray(property.scrapedData.imageVariants) && property.scrapedData.imageVariants.length > 0
      ? property.scrapedData.imageVariants
      : property.imageUrls.map((imageUrl) => ({ key: imageUrl, thumb: imageUrl, full: imageUrl, caption: '' }));

    // Get city info if available
    let cityInfo = null;
    if (property.city) {
      cityInfo = await db.prepare('SELECT * FROM city_info WHERE city_name = ?').get(property.city);
      if (cityInfo) {
        cityInfo.extraData = safeJsonParse(cityInfo.extra_data, {});
      }
    }

    res.render('property-detail', {
      pageTitle: property.title || 'Property Detail',
      currentPath: '/property-finder',
      property,
      cityInfo,
    });
  } finally {
    await db.close();
  }
});

// Accept GET for older direct links; the UI continues to submit this action with POST.
async function addPropertyToHouses(req, res) {
  const db = await getDb();
  try {
    const property = await db.prepare('SELECT * FROM scraped_properties WHERE id = ?').get(req.params.id);
    if (!property) return res.redirect('/property-finder');

    const notes = property.url
      ? 'Property Finder listing: ' + property.url
      : 'Property Finder import: ' + property.id;
    const existing = await db.prepare("SELECT id, description FROM houses WHERE source = 'scraped' AND notes = ?").get(notes);
    const houseId = existing ? existing.id : crypto.randomUUID();
    if (!existing) {
      await db.prepare(
        'INSERT INTO houses (id, name, address, asking_price, notes, description, source) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(houseId, property.title || 'Property', property.location || null, property.price || null, notes, property.description || null, 'scraped');
    } else if (property.description && (
      !existing.description
      || (/\.{3}$|…$/.test(existing.description.trim()) && property.description.length > existing.description.length)
    )) {
      await db.prepare('UPDATE houses SET description = ? WHERE id = ?').run(property.description, houseId);
    }

    const propertyImages = safeJsonParse(property.image_urls, []);
    const scrapedData = safeJsonParse(property.scraped_data, {});
    const usableImageUrl = (value) => {
      if (typeof value !== 'string') return false;
      if (/^\/images\/[A-Za-z0-9-]+$/.test(value) || value.startsWith('db:')) return true;
      try {
        const parsedUrl = new URL(value);
        return ['http:', 'https:'].includes(parsedUrl.protocol)
          && !['ingatlan.com', 'www.ingatlan.com'].includes(parsedUrl.hostname);
      } catch {
        return false;
      }
    };
    const sourceVariants = Array.isArray(scrapedData.imageVariants) && scrapedData.imageVariants.length > 0
      ? scrapedData.imageVariants
      : (Array.isArray(propertyImages) ? propertyImages : []).map((imageUrl) => ({
        key: imageUrl,
        thumb: imageUrl,
        full: imageUrl,
        caption: ''
      }));
    const variants = [];
    const seenFull = new Set();
    for (const variant of sourceVariants) {
      const full = variant && variant.full;
      if (!usableImageUrl(full) || seenFull.has(full)) continue;
      seenFull.add(full);
      variants.push({
        full,
        thumb: usableImageUrl(variant.thumb) ? variant.thumb : full,
        caption: variant.caption || null
      });
    }

    const currentImages = await db.prepare('SELECT filename FROM house_images WHERE house_id = ?').all(houseId);
    const currentImageUrls = new Set(currentImages.map(image => image.filename));
    for (const [sortOrder, variant] of variants.entries()) {
      if (currentImageUrls.has(variant.full)) continue;
      await db.prepare(
        'INSERT INTO house_images (id, house_id, filename, thumb_filename, caption, sort_order) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(crypto.randomUUID(), houseId, variant.full, variant.thumb, variant.caption, sortOrder);
    }

    res.redirect('/houses/' + houseId);
  } finally {
    await db.close();
  }
}

router.get('/property/:id/add-to-houses', addPropertyToHouses);
router.post('/property/:id/add-to-houses', addPropertyToHouses);

// GET /property-finder/report/:id — View report
router.get('/report/:id', async (req, res) => {
  const db = await getDb();
  try {
    const report = await db.prepare('SELECT * FROM property_reports WHERE id = ?').get(req.params.id);
    if (!report) return res.redirect('/property-finder');

    const propertyIds = safeJsonParse(report.property_ids, []);
    const properties = propertyIds.length > 0
      ? await db.prepare(`SELECT * FROM scraped_properties WHERE id IN (${propertyIds.map(() => '?').join(',')})`).all(...propertyIds)
      : [];

    // Parse JSON fields for each property
    properties.forEach(p => {
      p.imageUrls = safeJsonParse(p.image_urls, []);
      p.scrapedData = safeJsonParse(p.scraped_data, {});
      p.llmAnalysis = safeJsonParse(p.llm_analysis, null);
    });

    let cityInfo = null;
    if (report.city_info_id) {
      cityInfo = await db.prepare('SELECT * FROM city_info WHERE id = ?').get(report.city_info_id);
      if (cityInfo) cityInfo.extraData = safeJsonParse(cityInfo.extra_data, {});
    }

    const reportData = safeJsonParse(report.report_data, {});

    res.render('property-report', {
      pageTitle: report.title || 'Property Report',
      currentPath: '/property-finder',
      report,
      reportData,
      properties,
      cityInfo,
    });
  } finally {
    await db.close();
  }
});

// POST /property-finder/scrape — Scrape a single property URL
// POST /property-finder/scrape — Scrape a single property URL
router.post('/scrape', async (req, res) => {
  const { url } = req.body;
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return res.status(400).json({ error: 'Please provide a valid URL' });
  }
  if (parsedUrl.hostname !== 'ingatlan.com' && parsedUrl.hostname !== 'www.ingatlan.com') {
    return res.status(400).json({ error: 'Please provide a valid ingatlan.com URL' });
  }

  const db = await getDb();
  try {
    // Check if already scraped
    const existing = await db.prepare('SELECT * FROM scraped_properties WHERE url = ?').get(url);
    if (existing) {
      return res.json({ success: true, property: existing, cached: true });
    }

    const data = await scrapeProperty(url);
    const variants = data.imageVariants || data.imageUrls.map((imageUrl) => ({ key: imageUrl, thumb: imageUrl, full: imageUrl, caption: '' }));
    const ingestion = await ingestImageVariants(variants, {
      referer: data.url || url,
      maxImages: 60,
      budgetMs: 45000
    });
    data.imageUrls = ingestion.urls;
    data.imageVariants = ingestion.variants;
    data.imageSources = ingestion.results;
    data.imageIngestedAt = new Date().toISOString();
    const property = await saveScrapedProperty(db, data);
    res.json({
      success: true,
      property,
      cached: false,
      imageCount: data.imageUrls.length,
      imageStored: ingestion.stored,
      imageFailed: ingestion.failed
    });
  } catch (err) {
    console.error('Scrape error:', err);
    res.status(500).json({ error: 'Failed to scrape property: ' + err.message });
  } finally {
    await db.close();
  }
});

// POST /property-finder/scrape-html — Extract a listing from a browser-saved HTML file
router.post('/scrape-html', (req, res, next) => {
  htmlUpload.single('html')(req, res, (error) => {
    if (!error) return next();
    const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ error: error.message });
  });
}, async (req, res) => {
  const url = (req.body.url || '').trim() || null;
  if (url) {
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      return res.status(400).json({ error: 'Please provide a valid URL' });
    }
    if (parsedUrl.hostname !== 'ingatlan.com' && parsedUrl.hostname !== 'www.ingatlan.com') {
      return res.status(400).json({ error: 'Please provide a valid ingatlan.com URL' });
    }
  }
  if (!req.file) return res.status(400).json({ error: 'Please choose a saved HTML page' });

  const db = await getDb();
  try {
    let html = req.file.buffer.toString('utf8');
    if (/charset\s*=\s*["']?(?:windows-1250|iso-8859-2)/i.test(html.slice(0, 4096))) {
      try {
        html = new TextDecoder('windows-1250').decode(req.file.buffer);
      } catch {
        // Keep the UTF-8 decode as a fallback.
      }
    }
    html = html.replace(/^\uFEFF/, '');
    const data = extractProperty(html, url);
    const variants = data.imageVariants || data.imageUrls.map((imageUrl) => ({ key: imageUrl, thumb: imageUrl, full: imageUrl, caption: '' }));
    const ingestion = await ingestImageVariants(variants, {
      referer: data.url || url || 'https://ingatlan.com/',
      maxImages: 60,
      budgetMs: 45000
    });
    data.imageUrls = ingestion.urls;
    data.imageVariants = ingestion.variants;
    data.imageSources = ingestion.results;
    data.imageIngestedAt = new Date().toISOString();
    const existing = await findExistingScrapedProperty(db, data);
    const property = await saveScrapedProperty(db, data, existing ? existing.id : null);
    if (existing) {
      await removeDuplicateScrapedProperties(db, data, property.id);
    }
    res.json({
      success: true,
      property,
      cached: Boolean(existing),
      updated: Boolean(existing),
      imported: true,
      imageCount: data.imageUrls.length,
      imageStored: ingestion.stored,
      imageFailed: ingestion.failed
    });
  } catch (err) {
    console.error('HTML import error:', err);
    res.status(500).json({ error: 'Failed to read listing HTML: ' + err.message });
  } finally {
    await db.close();
  }
});

// POST /property-finder/scrape-demo — Demo scrape with sample data (for testing without network)
router.post('/scrape-demo', async (req, res) => {
  const { url } = req.body;
  const db = await getDb();
  try {
    const id = crypto.randomUUID();
    const listingId = url ? url.split('/').filter(Boolean).pop() : 'demo-' + Date.now();

    // Generate realistic demo data
    const demoData = generateDemoProperty(url || 'https://ingatlan.com/demo/' + listingId, listingId);

    await db.prepare(`INSERT OR REPLACE INTO scraped_properties (id, url, title, price, price_text, location, city, size_sqm, rooms, description, property_type, listing_id, image_urls, scraped_data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, demoData.url, demoData.title, demoData.price, demoData.priceText,
      demoData.location, demoData.city, demoData.sizeSqm, demoData.rooms,
      demoData.description, demoData.propertyType, listingId,
      JSON.stringify(demoData.imageUrls),
      JSON.stringify(demoData.scrapedData)
    );

    const property = await db.prepare('SELECT * FROM scraped_properties WHERE id = ?').get(id);
    res.json({ success: true, property, cached: false, demo: true });
  } finally {
    await db.close();
  }
});

// POST /property-finder/search-city — Search for all properties in a city
router.post('/search-city', async (req, res) => {
  const { city, maxPages } = req.body;
  if (!city) {
    return res.status(400).json({ error: 'Please provide a city name' });
  }

  try {
    const results = await searchCity(city, parseInt(maxPages) || 1);
    const prices = results.map(r => r.price).filter(Boolean);
    const stats = calculatePriceStats(prices);

    // Store/update city info
    const db = await getDb();
    try {
      const existingCity = await db.prepare('SELECT * FROM city_info WHERE city_name = ?').get(city);
      if (existingCity) {
        await db.prepare(`UPDATE city_info SET avg_price = ?, median_price = ?, updated_at = datetime('now') WHERE city_name = ?`)
          .run(stats.avg, stats.median, city);
      } else {
        await db.prepare(`INSERT INTO city_info (id, city_name, avg_price, median_price) VALUES (?, ?, ?, ?)`)
          .run(crypto.randomUUID(), city, stats.avg, stats.median);
      }
    } finally {
      await db.close();
    }

    res.json({ success: true, city, results, stats });
  } catch (err) {
    console.error('City search error:', err);
    res.status(500).json({ error: 'Failed to search city: ' + err.message });
  }
});

// POST /property-finder/city-info-search — Find city context with LLM or Google
router.post('/city-info-search', async (req, res) => {
  const city = typeof req.body.city === 'string' ? req.body.city.trim() : '';
  if (!city) return res.status(400).json({ error: 'Please provide a city name' });

  try {
    let cityData = null;
    let source = 'AI';
    const config = await getAIConfig();
    if (config.provider && config.endpoint && config.api_key) {
      try {
        const language = req.lang === 'en' ? 'English' : 'Hungarian';
        const prompt = `Find reliable, current information about ${city}, Hungary. Respond in ${language} with only a JSON object. Use these keys: population (number or null), gdpInfo, securityInfo, infrastructure, currentMayor, previousMayor, generalInfo (strings or null). Do not guess; use null for anything uncertain.`;
        const raw = await callLLM(prompt, config);
        const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
        const normalized = normalizeCityInfo(parsed);
        if ([normalized.population, normalized.gdpInfo, normalized.securityInfo, normalized.infrastructure, normalized.currentMayor, normalized.generalInfo].some(Boolean)) {
          cityData = normalized;
        }
      } catch (err) {
        console.warn('City info LLM unavailable; using Google Search:', err.message);
      }
    }

    if (!cityData) {
      cityData = await searchGoogleCityInfo(city, req.lang);
      source = 'Google Search';
    }

    const db = await getDb();
    try {
      const existing = await db.prepare('SELECT * FROM city_info WHERE city_name = ?').get(city);
      cityData.extraData = {
        ...safeJsonParse(existing && existing.extra_data, {}),
        ...cityData.extraData,
      };
      if (existing) {
        await db.prepare(`UPDATE city_info SET population = COALESCE(?, population), gdp_info = COALESCE(?, gdp_info),
          security_info = COALESCE(?, security_info), infrastructure = COALESCE(?, infrastructure),
          current_mayor = COALESCE(?, current_mayor), previous_mayor = COALESCE(?, previous_mayor),
          general_info = COALESCE(?, general_info), extra_data = ?, updated_at = datetime('now') WHERE city_name = ?`)
          .run(cityData.population, cityData.gdpInfo, cityData.securityInfo, cityData.infrastructure,
            cityData.currentMayor, cityData.previousMayor, cityData.generalInfo, JSON.stringify(cityData.extraData), city);
    } else {
        await db.prepare(`INSERT INTO city_info (id, city_name, population, gdp_info, security_info, infrastructure,
          current_mayor, previous_mayor, general_info, extra_data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(crypto.randomUUID(), city, cityData.population, cityData.gdpInfo, cityData.securityInfo,
            cityData.infrastructure, cityData.currentMayor, cityData.previousMayor, cityData.generalInfo,
            JSON.stringify(cityData.extraData));
      }
    } finally {
      await db.close();
    }

    res.json({ success: true, city, cityInfo: cityData, source });
  } catch (err) {
    console.error('City information search error:', err);
    res.status(502).json({ error: 'Could not find city information: ' + err.message });
  }
});

// POST /property-finder/search-city-demo — Demo city search
router.post('/search-city-demo', async (req, res) => {
  const { city } = req.body;
  if (!city) {
    return res.status(400).json({ error: 'Please provide a city name' });
  }

  const results = generateDemoCityListings(city);
  const prices = results.map(r => r.price).filter(Boolean);
  const stats = calculatePriceStats(prices);

  // Store city info
  const db = await getDb();
  try {
    const existingCity = await db.prepare('SELECT * FROM city_info WHERE city_name = ?').get(city);
    const cityData = generateDemoCityInfo(city);

    if (existingCity) {
      await db.prepare(`UPDATE city_info SET population = ?, gdp_info = ?, security_info = ?, infrastructure = ?, current_mayor = ?, previous_mayor = ?, general_info = ?, extra_data = ?, avg_price = ?, median_price = ?, updated_at = datetime('now') WHERE city_name = ?`)
        .run(cityData.population, cityData.gdpInfo, cityData.securityInfo, cityData.infrastructure, cityData.currentMayor, cityData.previousMayor, cityData.generalInfo, JSON.stringify(cityData.extraData), stats.avg, stats.median, city);
    } else {
      await db.prepare(`INSERT INTO city_info (id, city_name, population, gdp_info, security_info, infrastructure, current_mayor, previous_mayor, general_info, extra_data, avg_price, median_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(crypto.randomUUID(), city, cityData.population, cityData.gdpInfo, cityData.securityInfo, cityData.infrastructure, cityData.currentMayor, cityData.previousMayor, cityData.generalInfo, JSON.stringify(cityData.extraData), stats.avg, stats.median);
    }
  } finally {
    await db.close();
  }

  res.json({ success: true, city, results, stats, cityInfo: generateDemoCityInfo(city), demo: true });
});

// POST /property-finder/city-info — Save/update city info
router.post('/city-info', async (req, res) => {
  const db = await getDb();
  try {
    const { city_name, population, gdp_info, security_info, infrastructure, current_mayor, previous_mayor, general_info } = req.body;
    if (!city_name) return res.status(400).json({ error: 'City name required' });

    const existing = await db.prepare('SELECT * FROM city_info WHERE city_name = ?').get(city_name);
    if (existing) {
      await db.prepare(`UPDATE city_info SET population = ?, gdp_info = ?, security_info = ?, infrastructure = ?, current_mayor = ?, previous_mayor = ?, general_info = ?, updated_at = datetime('now') WHERE city_name = ?`)
        .run(population || null, gdp_info || null, security_info || null, infrastructure || null, current_mayor || null, previous_mayor || null, general_info || null, city_name);
    } else {
      await db.prepare(`INSERT INTO city_info (id, city_name, population, gdp_info, security_info, infrastructure, current_mayor, previous_mayor, general_info) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(crypto.randomUUID(), city_name, population || null, gdp_info || null, security_info || null, infrastructure || null, current_mayor || null, previous_mayor || null, general_info || null);
    }

    res.json({ success: true });
  } finally {
    await db.close();
  }
});

// POST /property-finder/analyze — LLM analysis of a scraped property
router.post('/analyze/:id', async (req, res) => {
  const db = await getDb();
  try {
    const property = await db.prepare('SELECT * FROM scraped_properties WHERE id = ?').get(req.params.id);
    if (!property) return res.status(404).json({ error: 'Property not found' });

    const config = await getAIConfig();

    const imageUrls = safeJsonParse(property.image_urls, []);
    const scrapedData = safeJsonParse(property.scraped_data, {});

    // Build analysis prompt
    const prompt = buildAnalysisPrompt(property, imageUrls, scrapedData, req.lang || 'hu');

    let analysis;
    if (config.provider && config.endpoint && config.api_key) {
      // Call real LLM via shared ai-service
      try {
        const raw = await callLLM(prompt, config);
        try {
          analysis = JSON.parse(raw);
        } catch {
          analysis = { summary: raw, condition: 'unknown', pros: [], cons: [] };
        }
      } catch (err) {
        console.error('LLM call failed:', err.message);
        analysis = generateDemoAnalysis(property, req.lang || 'hu');
        analysis._note = 'LLM call failed, showing demo analysis. Error: ' + err.message;
      }
    } else {
      // Generate demo analysis
      analysis = generateDemoAnalysis(property, req.lang || 'hu');
    }

    // Store analysis
    await db.prepare(`UPDATE scraped_properties SET llm_analysis = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(JSON.stringify(analysis), req.params.id);

    res.json({ success: true, analysis });
  } finally {
    await db.close();
  }
});

// POST /property-finder/report — Create a comparison report
router.post('/report', async (req, res) => {
  const { title, propertyIds, city } = req.body;
  if (!propertyIds || !Array.isArray(propertyIds) || propertyIds.length === 0) {
    return res.status(400).json({ error: 'Select at least one property' });
  }

  const db = await getDb();
  try {
    const id = crypto.randomUUID();
    const properties = propertyIds.length > 0
      ? await db.prepare(`SELECT * FROM scraped_properties WHERE id IN (${propertyIds.map(() => '?').join(',')})`).all(...propertyIds)
      : [];

    const prices = properties.map(p => p.price).filter(Boolean);
    const stats = calculatePriceStats(prices);

    let cityInfoId = null;
    const cityName = city || properties[0]?.city;
    if (cityName) {
      const ci = await db.prepare('SELECT * FROM city_info WHERE city_name = ?').get(cityName);
      if (ci) cityInfoId = ci.id;
    }

    const reportData = {
      priceStats: stats,
      propertyCount: properties.length,
      generatedAt: new Date().toISOString(),
    };

    await db.prepare(`INSERT INTO property_reports (id, title, city, property_ids, city_info_id, report_data) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, title || 'Property Comparison Report', cityName || null, JSON.stringify(propertyIds), cityInfoId, JSON.stringify(reportData));

    res.json({ success: true, reportId: id });
  } finally {
    await db.close();
  }
});

// GET /property-finder/report/:id/pdf — Download PDF report
router.get('/report/:id/pdf', async (req, res) => {
  const db = await getDb();
  try {
    const lang = req.lang || 'hu';
    const report = await db.prepare('SELECT * FROM property_reports WHERE id = ?').get(req.params.id);
    if (!report) return res.status(404).json({ error: 'Report not found' });

    const propertyIds = safeJsonParse(report.property_ids, []);
    const properties = propertyIds.length > 0
      ? await db.prepare(`SELECT * FROM scraped_properties WHERE id IN (${propertyIds.map(() => '?').join(',')})`).all(...propertyIds)
      : [];

    properties.forEach(p => {
      p.imageUrls = safeJsonParse(p.image_urls, []);
      p.llmAnalysis = safeJsonParse(p.llm_analysis, null);
      const scraped = safeJsonParse(p.scraped_data, {});
      p.imageVariants = Array.isArray(scraped.imageVariants) ? scraped.imageVariants : [];
    });
    properties.sort((a, b) => propertyIds.indexOf(a.id) - propertyIds.indexOf(b.id));

    let cityInfo = null;
    if (report.city_info_id) {
      cityInfo = await db.prepare('SELECT * FROM city_info WHERE id = ?').get(report.city_info_id);
      if (cityInfo) cityInfo.extraData = safeJsonParse(cityInfo.extra_data, {});
    }

    const reportData = safeJsonParse(report.report_data, {});
    const labels = lang === 'en'
      ? { title: 'Property Comparison Report', city: 'City', price: 'Price', size: 'Size', rooms: 'Rooms', avg: 'Average Price', median: 'Median Price', analysis: 'Pre-Inspection Analysis', generated: 'Generated', location: 'Location', overview: 'Market Overview', properties: 'Properties', population: 'Population', security: 'Security', infrastructure: 'Infrastructure', mayor: 'Mayor', generalInfo: 'General Info', comparison: 'Property comparison', property: 'Property', pricePerSqm: 'Price/m²', condition: 'Condition', score: 'Score', tableNote: 'Price/m² is calculated from the asking price and floor area.', range: 'Range', facts: 'Key facts', description: 'Description', pros: 'Advantages', cons: 'Concerns', estimatedValue: 'Estimated value' }
      : { title: 'Ingatlan összehasonlító jelentés', city: 'Város', price: 'Ár', size: 'Méret', rooms: 'Szobák', avg: 'Átlagár', median: 'Medián ár', analysis: 'Előzetes szemle elemzés', generated: 'Generálva', location: 'Helyszín', overview: 'Piaci áttekintés', properties: 'Ingatlanok', population: 'Lakosság', security: 'Biztonság', infrastructure: 'Infrastruktúra', mayor: 'Polgármester', generalInfo: 'Általános információ', comparison: 'Ingatlan összehasonlítás', property: 'Ingatlan', pricePerSqm: 'Ár/m²', condition: 'Állapot', score: 'Pont', tableNote: 'Az ár/m² a kért ár és az alapterület alapján számított érték.', range: 'Tartomány', facts: 'Fő adatok', description: 'Leírás', pros: 'Előnyök', cons: 'Hátrányok', estimatedValue: 'Becsült érték' };

    const mainFontPath = path.join(__dirname, '../../fonts/NotoSans-Regular.ttf');
    const boldFontPath = path.join(__dirname, '../../fonts/NotoSans-Bold.ttf');
    const hasCustomFont = fs.existsSync(mainFontPath);
    const filename = safePdfFilename(report.title || 'report');

    const doc = new PDFDocument({
      size: 'A4',
      margin: 50,
      bufferPages: true,
      info: { Title: report.title || labels.title, Author: 'House Hunt' }
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.pdf"`);
    doc.pipe(res);

    if (hasCustomFont) {
      doc.registerFont('main', mainFontPath);
      doc.registerFont('bold', boldFontPath);
    }
    const mainFont = hasCustomFont ? 'main' : 'Helvetica';
    const boldFont = hasCustomFont ? 'bold' : 'Helvetica-Bold';
    doc.font(mainFont);

    const accent = '#1a237e';
    const muted = '#616161';
    const border = '#dfe3ee';
    const soft = '#f5f7fb';
    const pageWidth = 495;
    const money = (value) => `${Number(value || 0).toLocaleString('hu-HU')} Ft`;
    const moneyShort = (value) => {
      const amount = Number(value || 0);
      return amount >= 1000000 ? `${(amount / 1000000).toFixed(1)}M Ft` : money(amount);
    };
    const pricePerSqm = (prop) => (prop.price && prop.size_sqm ? Math.round(prop.price / prop.size_sqm) : null);
    const conditionOf = (prop) => (prop.llmAnalysis && prop.llmAnalysis.condition) || '—';
    const scoreOf = (prop) => {
      const score = prop.llmAnalysis && prop.llmAnalysis.investmentScore;
      return score !== undefined && score !== null ? `${score}/10` : '—';
    };

    // Cover header
    doc.rect(0, 0, 595.28, 142).fill(accent);
    doc.fillColor('#ffffff').font(boldFont).fontSize(24)
      .text(labels.title, 50, 44, { width: pageWidth });
    doc.font(mainFont).fontSize(11).fillColor('#c5cae9')
      .text(report.title || '', 50, 80, { width: pageWidth, height: 30, ellipsis: true });
    doc.fontSize(9).fillColor('#c5cae9')
      .text(`${labels.generated}: ${new Date().toLocaleDateString(lang === 'en' ? 'en-US' : 'hu-HU')}   |   ${labels.properties}: ${properties.length}`, 50, 112, { width: pageWidth });
    doc.fillColor('#000000');

    // Summary cards
    const stats = reportData.priceStats || {};
    let cursorY = 172;
    doc.fillColor(accent).font(boldFont).fontSize(15).text(labels.overview, 50, cursorY);
    cursorY += 24;
    const cards = [
      { label: labels.properties, value: String(properties.length) },
      { label: labels.avg, value: money(stats.avg) },
      { label: labels.median, value: money(stats.median) },
      { label: labels.range, value: `${moneyShort(stats.min)} – ${moneyShort(stats.max)}` }
    ];
    const cardWidth = (pageWidth - 30) / 4;
    cards.forEach((card, index) => {
      const x = 50 + index * (cardWidth + 10);
      doc.roundedRect(x, cursorY, cardWidth, 62, 6).fill(soft);
      doc.fillColor(accent).font(boldFont).fontSize(index === 3 ? 8.5 : 12)
        .text(card.value, x + 6, cursorY + 14, { width: cardWidth - 12, align: 'center', height: 18, ellipsis: true });
      doc.fillColor(muted).font(mainFont).fontSize(7)
        .text(card.label, x + 6, cursorY + 42, { width: cardWidth - 12, align: 'center' });
    });
    cursorY += 86;

    // City context (compact)
    if (cityInfo) {
      const lines = [
        cityInfo.population ? `${labels.population}: ${Number(cityInfo.population).toLocaleString('hu-HU')}` : null,
        cityInfo.security_info ? `${labels.security}: ${cityInfo.security_info}` : null,
        cityInfo.infrastructure ? `${labels.infrastructure}: ${cityInfo.infrastructure}` : null,
        cityInfo.current_mayor ? `${labels.mayor}: ${cityInfo.current_mayor}` : null,
        cityInfo.general_info ? `${labels.generalInfo}: ${cityInfo.general_info}` : null
      ].filter(Boolean);
      if (lines.length > 0) {
        if (cursorY > 520) { doc.addPage(); cursorY = 50; }
        doc.roundedRect(50, cursorY, pageWidth, Math.min(96, 20 + lines.length * 12), 6).fill('#fafafa');
        doc.fillColor(accent).font(boldFont).fontSize(10)
          .text(`${report.city || cityInfo.city_name || ''} — ${labels.overview}`, 60, cursorY + 8, { width: pageWidth - 20 });
        doc.fillColor('#333333').font(mainFont).fontSize(7.5)
          .text(lines.join('\n'), 60, cursorY + 24, { width: pageWidth - 20, height: 64, ellipsis: true, lineGap: 2 });
        cursorY += Math.min(110, 34 + lines.length * 12);
      }
    }

    // Comparison table
    if (cursorY > 520) { doc.addPage(); cursorY = 50; }
    doc.fillColor(accent).font(boldFont).fontSize(15).text(labels.comparison, 50, cursorY);
    cursorY += 26;
    doc.strokeColor(accent).lineWidth(1.4).moveTo(50, cursorY).lineTo(545, cursorY).stroke();
    cursorY += 10;

    const columns = [
      { key: 'property', label: labels.property, width: 150, align: 'left' },
      { key: 'price', label: labels.price, width: 72, align: 'right' },
      { key: 'size', label: labels.size, width: 48, align: 'right' },
      { key: 'rooms', label: labels.rooms, width: 42, align: 'right' },
      { key: 'ppm', label: labels.pricePerSqm, width: 72, align: 'right' },
      { key: 'condition', label: labels.condition, width: 65, align: 'left' },
      { key: 'score', label: labels.score, width: 46, align: 'right' }
    ];

    const drawTableHeader = () => {
      doc.rect(50, cursorY, pageWidth, 22).fill(accent);
      let x = 50;
      for (const column of columns) {
        doc.fillColor('#ffffff').font(boldFont).fontSize(7.5)
          .text(column.label, x + 4, cursorY + 7, { width: column.width - 8, align: column.align, height: 10, ellipsis: true });
        x += column.width;
      }
      cursorY += 22;
    };

    const drawTableRow = (property, index) => {
      const rowHeight = 46;
      if (cursorY + rowHeight > 750) {
        doc.addPage();
        cursorY = 50;
        drawTableHeader();
      }
      if (index % 2 === 0) doc.rect(50, cursorY, pageWidth, rowHeight).fill('#fafafa');
      const values = {
        property: { main: property.title || labels.property, sub: property.location && property.location !== property.title ? property.location : '' },
        price: { main: money(property.price) },
        size: { main: property.size_sqm ? `${Number(property.size_sqm).toLocaleString('hu-HU')} m²` : '—' },
        rooms: { main: property.rooms ? String(property.rooms) : '—' },
        ppm: { main: pricePerSqm(property) ? money(pricePerSqm(property)) : '—' },
        condition: { main: conditionOf(property) },
        score: { main: scoreOf(property) }
      };
      let x = 50;
      for (const column of columns) {
        const value = values[column.key];
        doc.fillColor('#212121').font(column.key === 'property' ? boldFont : mainFont).fontSize(column.key === 'property' ? 8.5 : 7.5)
          .text(value.main, x + 4, cursorY + 6, { width: column.width - 8, align: column.align, height: 12, ellipsis: true });
        if (value.sub) {
          doc.fillColor(muted).font(mainFont).fontSize(6.5)
            .text(value.sub, x + 4, cursorY + 21, { width: column.width - 8, height: 18, ellipsis: true });
        }
        x += column.width;
      }
      doc.strokeColor(border).lineWidth(0.4).moveTo(50, cursorY + rowHeight).lineTo(545, cursorY + rowHeight).stroke();
      cursorY += rowHeight;
    };

    drawTableHeader();
    properties.forEach(drawTableRow);
    cursorY += 8;
    doc.fillColor(muted).font(mainFont).fontSize(7)
      .text(labels.tableNote, 50, cursorY, { width: pageWidth });

    // Detailed pages
    for (const [index, prop] of properties.entries()) {
      doc.addPage();
      doc.rect(0, 0, 595.28, 72).fill(accent);
      doc.fillColor('#ffffff').font(boldFont).fontSize(16)
        .text(prop.title || `${labels.property} ${index + 1}`, 50, 22, { width: pageWidth, height: 22, ellipsis: true });
      doc.fillColor('#c5cae9').font(mainFont).fontSize(9)
        .text(prop.location || '', 50, 48, { width: pageWidth, height: 14, ellipsis: true });
      doc.fillColor('#000000');

      let y = 92;
      const firstImage = await loadReportThumbnail(prop);
      if (firstImage) {
        try {
          doc.image(firstImage, 50, y, { fit: [150, 105], align: 'left', valign: 'top' });
          y = 92;
        } catch {
          // Ignore an image that PDFKit cannot decode.
        }
      }
      const factsX = firstImage ? 218 : 50;
      const factsWidth = firstImage ? 327 : pageWidth;
      doc.fillColor(accent).font(boldFont).fontSize(12).text(labels.facts, factsX, y);
      y += 18;
      const facts = [
        `${labels.price}: ${money(prop.price)}`,
        `${labels.size}: ${prop.size_sqm ? `${Number(prop.size_sqm).toLocaleString('hu-HU')} m²` : '—'}`,
        `${labels.rooms}: ${prop.rooms || '—'}`,
        `${labels.pricePerSqm}: ${pricePerSqm(prop) ? money(pricePerSqm(prop)) : '—'}`,
        `${labels.condition}: ${conditionOf(prop)}`,
        `${labels.score}: ${scoreOf(prop)}`
      ];
      doc.fillColor('#333333').font(mainFont).fontSize(9)
        .text(facts.map((fact) => `• ${fact}`).join('\n'), factsX, y, { width: factsWidth, lineGap: 3 });
      y = Math.max(y + facts.length * 14, firstImage ? 210 : y + 8);
      doc.fillColor(accent).font(boldFont).fontSize(11).text(labels.description, 50, y);
      y += 16;
      doc.fillColor('#333333').font(mainFont).fontSize(9)
        .text((prop.description || '—').slice(0, 1600), 50, y, { width: pageWidth, align: 'justify', lineGap: 2 });
      y = doc.y + 14;

      if (prop.llmAnalysis) {
        if (y > 620) { doc.addPage(); y = 50; }
        doc.fillColor(accent).font(boldFont).fontSize(11).text(labels.analysis, 50, y);
        y += 16;
        if (prop.llmAnalysis.summary) {
          doc.fillColor('#333333').font(mainFont).fontSize(9)
            .text(prop.llmAnalysis.summary, 50, y, { width: pageWidth, align: 'justify', lineGap: 2 });
          y = doc.y + 8;
        }
        if (prop.llmAnalysis.estimatedValue) {
          doc.fillColor(muted).font(mainFont).fontSize(8.5)
            .text(`${labels.estimatedValue}: ${prop.llmAnalysis.estimatedValue}`, 50, y, { width: pageWidth });
          y = doc.y + 8;
        }
        if (prop.llmAnalysis.pros && prop.llmAnalysis.pros.length > 0) {
          if (y > 660) { doc.addPage(); y = 50; }
          doc.fillColor('#2e7d32').font(boldFont).fontSize(9).text(labels.pros, 50, y);
          y = doc.y + 3;
          doc.fillColor('#333333').font(mainFont).fontSize(8.5)
            .text(prop.llmAnalysis.pros.map((item) => `+ ${item}`).join('\n'), 58, y, { width: pageWidth - 8, lineGap: 2 });
          y = doc.y + 10;
        }
        if (prop.llmAnalysis.cons && prop.llmAnalysis.cons.length > 0) {
          if (y > 660) { doc.addPage(); y = 50; }
          doc.fillColor('#c62828').font(boldFont).fontSize(9).text(labels.cons, 50, y);
          y = doc.y + 3;
          doc.fillColor('#333333').font(mainFont).fontSize(8.5)
            .text(prop.llmAnalysis.cons.map((item) => `- ${item}`).join('\n'), 58, y, { width: pageWidth - 8, lineGap: 2 });
        }
      }
    }

    // Footer on every page
    const pages = doc.bufferedPageRange();
    for (let i = 0; i < pages.count; i++) {
      doc.switchToPage(i);
      doc.strokeColor('#e0e0e0').lineWidth(0.5).moveTo(50, 770).lineTo(545, 770).stroke();
      doc.fillColor(muted).font(mainFont).fontSize(7)
        .text(
          `House Hunt — ${report.title || labels.title} — ${new Date().toLocaleDateString(lang === 'en' ? 'en-US' : 'hu-HU')} — ${i + 1}/${pages.count}`,
          50, 776, { align: 'center', width: pageWidth }
        );
    }

    doc.end();
  } finally {
    await db.close();
  }
});

// POST /property-finder/property/:id/refresh-images — Re-download and store images
router.post('/property/:id/refresh-images', async (req, res) => {
  const db = await getDb();
  try {
    const property = await db.prepare('SELECT * FROM scraped_properties WHERE id = ?').get(req.params.id);
    if (!property) return res.status(404).json({ error: 'Property not found' });

    const storedImages = safeJsonParse(property.image_urls, []);
    const scrapedData = safeJsonParse(property.scraped_data, {});
    const sourceVariants = (Array.isArray(scrapedData.imageSources) ? scrapedData.imageSources : [])
      .map((entry) => ({
        key: entry.key || entry.fullSource || entry.source,
        thumb: entry.thumbSource || entry.source,
        full: entry.fullSource || entry.source,
        caption: entry.caption || ''
      }))
      .filter((variant) => typeof variant.full === 'string' && /^https?:\/\//i.test(variant.full));
    const fallbackUrls = [...new Set([
      ...sourceVariants.map((variant) => variant.full),
      ...storedImages.filter((value) => typeof value === 'string' && /^https?:\/\//i.test(value))
    ])];
    const variants = sourceVariants.length > 0
      ? sourceVariants
      : fallbackUrls.map((imageUrl) => ({ key: imageUrl, thumb: imageUrl, full: imageUrl, caption: '' }));

    if (variants.length === 0) {
      return res.status(400).json({ error: 'No source image URLs available to refresh' });
    }

    const ingestion = await ingestImageVariants(variants, {
      referer: property.url || 'https://ingatlan.com/',
      maxImages: 60,
      budgetMs: 45000
    });
    const nextData = {
      ...scrapedData,
      imageSources: ingestion.results,
      imageVariants: ingestion.variants,
      imageCount: ingestion.urls.length,
      imageIngestedAt: new Date().toISOString()
    };
    await db.prepare(
      "UPDATE scraped_properties SET image_urls = ?, scraped_data = ?, updated_at = datetime('now') WHERE id = ?"
    ).run(JSON.stringify(ingestion.urls), JSON.stringify(nextData), property.id);

    res.json({
      success: true,
      images: ingestion.urls,
      stored: ingestion.stored,
      failed: ingestion.failed
    });
  } finally {
    await db.close();
  }
});

// DELETE /property-finder/property/:id — Delete scraped property
router.post('/property/:id/delete', async (req, res) => {
  const db = await getDb();
  try {
    await db.prepare('DELETE FROM scraped_properties WHERE id = ?').run(req.params.id);
    res.redirect('/property-finder');
  } finally {
    await db.close();
  }
});

// DELETE /property-finder/report/:id — Delete report
router.post('/report/:id/delete', async (req, res) => {
  const db = await getDb();
  try {
    await db.prepare('DELETE FROM property_reports WHERE id = ?').run(req.params.id);
    res.redirect('/property-finder');
  } finally {
    await db.close();
  }
});


// --- Helpers ---

function safePdfFilename(value) {
  return String(value || 'report')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'report';
}

async function loadReportThumbnail(property) {
  const candidates = [
    ...(Array.isArray(property.imageVariants) ? property.imageVariants.map((variant) => variant && variant.thumb) : []),
    ...(Array.isArray(property.imageUrls) ? property.imageUrls : [])
  ];
  const imageUrl = candidates.find(
    (url) => typeof url === 'string' && /^\/images\/[A-Za-z0-9-]+$/.test(url)
  );
  if (!imageUrl) return null;
  try {
    const blob = await getImageBlob(imageUrl.split('/').pop());
    if (!blob || !blob.data) return null;
    const contentType = String(blob.content_type || '').toLowerCase();
    if (!['image/jpeg', 'image/png'].includes(contentType)) return null;
    return Buffer.from(blob.data, 'base64');
  } catch {
    return null;
  }
}

function safeJsonParse(str, fallback) {
  if (!str) return fallback;
  try { return JSON.parse(str); } catch { return fallback; }
}

function buildAnalysisPrompt(property, imageUrls, scrapedData, lang) {
  const langLabel = lang === 'en' ? 'English' : 'Hungarian';
  return `You are a professional house inspector. Analyze this property listing and provide a pre-inspection report in ${langLabel}.

Property: ${property.title}
Location: ${property.location || 'Unknown'}
Price: ${property.price_text || (property.price ? property.price + ' Ft' : 'Unknown')}
Size: ${property.size_sqm ? property.size_sqm + ' m²' : 'Unknown'}
Rooms: ${property.rooms || 'Unknown'}
Type: ${property.property_type || 'Unknown'}
Description: ${property.description || 'No description'}
Parameters: ${JSON.stringify(scrapedData.parameters || {})}

${imageUrls.length > 0 ? `The property has ${imageUrls.length} photos available.` : 'No photos available.'}

Please provide a JSON response with:
{
  "summary": "Brief overall assessment",
  "condition": "excellent/good/fair/poor",
  "estimatedValue": "estimated market value range",
  "priceAssessment": "overpriced/fair/underpriced with reasoning",
  "pros": ["list of advantages"],
  "cons": ["list of concerns/issues"],
  "inspectionPriorities": ["what to check first during physical inspection"],
  "renovationEstimate": "estimated renovation costs if needed",
  "investmentScore": 1-10,
  "recommendation": "buy/consider/avoid with reasoning"
}`;
}


function generateDemoAnalysis(property, lang) {
  const isEn = lang === 'en';
  const priceLevel = property.price > PRICE_PREMIUM_THRESHOLD ? 'premium' : property.price > PRICE_MIDRANGE_THRESHOLD ? 'mid-range' : 'affordable';

  return {
    summary: isEn
      ? `This ${property.property_type || 'property'} in ${property.location || 'the listed location'} appears to be a ${priceLevel} listing. Based on the available information, the property shows typical characteristics for its price range. A physical inspection is recommended to verify the condition.`
      : `Ez az ${property.property_type || 'ingatlan'} ${property.location || 'a megadott helyen'} egy ${priceLevel === 'premium' ? 'prémium' : priceLevel === 'mid-range' ? 'közepes' : 'megfizethető'} kategóriás hirdetésnek tűnik. A rendelkezésre álló információk alapján az ingatlan az árkategóriájára jellemző tulajdonságokat mutatja. Személyes megtekintés javasolt az állapot ellenőrzéséhez.`,
    condition: 'fair',
    estimatedValue: property.price ? `${Math.round(property.price * 0.9).toLocaleString()} - ${Math.round(property.price * 1.1).toLocaleString()} Ft` : 'N/A',
    priceAssessment: isEn ? 'Fair price for the area based on available data' : 'A terület alapján megfelelő ár a rendelkezésre álló adatok alapján',
    pros: isEn
      ? ['Listed on reputable platform', `${property.size_sqm || 'Unknown'} m² living space`, `${property.rooms || 'Unknown'} rooms available`, 'Location appears accessible']
      : ['Megbízható platformon hirdetve', `${property.size_sqm || 'Ismeretlen'} m² lakótér`, `${property.rooms || 'Ismeretlen'} szoba elérhető`, 'A helyszín megközelíthetőnek tűnik'],
    cons: isEn
      ? ['Physical inspection needed', 'Structural condition unknown from listing', 'Utility costs not verified', 'Neighborhood noise levels unknown']
      : ['Személyes megtekintés szükséges', 'Szerkezeti állapot ismeretlen a hirdetésből', 'Rezsiköltségek nem ellenőrzöttek', 'Környék zajszintje ismeretlen'],
    inspectionPriorities: isEn
      ? ['Check roof condition and attic', 'Inspect foundation and walls for cracks', 'Test electrical system and plumbing', 'Check for moisture/mold in basement', 'Verify heating system efficiency']
      : ['Tető és padlástér ellenőrzése', 'Alap és falak repedésvizsgálata', 'Elektromos rendszer és vízvezeték tesztelése', 'Pince nedvesség/penész vizsgálata', 'Fűtési rendszer hatékonyságának ellenőrzése'],
    renovationEstimate: property.price ? `${Math.round(property.price * 0.05).toLocaleString()} - ${Math.round(property.price * 0.15).toLocaleString()} Ft` : 'N/A',
    investmentScore: 6,
    recommendation: isEn
      ? 'Consider — Schedule a physical inspection to verify the condition and negotiate based on findings.'
      : 'Megfontolandó — Egyeztessen személyes megtekintést az állapot ellenőrzéséhez és az eredmények alapján tárgyaljon.',
    _demo: true,
  };
}

function generateDemoProperty(url, _listingId) {
  const cities = ['Budapest', 'Debrecen', 'Szeged', 'Pécs', 'Győr'];
  const streets = ['Fő utca', 'Kossuth Lajos utca', 'Petőfi Sándor utca', 'Rákóczi út', 'Széchenyi tér'];
  const city = cities[Math.floor(Math.random() * cities.length)];
  const street = streets[Math.floor(Math.random() * streets.length)];
  const num = Math.floor(Math.random() * 100) + 1;
  const price = (Math.floor(Math.random() * 80) + 15) * 1000000;
  const sqm = Math.floor(Math.random() * 150) + 50;
  const rooms = Math.floor(Math.random() * 5) + 1;

  return {
    url,
    title: `${rooms} szobás családi ház, ${city} — ${street} ${num}`,
    price,
    priceText: `${(price / 1000000).toFixed(1)} M Ft`,
    location: `${city}, ${street} ${num}.`,
    city,
    sizeSqm: sqm,
    rooms,
    description: `Eladó ${rooms} szobás, ${sqm} m² alapterületű családi ház ${city} városban, a ${street} ${num}. szám alatt. Az ingatlan jó állapotú, felújított, csendes környezetben található. Kert, garázs és pince tartozik hozzá.`,
    propertyType: 'Családi ház',
    imageUrls: [
      'https://images.unsplash.com/photo-1568605114967-8130f3a36994?w=800',
      'https://images.unsplash.com/photo-1570129477492-45c003edd2be?w=800',
      'https://images.unsplash.com/photo-1564013799919-ab600027ffc6?w=800',
      'https://images.unsplash.com/photo-1576941089067-2de3c901e126?w=800',
      'https://images.unsplash.com/photo-1600596542815-ffad4c1539a9?w=800',
      'https://images.unsplash.com/photo-1600585154340-be6161a56a0c?w=800',
    ],
    scrapedData: {
      parameters: {
        'Alapterület': `${sqm} m²`,
        'Szobák száma': `${rooms}`,
        'Építés éve': `${Math.floor(Math.random() * 40) + 1980}`,
        'Fűtés': 'Gáz (cirkó)',
        'Állapot': 'Felújított',
        'Energetikai besorolás': ['A+', 'A', 'B', 'C', 'D'][Math.floor(Math.random() * 5)],
        'Telek méret': `${sqm + Math.floor(Math.random() * 500)} m²`,
        'Emelet': 'Földszint',
        'Parkolás': 'Garázs',
        'Kilátás': 'Kertre néző',
      }
    }
  };
}

function generateDemoCityListings(city) {
  const results = [];
  const count = Math.floor(Math.random() * 8) + 5;
  for (let i = 0; i < count; i++) {
    const price = (Math.floor(Math.random() * 80) + 15) * 1000000;
    const sqm = Math.floor(Math.random() * 150) + 50;
    const rooms = Math.floor(Math.random() * 5) + 1;
    results.push({
      url: `https://ingatlan.com/demo/${city.toLowerCase()}-${i + 1}`,
      title: `${rooms} szobás ház, ${city} — ${sqm} m²`,
      priceText: `${(price / 1000000).toFixed(1)} M Ft`,
      price,
      location: `${city}, Demo utca ${i + 1}.`,
    });
  }
  return results;
}

function generateDemoCityInfo(city) {
  const cityData = {
    'Budapest': { population: 1752286, gdpInfo: 'GDP per capita: ~$42,000 (highest in Hungary)', securityInfo: 'Generally safe, some pickpocket risk in tourist areas. Police presence: Good.', infrastructure: 'Excellent public transport (Metro, BKK), hospitals, universities, international airport.', currentMayor: 'Karácsony Gergely (since 2019)', previousMayor: 'Tarlós István (2010-2019)', generalInfo: 'Capital city of Hungary. Cultural, economic, and political center. UNESCO World Heritage sites along the Danube.' },
    'Debrecen': { population: 201981, gdpInfo: 'GDP per capita: ~$18,000. Growing economic center.', securityInfo: 'Low crime rate. Safe residential areas.', infrastructure: 'University city, airport, modern tram system, hospitals.', currentMayor: 'Papp László (since 2014)', previousMayor: 'Kósa Lajos (2006-2014)', generalInfo: 'Second largest city in Hungary. Known for Debrecen University and the Reformed Great Church.' },
    'Szeged': { population: 160766, gdpInfo: 'GDP per capita: ~$16,000. University-driven economy.', securityInfo: 'Very safe city with low crime rates.', infrastructure: 'University of Szeged, tram network, close to Serbian border.', currentMayor: 'Botka László (since 2002)', previousMayor: 'Lippai Pál (1994-2002)', generalInfo: 'City of Sunshine. Known for paprika, salami, and the Szeged Open Air Festival.' },
    'Pécs': { population: 142873, gdpInfo: 'GDP per capita: ~$14,000. Cultural economy.', securityInfo: 'Safe city, moderate crime rate.', infrastructure: 'University city, cultural capital 2010, good road connections.', currentMayor: 'Péterffy Attila (since 2019)', previousMayor: 'Páva Zsolt (2009-2019)', generalInfo: 'European Capital of Culture 2010. Known for Zsolnay porcelain and early Christian necropolis.' },
    'Győr': { population: 132038, gdpInfo: 'GDP per capita: ~$25,000. Industrial center (Audi).', securityInfo: 'Very safe, low crime rate.', infrastructure: 'Audi factory, university, good highway connections to Vienna and Budapest.', currentMayor: 'Dézsi Csaba András (since 2019)', previousMayor: 'Borkai Zsolt (2006-2019)', generalInfo: 'One of the wealthiest cities in Hungary. Known for Audi factory, Baroque old town.' },
  };

  const defaultData = { population: Math.floor(Math.random() * 100000) + 20000, gdpInfo: 'Regional economic center', securityInfo: 'Moderate crime rate, generally safe residential areas.', infrastructure: 'Basic public services, schools, healthcare available.', currentMayor: 'Information pending', previousMayor: 'Information pending', generalInfo: `${city} is a Hungarian city with local cultural heritage and community.` };

  const data = cityData[city] || defaultData;
  return {
    ...data,
    extraData: {
      county: city === 'Budapest' ? 'Pest megye' : 'County information pending',
      nearestAirport: city === 'Budapest' ? 'Budapest Liszt Ferenc (BUD)' : 'Regional airport',
      averageTemperature: '10.5°C',
      educationFacilities: 'Universities, secondary schools available',
    }
  };
}

module.exports = router;
