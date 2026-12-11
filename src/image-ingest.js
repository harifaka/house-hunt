/**
 * Failsafe remote-image ingestion.
 *
 * Saved listing pages often contain a mix of lazy attributes, srcsets, JSON
 * blobs and relative CDN URLs. This module downloads the best candidates with
 * browser-like headers, rejects private/unsafe targets, validates the bytes,
 * and stores them through image-service (R2 → imgbb → PostgreSQL image_blobs).
 *
 * A failed download never fails the import: the original URL is kept as a
 * fallback and the failure is recorded in scraped_data.imageSources.
 */

const dns = require('node:dns').promises;
const path = require('node:path');
const { storeImage } = require('./image-service');
const { imageHeaders } = require('./http-headers');

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 40 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const SAFE_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/bmp': '.bmp'
};

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isPrivateIp(ip) {
  if (!ip) return true;
  const value = String(ip).trim().toLowerCase();
  const isV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value);
  const isV6 = value.includes(':');
  if (!isV4 && !isV6) return false;
  if (isV6) {
    if (value === '::1' || value === '::') return true;
    if (value.startsWith('fe80:') || value.startsWith('fc') || value.startsWith('fd')) return true;
    const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return false;
  }
  const parts = value.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  return a === 0
    || a === 10
    || a === 127
    || a >= 224
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 198 && (b === 18 || b === 19));
}

function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host === 'metadata.google.internal'
    || host === '169.254.169.254';
}

async function assertPublicUrl(raw, cache, skipDnsCheck = false) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Invalid image URL');
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only http(s) image URLs are allowed');
  if (url.username || url.password) throw new Error('Image URL must not contain credentials');
  if (isPrivateHost(url.hostname) || isPrivateIp(url.hostname)) throw new Error('Private image host blocked');
  if (skipDnsCheck) return url;

  let addresses = cache.get(url.hostname);
  if (!addresses) {
    addresses = await dns.lookup(url.hostname, { all: true, verbatim: true });
    cache.set(url.hostname, addresses);
  }
  if (addresses.length === 0 || addresses.some(entry => isPrivateIp(entry.address))) {
    throw new Error('Image host resolves to a private address');
  }
  return url;
}

async function fetchWithRedirects(raw, headers, options = {}) {
  const cache = options.dnsCache || new Map();
  let current = raw;
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    const url = await assertPublicUrl(current, cache, options.skipDnsCheck === true);
    const response = await fetch(url, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs || 15000)
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) return response;
      current = new URL(location, url).toString();
      continue;
    }
    return response;
  }
  throw new Error('Too many image redirects');
}

function sniffImageMime(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buffer.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp';
  const ftyp = buffer.subarray(4, 12).toString('ascii');
  if (ftyp.startsWith('ftypavif') || ftyp.startsWith('ftypavis')) return 'image/avif';
  return null;
}

function filenameFor(url, mimetype) {
  const extension = MIME_EXT[mimetype] || '.img';
  let base = 'image';
  try {
    base = path.basename(new URL(url).pathname) || base;
  } catch {
    // Keep the default name.
  }
  return /\.[a-z0-9]{2,5}$/i.test(base) ? base.replace(/\.[a-z0-9]{2,5}$/i, extension) : `${base}${extension}`;
}

async function fetchImageBuffer(rawUrl, options = {}) {
  const referer = options.referer || 'https://ingatlan.com/';
  const response = await fetchWithRedirects(rawUrl, imageHeaders(referer), options);
  if (!response.ok) throw new Error(`Image download failed (HTTP ${response.status})`);

  const maxBytes = options.maxBytes || MAX_IMAGE_BYTES;
  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > maxBytes) throw new Error('Image exceeds the size limit');

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0) throw new Error('Empty image response');
  if (buffer.length > maxBytes) throw new Error('Image exceeds the size limit');

  const headerType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const detected = sniffImageMime(buffer);
  const mimetype = SAFE_MIME.has(headerType) ? headerType : detected;
  if (!mimetype || !SAFE_MIME.has(mimetype)) {
    throw new Error(`Unsupported image type (${headerType || 'unknown'})`);
  }
  return { buffer, mimetype, source: rawUrl };
}

