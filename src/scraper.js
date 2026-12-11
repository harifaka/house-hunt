/**
 * Scraper service for ingatlan.com property listings.
 * Uses built-in fetch (Node 18+) and cheerio for HTML parsing.
 */
const cheerio = require('cheerio');
const { pageHeaders } = require('./http-headers');

const SITE_EXTRACTORS = new Map();

class HeuristicExtractor {
  extract($, url) {
    const structuredData = readJsonLd($);
    const bodyText = $('body').text().replace(/\s+/g, ' ').trim();
    const parameters = readParameters($);
    const structured = getStructuredFields(structuredData);
    const metadata = readOpenGraph($);
    const title = metadata.title || $('h1').first().text().trim() || $('title').text().split('|')[0].trim();
    const location = findLabeledText(bodyText, /(?:hely|lokáció|cím|location|address)\s*(?::|-)?\s*([^|;]{3,100})/i);
    const priceText = findPrice(bodyText);
    const areaText = findLabeledMeasure(bodyText, /(?:alapterület|lakóterület|floor\s*area|living\s*area)/i);
    const lotText = findLabeledMeasure(bodyText, /(?:telekterület|telek\s*mérete|lot\s*size|plot\s*size)/i);
    const roomsText = findLabeledNumber(bodyText, /(?:szobák?|szobás|number\s*of\s*rooms)/i);

    return {
      url,
      title: structured.name || title || 'Untitled Property',
      price: structured.price ?? parsePrice(priceText || metadata.description),
      priceText: priceText || (structured.price != null ? String(structured.price) : null),
      location: structured.location || location || null,
      city: extractCity(structured.location || location),
      sizeSqm: structured.sizeSqm ?? parseArea(areaText) ?? findAnyArea(bodyText),
      lotSizeSqm: structured.lotSizeSqm ?? parseArea(lotText),
      rooms: structured.rooms ?? parseRooms(roomsText) ?? findAnyRooms(bodyText),
      description: structured.description || metadata.description || $('meta[name="description"]').attr('content') || null,
      propertyType: structured.propertyType || null,
      listingId: getListingId(url),
      imageUrls: collectImageUrls($, structuredData, metadata.image, { baseUrl: url, html: $.html() }),
      parameters,
      structuredData,
    };
  }
}

class IngatlanComExtractor extends HeuristicExtractor {
  extract($, url) {
    const result = super.extract($, url);
    const listingData = readDataJson($, '[data-details-page--moneycheck-listing-data-value]');
    const listing = getStructuredFields(listingData);
    const priceHuf = listingData?.priceHuf?.amount;
    const listingPrice = priceHuf == null ? listing.price : parsePrice(priceHuf) / 100;
    const visiblePrice = parsePrice(result.priceText);

    result.title = listing.name || result.title;
    result.price = visiblePrice ?? listingPrice ?? result.price;
    result.priceText = result.priceText || (listingPrice != null ? String(listingPrice) : null);
    result.location = listing.location || $('h1 > span').first().text().trim() || result.location;
    result.city = extractCity(result.location);
    result.sizeSqm = listing.sizeSqm ?? result.sizeSqm;
    result.lotSizeSqm = listing.lotSizeSqm ?? result.lotSizeSqm;
    result.rooms = listing.rooms ?? result.rooms;
    const fullDescription = $('#listing-description').first().clone();
    fullDescription.find('br').replaceWith('\n');
    result.description = fullDescription.text().trim() || listing.description || result.description;
    const galleryVariants = collectIngatlanGalleryVariants($, url);
    if (galleryVariants.length > 0) {
      result.imageVariants = galleryVariants;
      result.imageUrls = galleryVariants.map((variant) => variant.full);
    } else {
      result.imageVariants = (result.imageUrls || []).map((imageUrl) => ({
        key: imageUrl,
        thumb: imageUrl,
        full: imageUrl,
        caption: ''
      }));
    }
    result.parameters = { ...result.parameters, ...readLabeledFields(listingData) };
    result.structuredData = listingData || result.structuredData;
    return result;
  }
}

