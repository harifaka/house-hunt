const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const multer = require('multer');
const PDFDocument = require('pdfkit');
const cheerio = require('cheerio');
const { getDb } = require('../database');
const { scrapeProperty, extractProperty, searchCity, calculatePriceStats } = require('../scraper');
const { ingestImageUrls } = require('../image-ingest');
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
    const currentImages = await db.prepare('SELECT filename FROM house_images WHERE house_id = ?').all(houseId);
    const currentImageUrls = new Set(currentImages.map(image => image.filename));
    const imageUrls = [...new Set((Array.isArray(propertyImages) ? propertyImages : []).filter(imageUrl => {
      if (typeof imageUrl !== 'string') return false;
      if (/^\/images\/[A-Za-z0-9-]+$/.test(imageUrl) || imageUrl.startsWith('db:')) return true;
      try {
        const parsedUrl = new URL(imageUrl);
        return ['http:', 'https:'].includes(parsedUrl.protocol)
          && !['ingatlan.com', 'www.ingatlan.com'].includes(parsedUrl.hostname);
      } catch {
        return false;
      }
    }))];
    for (const [sortOrder, imageUrl] of imageUrls.entries()) {
      if (currentImageUrls.has(imageUrl)) continue;
      await db.prepare(
        'INSERT INTO house_images (id, house_id, filename, caption, sort_order) VALUES (?, ?, ?, ?, ?)'
      ).run(crypto.randomUUID(), houseId, imageUrl, null, sortOrder);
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
    const ingestion = await ingestImageUrls(data.imageUrls, {
      referer: data.url || url,
      maxImages: 60,
      budgetMs: 30000
    });
    data.imageUrls = ingestion.urls;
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
    const ingestion = await ingestImageUrls(data.imageUrls, {
      referer: data.url || url || 'https://ingatlan.com/',
      maxImages: 60,
      budgetMs: 30000
    });
    data.imageUrls = ingestion.urls;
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
    });

    let cityInfo = null;
    if (report.city_info_id) {
      cityInfo = await db.prepare('SELECT * FROM city_info WHERE id = ?').get(report.city_info_id);
      if (cityInfo) cityInfo.extraData = safeJsonParse(cityInfo.extra_data, {});
    }

    const reportData = safeJsonParse(report.report_data, {});
    const labels = lang === 'en'
      ? { title: 'Property Comparison Report', city: 'City', price: 'Price', size: 'Size', rooms: 'Rooms', avg: 'Average Price', median: 'Median Price', analysis: 'Pre-Inspection Analysis', generated: 'Generated', location: 'Location', overview: 'Market Overview', properties: 'Properties', population: 'Population', security: 'Security', infrastructure: 'Infrastructure', mayor: 'Mayor', generalInfo: 'General Info' }
      : { title: 'Ingatlan összehasonlító jelentés', city: 'Város', price: 'Ár', size: 'Méret', rooms: 'Szobák', avg: 'Átlagár', median: 'Medián ár', analysis: 'Előzetes szemle elemzés', generated: 'Generálva', location: 'Helyszín', overview: 'Piaci áttekintés', properties: 'Ingatlanok', population: 'Lakosság', security: 'Biztonság', infrastructure: 'Infrastruktúra', mayor: 'Polgármester', generalInfo: 'Általános információ' };

    const doc = new PDFDocument({ size: 'A4', margin: 50, bufferPages: true });
    const filename = (report.title || 'report').replace(/[^a-zA-Z0-9_-]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.pdf"`);
    doc.pipe(res);

    // Title page
    doc.fontSize(28).text(labels.title, { align: 'center' });
    doc.moveDown(1);
    doc.fontSize(20).text(report.title, { align: 'center' });
    doc.moveDown(0.5);
    if (report.city) {
      doc.fontSize(14).text(`${labels.city}: ${report.city}`, { align: 'center' });
    }
    doc.moveDown(0.5);
    doc.fontSize(12).text(`${labels.generated}: ${new Date().toLocaleDateString(lang === 'en' ? 'en-US' : 'hu-HU')}`, { align: 'center' });
    doc.moveDown(1);
    doc.fontSize(12).text(`${labels.properties}: ${properties.length}`, { align: 'center' });

    // City info section
    if (cityInfo) {
      doc.addPage();
      doc.fontSize(20).text(`${report.city || cityInfo.city_name} — ${labels.overview}`, { underline: true });
      doc.moveDown(1);

      if (cityInfo.population) doc.fontSize(12).text(`${labels.population}: ${Number(cityInfo.population).toLocaleString()}`);
      if (cityInfo.gdp_info) doc.text(`GDP: ${cityInfo.gdp_info}`);
      if (cityInfo.security_info) doc.text(`${labels.security}: ${cityInfo.security_info}`);
      if (cityInfo.infrastructure) doc.text(`${labels.infrastructure}: ${cityInfo.infrastructure}`);
      if (cityInfo.current_mayor) doc.text(`${labels.mayor}: ${cityInfo.current_mayor}`);
      if (cityInfo.general_info) {
        doc.moveDown(0.5);
        doc.text(`${labels.generalInfo}: ${cityInfo.general_info}`);
      }

      doc.moveDown(1);
      if (reportData.priceStats) {
        doc.fontSize(14).text(labels.overview, { underline: true });
        doc.fontSize(12);
        doc.text(`${labels.avg}: ${Number(reportData.priceStats.avg || 0).toLocaleString()} Ft`);
        doc.text(`${labels.median}: ${Number(reportData.priceStats.median || 0).toLocaleString()} Ft`);
        doc.text(`Min: ${Number(reportData.priceStats.min || 0).toLocaleString()} Ft`);
        doc.text(`Max: ${Number(reportData.priceStats.max || 0).toLocaleString()} Ft`);
      }
    }

    // Property pages
    for (const prop of properties) {
      doc.addPage();
      doc.fontSize(18).text(prop.title || 'Property', { underline: true });
      doc.moveDown(0.5);
      doc.fontSize(12);
      if (prop.price) doc.text(`${labels.price}: ${Number(prop.price).toLocaleString()} Ft`);
      if (prop.location) doc.text(`${labels.location}: ${prop.location}`);
      if (prop.size_sqm) doc.text(`${labels.size}: ${prop.size_sqm} m²`);
      if (prop.rooms) doc.text(`${labels.rooms}: ${prop.rooms}`);
      if (prop.description) {
        doc.moveDown(0.5);
        doc.fontSize(10).text(prop.description.substring(0, 500));
      }

      // LLM Analysis
      if (prop.llmAnalysis) {
        doc.moveDown(1);
        doc.fontSize(14).text(labels.analysis, { underline: true });
        doc.fontSize(10);
        if (prop.llmAnalysis.summary) doc.text(prop.llmAnalysis.summary);
        if (prop.llmAnalysis.condition) doc.text(`Condition: ${prop.llmAnalysis.condition}`);
        if (prop.llmAnalysis.estimatedValue) doc.text(`Estimated Value: ${prop.llmAnalysis.estimatedValue}`);
        if (prop.llmAnalysis.pros && prop.llmAnalysis.pros.length > 0) {
          doc.moveDown(0.3);
          doc.text('Pros:');
          prop.llmAnalysis.pros.forEach(p => doc.text(`  + ${p}`));
        }
        if (prop.llmAnalysis.cons && prop.llmAnalysis.cons.length > 0) {
          doc.moveDown(0.3);
          doc.text('Cons:');
          prop.llmAnalysis.cons.forEach(c => doc.text(`  - ${c}`));
        }
      }
    }

    // Footer
    const pages = doc.bufferedPageRange();
    for (let i = 0; i < pages.count; i++) {
      doc.switchToPage(i);
      doc.fontSize(8).text(
        `House Hunt — ${report.title} — ${new Date().toISOString()}`,
        50, 780, { align: 'center', width: 495 }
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
    const sourceImages = (Array.isArray(scrapedData.imageSources) ? scrapedData.imageSources : [])
      .map(entry => entry && entry.source)
      .filter(value => typeof value === 'string' && /^https?:\/\//i.test(value));
    const candidates = [...new Set([...sourceImages, ...storedImages.filter(value => typeof value === 'string' && /^https?:\/\//i.test(value))])];

    if (candidates.length === 0) {
      return res.status(400).json({ error: 'No source image URLs available to refresh' });
    }

    const ingestion = await ingestImageUrls(candidates, {
      referer: property.url || 'https://ingatlan.com/',
      maxImages: 60,
      budgetMs: 30000
    });
    const nextData = {
      ...scrapedData,
      imageSources: ingestion.results,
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