/**
 * Download and persist image URLs with bounded concurrency, a total time budget
 * and per-image/total byte limits. Never throws for individual failures.
 */
async function ingestImageUrls(input, options = {}) {
  const sourceUrls = [...new Set((Array.isArray(input) ? input : [])
    .filter(value => typeof value === 'string' && /^https?:\/\//i.test(value.trim()))
    .map(value => value.trim()))];
  const maxImages = Math.max(0, Number(options.maxImages || 60));
  const list = sourceUrls.slice(0, maxImages);
  if (list.length === 0) {
    return { urls: [], results: [], stored: 0, failed: 0, bytes: 0 };
  }

  const concurrency = Math.max(1, Math.min(Number(options.concurrency || 4), list.length));
  const budgetMs = Number(options.budgetMs || 30000);
  const maxBytes = Number(options.maxBytes || MAX_IMAGE_BYTES);
  const maxTotalBytes = Number(options.maxTotalBytes || MAX_TOTAL_BYTES);
  const deadline = Date.now() + budgetMs;
  const dnsCache = new Map();
  const results = new Array(list.length);
  let cursor = 0;
  let stored = 0;
  let failed = 0;
  let bytes = 0;

  const worker = async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;

      const source = list[index];
      if (Date.now() > deadline) {
        failed += 1;
        results[index] = { source, ok: false, error: 'time budget exceeded' };
        continue;
      }
      await sleep(80 + Math.floor(Math.random() * 220));

      try {
        const image = await fetchImageBuffer(source, {
          referer: options.referer,
          timeoutMs: options.timeoutMs || 12000,
          maxBytes,
          dnsCache,
          skipDnsCheck: options.skipDnsCheck === true
        });
        if (bytes + image.buffer.length > maxTotalBytes) {
          throw new Error('total image byte budget exceeded');
        }
        bytes += image.buffer.length;
        const saved = await storeImage({
          buffer: image.buffer,
          originalname: filenameFor(source, image.mimetype),
          mimetype: image.mimetype,
          size: image.buffer.length
        });
        stored += 1;
        results[index] = { source, ok: true, url: saved.url, provider: saved.provider, bytes: image.buffer.length };
      } catch (error) {
        failed += 1;
        results[index] = { source, ok: false, error: error.message };
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const ordered = results.filter(Boolean);
  const urls = [];
  for (const result of ordered) {
    const value = result.ok ? result.url : result.source;
    if (value && !urls.includes(value)) urls.push(value);
  }
  return { urls, results: ordered, stored, failed, bytes };
}

/**
 * Download and persist thumb/full image pairs. This is used for ingatlan.com
 * gallery data, where the same photo appears at several resize sizes. The
 * thumbnail is stored separately from the full-resolution image so mobile
 * galleries can load the small one and the lightbox can open the large one.
 */
async function ingestImageVariants(input, options = {}) {
  const sourceVariants = [];
  const seen = new Set();
  for (const variant of Array.isArray(input) ? input : []) {
    const full = typeof variant?.full === 'string' ? variant.full.trim() : '';
    const thumb = typeof variant?.thumb === 'string' ? variant.thumb.trim() : full;
    if (!/^https?:\/\//i.test(full)) continue;
    const key = String(variant.key || full);
    if (seen.has(key)) continue;
    seen.add(key);
    sourceVariants.push({
      key,
      thumb: /^https?:\/\//i.test(thumb) ? thumb : full,
      full,
      caption: String(variant.caption || '').trim()
    });
  }
  const maxImages = Math.max(0, Number(options.maxImages || 60));
  const list = sourceVariants.slice(0, maxImages);
  if (list.length === 0) {
    return { variants: [], urls: [], results: [], stored: 0, failed: 0, bytes: 0 };
  }

  const concurrency = Math.max(1, Math.min(Number(options.concurrency || 3), list.length));
  const budgetMs = Number(options.budgetMs || 45000);
  const maxBytes = Number(options.maxBytes || MAX_IMAGE_BYTES);
  const maxTotalBytes = Number(options.maxTotalBytes || MAX_TOTAL_BYTES);
  const deadline = Date.now() + budgetMs;
  const dnsCache = new Map();
  const results = new Array(list.length);
  let cursor = 0;
  let stored = 0;
  let failed = 0;
  let bytes = 0;

  const downloadAndStore = async (url) => {
    const image = await fetchImageBuffer(url, {
      referer: options.referer,
      timeoutMs: options.timeoutMs || 12000,
      maxBytes,
      dnsCache,
      skipDnsCheck: options.skipDnsCheck === true
    });
    if (bytes + image.buffer.length > maxTotalBytes) {
      throw new Error('total image byte budget exceeded');
    }
    bytes += image.buffer.length;
    return storeImage({
      buffer: image.buffer,
      originalname: filenameFor(url, image.mimetype),
      mimetype: image.mimetype,
      size: image.buffer.length
    });
  };

  const worker = async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;
      const variant = list[index];
      if (Date.now() > deadline) {
        failed += 1;
        results[index] = {
          key: variant.key,
          thumb: variant.thumb,
          full: variant.full,
          caption: variant.caption,
          ok: false,
          error: 'time budget exceeded'
        };
        continue;
      }
      await sleep(60 + Math.floor(Math.random() * 180));

      let thumbStored = null;
      let fullStored = null;
      let thumbError = null;
      let fullError = null;

      if (variant.thumb === variant.full) {
        try {
          fullStored = await downloadAndStore(variant.full);
          thumbStored = fullStored;
        } catch (error) {
          fullError = error.message;
        }
      } else {
        const [thumbResult, fullResult] = await Promise.allSettled([
          downloadAndStore(variant.thumb),
          downloadAndStore(variant.full)
        ]);
        if (thumbResult.status === 'fulfilled') thumbStored = thumbResult.value;
        else thumbError = thumbResult.reason?.message || 'thumbnail download failed';
        if (fullResult.status === 'fulfilled') fullStored = fullResult.value;
        else fullError = fullResult.reason?.message || 'full image download failed';
      }

      if (thumbStored || fullStored) {
        stored += (thumbStored ? 1 : 0) + (fullStored && fullStored !== thumbStored ? 1 : 0);
        results[index] = {
          key: variant.key,
          thumb: (thumbStored || fullStored).url,
          full: (fullStored || thumbStored).url,
          caption: variant.caption,
          thumbSource: variant.thumb,
          fullSource: variant.full,
          ok: true,
          thumbProvider: thumbStored?.provider || null,
          fullProvider: fullStored?.provider || null,
          thumbBytes: thumbStored ? Number(thumbStored.size || 0) : 0,
          fullBytes: fullStored ? Number(fullStored.size || 0) : 0
        };
      } else {
        failed += 1;
        results[index] = {
          key: variant.key,
          thumb: variant.thumb,
          full: variant.full,
          caption: variant.caption,
          thumbSource: variant.thumb,
          fullSource: variant.full,
          ok: false,
          error: [thumbError, fullError].filter(Boolean).join('; ') || 'download failed'
        };
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const ordered = results.filter(Boolean);
  return {
    variants: ordered.map(({ key, thumb, full, caption }) => ({ key, thumb, full, caption })),
    urls: ordered.map((result) => result.full),
    results: ordered,
    stored,
    failed,
    bytes
  };
}

module.exports = {
  ingestImageUrls,
  ingestImageVariants,
  fetchImageBuffer,
  assertPublicUrl,
  isPrivateIp,
  sniffImageMime,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_BYTES
};