function registerExtractor(hostname, extractor) {
  SITE_EXTRACTORS.set(hostname.toLowerCase(), extractor);
}

registerExtractor('ingatlan.com', new IngatlanComExtractor());

function getExtractor(url) {
  if (!url) return new HeuristicExtractor();
  let hostname;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return new HeuristicExtractor();
  }
  for (const [domain, extractor] of SITE_EXTRACTORS) {
    if (hostname === domain || hostname.endsWith(`.${domain}`)) return extractor;
  }
  return new HeuristicExtractor();
}

/**
 * Fetch HTML from a URL with a browser-like user agent.
 */
async function fetchPage(url) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const resp = await fetch(url, {
        headers: pageHeaders(url),
        redirect: 'follow',
        cache: 'no-store'
      });
      if ((resp.status === 429 || resp.status >= 500) && attempt === 0) {
        await new Promise(resolve => setTimeout(resolve, 800 + Math.random() * 900));
        continue;
      }
      if (resp.status === 403 && new URL(url).hostname.endsWith('ingatlan.com')) {
        throw new Error('Ingatlan.com denied the request (403 Forbidden). The listing HTML is unavailable to the scraper; check the URL or use an authorized data source.');
      }
      if (!resp.ok) {
        throw new Error(`Failed to fetch ${url}: ${resp.status} ${resp.statusText}`);
      }
      return resp.text();
    } catch (error) {
      lastError = error;
      if (attempt > 0) throw error;
      await new Promise(resolve => setTimeout(resolve, 600 + Math.random() * 700));
    }
  }
  throw lastError;
}

/**
 * Scrape a single property listing from ingatlan.com.
 * Extracts title, price, location, size, rooms, description, images, and other details.
 */
async function scrapeProperty(url) {
  const html = await fetchPage(url);
  return extractProperty(html, url);
}

function extractProperty(html, url) {
  const $ = cheerio.load(html);
  const propertyUrl = resolvePropertyUrl($, url);
  const imageBaseUrl = propertyUrl || (/ingatlan\.com/i.test(html) ? 'https://ingatlan.com/' : null);
  const property = getExtractor(imageBaseUrl).extract($, imageBaseUrl);
  property.url = propertyUrl;
  property.listingId = getListingId(propertyUrl);
  if (!Array.isArray(property.imageVariants) || property.imageVariants.length === 0) {
    property.imageVariants = (property.imageUrls || []).map((imageUrl) => ({
      key: imageUrl,
      thumb: imageUrl,
      full: imageUrl,
      caption: ''
    }));
  } else {
    property.imageUrls = property.imageVariants.map((variant) => variant.full);
  }
  return property;
}

function readOpenGraph($) {
  const get = (property) => $(`meta[property="og:${property}"]`).attr('content')
    || $(`meta[name="og:${property}"]`).attr('content')
    || null;
  return { title: get('title'), description: get('description'), image: get('image') };
}

function readJsonLd($) {
  const documents = [];
  $('script[type="application/ld+json"]').each(function () {
    try { documents.push(JSON.parse($(this).text())); } catch (_error) { /* Ignore invalid JSON-LD. */ }
  });
  return documents.length ? documents : null;
}

function readDataJson($, selector) {
  const attribute = selector.match(/^\[([^\]]+)\]/)?.[1];
  const raw = attribute ? $(selector).first().attr(attribute) : null;
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (_error) { return null; }
}

function getStructuredFields(data) {
  const fields = { name: null, price: null, location: null, sizeSqm: null, lotSizeSqm: null, rooms: null, description: null, propertyType: null };
  const visit = (value, parentKey = '') => {
    if (Array.isArray(value)) {
      value.forEach(item => visit(item, parentKey));
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      const normalized = normalizeKey(key);
      const scalar = typeof item === 'object' && item !== null
        ? item.value ?? item.name ?? item.text ?? item.url
        : item;
      if (fields.name == null && /^(name|headline|title|titletext)$/.test(normalized) && typeof scalar === 'string') fields.name = scalar;
      if (fields.location == null && /^(address|location|addresslocality|formattedaddress)$/.test(normalized)) fields.location = typeof scalar === 'string' ? scalar : formatAddress(item);
      if (fields.price == null && /^(price|pricevalue|amount|vetelar|ar)$/.test(normalized)) fields.price = parsePrice(scalar);
      if (fields.sizeSqm == null && /^(floorsize|floorarea|livingarea|alapterulet|size|areainSqm|aream2)$/.test(normalized)) fields.sizeSqm = parseArea(scalar);
      if (fields.lotSizeSqm == null && /^(lotsize|plotsize|telekterulet|telekm2)$/.test(normalized)) fields.lotSizeSqm = parseArea(scalar);
      if (fields.rooms == null && /^(numberofrooms|rooms|roomcount|szobak|szobaszam)$/.test(normalized)) fields.rooms = parseRooms(scalar);
      if (fields.description == null && normalized === 'description' && typeof scalar === 'string') fields.description = scalar;
      if (fields.propertyType == null && /^(propertytype|realestatetype)$/.test(normalized) && typeof scalar === 'string') fields.propertyType = scalar;
      visit(item, key);
    }
    if (value['@type'] === 'Offer' && fields.price == null) fields.price = parsePrice(value.price);
    if (value.address && fields.location == null) fields.location = formatAddress(value.address);
  };
  visit(data);
  return fields;
}

function normalizeKey(value) {
  return String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function formatAddress(address) {
  if (typeof address === 'string') return address;
  if (!address || typeof address !== 'object') return null;
  return [address.streetAddress, address.addressLocality, address.addressRegion].filter(Boolean).join(', ') || null;
}

function readParameters($) {
  const parameters = {};
  $('tr, dt, li, [class*="parameter"], [class*="feature"]').each(function () {
    const text = $(this).text().replace(/\s+/g, ' ').trim();
    const cells = $(this).children('th, td, dd').map((_, node) => $(node).text().trim()).get();
    if (cells.length >= 2 && cells[0] && cells[cells.length - 1]) parameters[cells[0]] = cells[cells.length - 1];
    else if ($(this).is('dt') && text) parameters[text] = $(this).next('dd').text().trim();
  });
  return parameters;
}

function readLabeledFields(data) {
  const result = {};
  const visit = (value) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== 'object') return;
    const label = value.label || value.name || value.title || value.key;
    const content = value.value ?? value.valueText ?? value.content;
    if (typeof label === 'string' && content != null) result[label] = String(content);
    Object.values(value).forEach(visit);
  };
  visit(data);
  return result;
}

function findLabeledText(text, pattern) {
  const match = text.match(pattern);
  return match ? match[1].trim() : null;
}

function findLabeledMeasure(text, labelPattern) {
  const match = text.match(new RegExp(`${labelPattern.source}[^\\d]{0,24}(\\d+(?:[.,]\\d+)?)\\s*(?:m2|m²|nm|négyzetméter)?`, 'i'));
  return match ? match[1] : null;
}

function findLabeledNumber(text, labelPattern) {
  const match = text.match(new RegExp(`${labelPattern.source}[^\\d]{0,16}(\\d+(?:[.,]\\d+)?)`, 'i'));
  return match ? match[1] : null;
}

function findAnyArea(text) {
  const match = text.match(/(\d+(?:[.,]\d+)?)\s*(?:m2|m²|nm|négyzetméter)\b/i);
  return match ? Number(match[1].replace(',', '.')) : null;
}

function findAnyRooms(text) {
  const match = text.match(/(\d+(?:[.,]\d+)?)\s*(?:szoba|szobás|fél\s+szoba)\b/i);
  return match ? Number(match[1].replace(',', '.')) : null;
}

function findPrice(text) {
  const match = text.match(/\d{1,3}(?:[.,\s]\d{3})+(?:[.,]\d+)?\s*(?:M\s*Ft|millió\s*Ft|Ft|HUF)|\d+(?:[.,]\d+)?\s*(?:M\s*Ft|millió\s*Ft|Ft|HUF)/i);
  return match ? match[0].trim() : null;
}

function parseArea(value) {
  if (value == null) return null;
  const match = String(value).match(/\d+(?:[.,]\d+)?/);
  return match ? Number(match[0].replace(',', '.')) : null;
}

function parseRooms(value) {
  if (value == null) return null;
  const match = String(value).match(/\d+(?:[.,]\d+)?/);
  return match ? Number(match[0].replace(',', '.')) : null;
}

const IMAGE_EXTENSION = /\.(?:jpe?g|png|webp|avif|gif|bmp)(?:[?#]|$)/i;
const IMAGE_URL_IN_TEXT = /(?:https?:)?\/\/[^\s"'<>()\\]+?\.(?:jpe?g|png|webp|avif|gif|bmp)(?:\?[^\s"'<>()\\]*)?/gi;
const IMAGE_URL_IN_QUOTES = /["']((?:https?:)?\/\/[^"']+?\.(?:jpe?g|png|webp|avif|gif|bmp)(?:\?[^"']*)?)["']/gi;
const RELATIVE_IMAGE_IN_QUOTES = /["']([^"']+?\.(?:jpe?g|png|webp|avif|gif|bmp)(?:\?[^"']*)?)["']/gi;
const TRACKING_IMAGE = /(?:logo|icon|sprite|pixel|spacer|placeholder|avatar|banner|advert|tracking|analytics|doubleclick|facebook|favicon|transparent|blank|1x1|2x2|spinner|news-card|wp-content|animation|share|social)/i;
const DECORATIVE_CONTEXT = /(?:logo|icon|avatar|social|share|sprite|badge|banner|news-card|wp-content|favicon|animation|menu|breadcrumb|nav|header|footer)/i;
const KNOWN_IMAGE_HOST = /(^|\.)(?:img|images|cdn|static|media|photo|photos|cloudfront|akamai|imgix|unsplash)\.[a-z0-9.-]+$/i;
const INGATLAN_PAGE_HOST = /(^|\.)ingatlan\.com$/i;
const INGATLAN_GALLERY_HOST = /^(?:ip|img|images)\.ingatlancdn\.com$/i;
const IMAGE_ATTRIBUTES = [
  'src', 'data-src', 'data-original', 'data-lazy', 'data-lazy-src',
  'data-url', 'data-image', 'data-flickity-lazyload', 'data-cropped',
  'data-zoom', 'data-full', 'data-large', 'data-highres'
];

function isIngatlanPage(url) {
  if (!url) return false;
  try {
    return INGATLAN_PAGE_HOST.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isBlockedImageHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === 'assets.ingatlancdn.com' || host === 'ot.ingatlancdn.com') return true;
  return ['facebook.com', 'twitter.com', 'x.com', 'instagram.com', 'youtube.com',
    'linkedin.com', 'pinterest.com', 'google.com', 'gstatic.com',
    'adverticum.net', 'doubleclick.net', 'money.hu'].some(domain => host === domain || host.endsWith(`.${domain}`))
    || host.endsWith('.cloudfront.net');
}

function isIngatlanGalleryUrl(value) {
  try {
    const url = new URL(value);
    return INGATLAN_GALLERY_HOST.test(url.hostname)
      && !DECORATIVE_CONTEXT.test(url.pathname);
  } catch {
    return false;
  }
}

function isDecorativeElement($, element) {
  const node = $(element);
  const width = Number(node.attr('width'));
  const height = Number(node.attr('height'));
  if ((Number.isFinite(width) && width > 0 && width < 100)
    || (Number.isFinite(height) && height > 0 && height < 100)) return true;
  const context = [
    node.attr('class'), node.attr('id'), node.attr('alt'),
    node.parent().attr('class'),
    node.parents().slice(0, 3).map((_, parent) => $(parent).attr('class')).get().join(' ')
  ].filter(Boolean).join(' ');
  return DECORATIVE_CONTEXT.test(context);
}

function decodeIngatlanKey(url) {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    const encoded = parts.find((part) => /^eyJ[A-Za-z0-9_-]+={0,2}$/.test(part));
    if (encoded) {
      try {
        const decoded = Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
        const payload = JSON.parse(decoded);
        if (payload && payload.key) return payload.key;
      } catch {
        // Fall through to the path-based key.
      }
    }
    const match = parsed.pathname.match(/^\/resize\/[^/]+\/[^/]+\/[^/]+\/(.+)$/);
    return match ? match[1] : parsed.pathname;
  } catch {
    return String(url);
  }
}

function ingatlanVariantSize(url) {
  const match = String(url).match(/\/resize\/[^/]+\/(\d+)x(\d+)\//i);
  return match ? Number(match[1]) * Number(match[2]) : 0;
}

function collectIngatlanGalleryVariants($, baseUrl) {
  const entries = [];
  const add = (value, caption = '') => {
    const normalized = normalizeUrl(value, baseUrl);
    if (normalized && isIngatlanGalleryUrl(normalized)) {
      entries.push({ url: normalized, caption: String(caption || '').trim() });
    }
  };
  const visit = (value, inheritedCaption = '') => {
    if (Array.isArray(value)) return value.forEach((item) => visit(item, inheritedCaption));
    if (typeof value === 'string') {
      add(value, inheritedCaption);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const caption = value.caption || value.alt || value.title || value.description || inheritedCaption || '';
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && /^(url|src|image|images|imageurl|href|sourceurl|original(?:url)?|full(?:url)?|large(?:url)?|highresolution(?:url)?|thumbnail(?:url)?)$/i.test(key)) {
        add(item, caption);
      } else if (item && typeof item === 'object') {
        visit(item, caption);
      }
    }
  };

  $('[data-details-page--gallery-elements-value], [data-gallery-elements-value], [data-gallery], [data-photos], [data-images]').each(function () {
    for (const attribute of ['data-details-page--gallery-elements-value', 'data-gallery-elements-value', 'data-gallery', 'data-photos', 'data-images']) {
      const raw = $(this).attr(attribute);
      if (!raw) continue;
      try {
        visit(JSON.parse(raw));
      } catch {
        for (const match of decodeImageText(raw).matchAll(/(?:https?:)?\/\/(?:ip|img|images)\.ingatlancdn\.com\/[^"'\\\s<>]+/gi)) {
          add(match[0]);
        }
      }
    }
  });

  $('script').each(function () {
    const text = $(this).html() || '';
    if (!/ingatlancdn|gallery/i.test(text)) return;
    try {
      visit(JSON.parse(text));
    } catch {
      for (const match of decodeImageText(text).matchAll(/(?:https?:)?\/\/(?:ip|img|images)\.ingatlancdn\.com\/[^"'\\\s<>]+/gi)) {
        add(match[0]);
      }
    }
  });

  const rawHtml = decodeImageText($.html());
  for (const match of rawHtml.matchAll(/(?:https?:)?\/\/(?:ip|img|images)\.ingatlancdn\.com\/[^"'\\\s<>]+/gi)) {
    add(match[0]);
  }

  const altByUrl = new Map();
  $('img[alt]').each(function () {
    const alt = String($(this).attr('alt') || '').trim();
    if (!alt) return;
    for (const attribute of ['src', 'data-src', 'data-original']) {
      const normalized = normalizeUrl($(this).attr(attribute), baseUrl);
      if (normalized) altByUrl.set(normalized, alt);
    }
  });

  const groups = new Map();
  for (const entry of entries) {
    const key = decodeIngatlanKey(entry.url);
    if (!groups.has(key)) groups.set(key, { key, urls: [], caption: '' });
    const group = groups.get(key);
    if (!group.urls.includes(entry.url)) group.urls.push(entry.url);
    if (!group.caption && entry.caption) group.caption = entry.caption;
    if (!group.caption && altByUrl.has(entry.url)) group.caption = altByUrl.get(entry.url);
  }

  return [...groups.values()].map((group) => {
    const ordered = [...group.urls].sort((a, b) => ingatlanVariantSize(a) - ingatlanVariantSize(b));
    return {
      key: group.key,
      thumb: ordered[0],
      full: ordered[ordered.length - 1],
      caption: group.caption || ''
    };
  });
}

function collectImageUrls($, structuredData, ogImage, options = {}) {
  const baseUrl = options.baseUrl || resolveBaseUrl($, options.html || $.html());
  const rawHtml = options.html || $.html();
  const ingatlanPage = isIngatlanPage(baseUrl);
  const ingatlanGallery = collectIngatlanGalleryVariants($, baseUrl);
  if (ingatlanPage && ingatlanGallery.length > 0) {
    return ingatlanGallery.map((variant) => variant.full);
  }

  const images = [];
  const add = (value) => {
    const normalized = normalizeImageUrl(value, baseUrl);
    if (!normalized) return;
    if (ingatlanPage) {
      try {
        const host = new URL(normalized).hostname;
        if (isBlockedImageHost(host)) return;
      } catch {
        return;
      }
    }
    if (!images.includes(normalized)) images.push(normalized);
  };

  $('img, picture source').each(function () {
    if (isDecorativeElement($, this)) return;
    for (const attribute of IMAGE_ATTRIBUTES) add($(this).attr(attribute));
    for (const attribute of ['srcset', 'data-srcset', 'data-lazy-srcset']) {
      add(pickLargestSrcset($(this).attr(attribute)));
    }
    collectCssUrls($(this).attr('style')).forEach(add);
  });

  $('video[poster]').each(function () { add($(this).attr('poster')); });

  $('a[href]').each(function () {
    const href = $(this).attr('href');
    if (href && IMAGE_EXTENSION.test(href)) add(href);
  });

  $('meta[property="og:image"], meta[property="og:image:secure_url"], meta[name="twitter:image"], meta[itemprop="image"]').each(function () {
    add($(this).attr('content'));
  });
  $('link[rel="image_src"], link[rel="preload"][as="image"]').each(function () {
    add($(this).attr('href'));
  });

  $('[style]').each(function () { collectCssUrls($(this).attr('style')).forEach(add); });
  $('style').each(function () { collectCssUrls($(this).html()).forEach(add); });

  collectUrlsFromGallery(structuredData, baseUrl).forEach(add);
  add(ogImage);

  const decodedHtml = decodeImageText(rawHtml);
  for (const match of decodedHtml.matchAll(IMAGE_URL_IN_TEXT)) add(match[0]);
  for (const match of decodedHtml.matchAll(IMAGE_URL_IN_QUOTES)) add(match[1]);
  for (const match of decodedHtml.matchAll(RELATIVE_IMAGE_IN_QUOTES)) add(match[1]);

  return images;
}

function collectUrlsFromGallery(data, baseUrl = null) {
  const urls = [];
  const preferred = /original|full|high.?res|large|高清/i;
  const add = (value) => {
    const normalized = normalizeImageUrl(value, baseUrl);
    if (normalized && !urls.includes(normalized)) urls.push(normalized);
  };
  const visit = (value) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (typeof value === 'string') {
      add(value);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && /^(url|src|image|images|imageurl|href|sourceurl|original(?:url)?|full(?:url)?|large(?:url)?|highresolution(?:url)?|thumbnail(?:url)?)$/i.test(key)) {
        if (preferred.test(key)) urls.unshift(...(normalizeImageUrl(item, baseUrl) ? [normalizeImageUrl(item, baseUrl)] : []));
        else add(item);
      } else if (item && typeof item === 'object') {
        visit(item);
      }
    }
  };
  visit(data);
  return [...new Set(urls)];
}

function collectCssUrls(value) {
  const urls = [];
  if (!value) return urls;
  const pattern = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;
  let match;
  while ((match = pattern.exec(value)) !== null) {
    if (match[2]) urls.push(match[2]);
  }
  return urls;
}

function pickLargestSrcset(value) {
  if (!value) return null;
  const entries = value.split(',').map((part) => {
    const pieces = part.trim().split(/\s+/);
    const url = pieces[0];
    const descriptor = pieces[1] || '';
    const size = parseFloat(descriptor) || 0;
    return { url, size };
  }).filter((entry) => entry.url && !/^data:/i.test(entry.url));
  if (entries.length === 0) return null;
  entries.sort((a, b) => b.size - a.size);
  return entries[0].url;
}

function decodeImageText(value) {
  return String(value || '')
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/gi, '&')
    .replace(/&#x2F;/gi, '/')
    .replace(/&#47;/g, '/')
    .replace(/&quot;/gi, '"')
    .replace(/^['"]|['"]$/g, '')
    .trim();
}

function normalizeUrl(value, baseUrl) {
  let text = decodeImageText(value);
  if (!text) return null;
  text = text.replace(/^url\(\s*/i, '').replace(/\s*\)$/i, '').replace(/^['"]|['"]$/g, '');
  if (/^(?:data|blob|javascript|mailto):/i.test(text)) return null;
  if (text.startsWith('//')) text = `https:${text}`;
  try {
    const url = new URL(text, baseUrl || undefined);
    if (!/^https?:$/.test(url.protocol)) return null;
    if (url.username || url.password) return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

function normalizeImageUrl(value, baseUrl) {
  const resolved = normalizeUrl(value, baseUrl);
  if (!resolved) return null;
  try {
    const url = new URL(resolved);
    if (url.protocol === 'http:') url.protocol = 'https:';
    const text = url.toString();
    return isPropertyImage(text) ? text : null;
  } catch {
    return null;
  }
}

function isPropertyImage(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return false;
  if (/\.(?:svg)(?:[?#]|$)/i.test(value)) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (isBlockedImageHost(url.hostname)) return false;
  if (INGATLAN_GALLERY_HOST.test(url.hostname)) return !DECORATIVE_CONTEXT.test(url.pathname);
  if (TRACKING_IMAGE.test(url.pathname)) return false;
  if (IMAGE_EXTENSION.test(url.pathname)) return true;
  if (INGATLAN_PAGE_HOST.test(url.hostname)) return false;
  return KNOWN_IMAGE_HOST.test(url.hostname)
    || /(?:^|\/)(?:image|images|photo|photos|gallery|media|uploads?)\//i.test(url.pathname);
}

function resolvePropertyUrl($, explicitUrl) {
  const explicit = normalizeUrl(explicitUrl, null);
  const candidates = [
    explicit,
    $('link[rel="canonical"]').attr('href'),
    $('meta[property="og:url"]').attr('content'),
    $('meta[name="twitter:url"]').attr('content')
  ];
  for (const candidate of candidates) {
    const resolved = normalizeUrl(candidate, explicit);
    if (resolved) return resolved;
  }
  return explicit;
}

function resolveBaseUrl($, html, explicitUrl) {
  const propertyUrl = resolvePropertyUrl($, explicitUrl);
  if (propertyUrl) return propertyUrl;
  const baseHref = normalizeUrl($('base[href]').attr('href'), normalizeUrl(explicitUrl, null));
  if (baseHref) return baseHref;
  if (/ingatlan\.com/i.test(html)) return 'https://ingatlan.com/';
  return null;
}

function getListingId(url) {
  if (!url) return null;
  const match = url.match(/(\d+)(?:\?|$|#)/);
  return match ? match[1] : url.split('/').filter(Boolean).pop() || null;
}

/**
 * Search for properties in a city on ingatlan.com.
 * Returns an array of listing URLs and basic info.
 */
async function searchCity(cityName, maxPages) {
  const maxP = maxPages || 1;
  const slug = cityName.toLowerCase().replace(/\s+/g, '-').replace(/[áà]/g, 'a').replace(/[éè]/g, 'e')
    .replace(/[íì]/g, 'i').replace(/[óòö]/g, 'o').replace(/[úùü]/g, 'u')
    .replace(/ő/g, 'o').replace(/ű/g, 'u');

  const results = [];

  for (let page = 1; page <= maxP; page++) {
    const searchUrl = `https://ingatlan.com/lista/elado+haz+${slug}${page > 1 ? '?page=' + page : ''}`;
    try {
      const html = await fetchPage(searchUrl);
      const $ = cheerio.load(html);

      // Extract listing cards
      $('[class*="listing"], [class*="result"] a[href*="/"], .listing-card, a.listing').each(function () {
        const link = $(this).attr('href') || $(this).find('a').first().attr('href');
        if (!link || !link.includes('/')) return;

        const fullUrl = link.startsWith('http') ? link : 'https://ingatlan.com' + link;
        const itemPrice = $(this).find('[class*="price"]').first().text().trim();
        const itemTitle = $(this).find('[class*="title"], h2, h3').first().text().trim();
        const itemLocation = $(this).find('[class*="address"], [class*="location"]').first().text().trim();

        let isIngatlanUrl = false;
        try {
          const parsed = new URL(fullUrl);
          isIngatlanUrl = parsed.hostname === 'ingatlan.com' || parsed.hostname === 'www.ingatlan.com';
        } catch { /* ignore invalid URLs */ }

        if (isIngatlanUrl && !results.some(r => r.url === fullUrl)) {
          results.push({
            url: fullUrl,
            title: itemTitle || null,
            priceText: itemPrice || null,
            price: parsePrice(itemPrice),
            location: itemLocation || null,
          });
        }
      });
    } catch (err) {
      console.error(`Error searching page ${page} for ${cityName}:`, err.message);
    }
  }

  return results;
}

/**
 * Parse a Hungarian price string to a number.
 * Handles formats like "45 000 000 Ft", "45M Ft", etc.
 */
function parsePrice(text) {
  if (!text) return null;
  if (typeof text === 'number') return Number.isFinite(text) ? text : null;
  const source = String(text).trim();

  const mMatch = source.match(/([\d.,]+)\s*(?:M|millió)\s*(?:Ft|HUF)?/i);
  if (mMatch) {
    return parseFloat(mMatch[1].replace(',', '.')) * 1000000;
  }

  const numStr = source.replace(/[^\d,.]/g, '');
  if (!numStr) return null;
  const lastSeparator = Math.max(numStr.lastIndexOf('.'), numStr.lastIndexOf(','));
  const decimalDigits = lastSeparator < 0 ? 0 : numStr.length - lastSeparator - 1;
  const normalized = decimalDigits > 0 && decimalDigits < 3
    ? `${numStr.slice(0, lastSeparator).replace(/[.,]/g, '')}.${numStr.slice(lastSeparator + 1)}`
    : numStr.replace(/[.,]/g, '');
  const num = parseFloat(normalized);
  return isNaN(num) ? null : num;
}

/**
 * Extract city name from a location string.
 */
function extractCity(location) {
  if (!location) return null;
  // Hungarian addresses typically have city at beginning or after district
  const parts = location.split(',').map(p => p.trim());
  // Return first meaningful part
  for (const part of parts) {
    const clean = part.replace(/^\d+\.?\s*ker\.?/i, '').trim();
    if (clean && clean.length > 1) return clean;
  }
  return parts[0] || null;
}

/**
 * Calculate average and median from an array of numbers.
 */
function calculatePriceStats(prices) {
  const valid = prices.filter(p => p != null && !isNaN(p) && p > 0);
  if (valid.length === 0) return { avg: 0, median: 0, count: 0, min: 0, max: 0 };

  const sorted = [...valid].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const avg = Math.round(sum / sorted.length);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0
    ? Math.round((sorted[mid - 1] + sorted[mid]) / 2)
    : sorted[mid];

  return {
    avg,
    median,
    count: sorted.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
  };
}

module.exports = {
  scrapeProperty,
  extractProperty,
  searchCity,
  calculatePriceStats,
  parsePrice,
  extractCity,
  fetchPage,
  HeuristicExtractor,
  IngatlanComExtractor,
  registerExtractor,
};
