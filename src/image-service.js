/**
 * Image and document storage.
 *
 * Order of preference:
 *   1. Cloudflare R2 when R2_* is configured (production scale).
 *   2. imgbb when IMGBB_API_KEY is injected by Zephyr.
 *   3. PostgreSQL/D1 `image_blobs` (self-contained fallback; always available
 *      with the service database, so uploads never depend on extra secrets).
 *
 * Uploads are held in memory by multer. Public URLs are absolute for R2/imgbb
 * and `/images/<id>` for the database fallback.
 */

const crypto = require('crypto');
const path = require('path');
const multer = require('multer');
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getDb } = require('./database');

const ALLOWED_MIME_TYPES = /^image\/(jpeg|png|gif|webp|bmp|svg\+xml)$/;
const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB
const DEFAULT_OBJECT_KEY_PREFIX = 'house-hunt/images';
const DB_IMAGE_PREFIX = 'db:';

let cachedClient = null;
let cachedClientSignature = '';

function getR2Config() {
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucketName = process.env.R2_BUCKET_NAME;
  const publicDomain = process.env.R2_PUBLIC_DOMAIN;

  const missing = [
    ['R2_ACCOUNT_ID', accountId],
    ['R2_ACCESS_KEY_ID', accessKeyId],
    ['R2_SECRET_ACCESS_KEY', secretAccessKey],
    ['R2_BUCKET_NAME', bucketName]
  ].filter(([, value]) => !value).map(([name]) => name);

  if (missing.length > 0) {
    throw new Error(
      `Cloudflare R2 is not configured. Missing environment variable(s): ${missing.join(', ')}. ` +
      'Set them in your environment (see .env.example) before uploading images.'
    );
  }

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucketName,
    publicDomain: normalizeDomain(publicDomain),
    endpoint: process.env.R2_ENDPOINT || `https://${accountId}.r2.cloudflarestorage.com`
  };
}

function isR2Configured() {
  try {
    getR2Config();
    return true;
  } catch {
    return false;
  }
}

function normalizeDomain(domain) {
  if (!domain) return '';
  const trimmed = String(domain).trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function getR2Client() {
  const config = getR2Config();
  const signature = `${config.endpoint}|${config.accessKeyId}|${config.secretAccessKey}`;
  if (!cachedClient || cachedClientSignature !== signature) {
    cachedClient = new S3Client({
      region: 'auto',
      endpoint: config.endpoint,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey
      },
      // R2 requires path-style addressing for bucket-scoped requests.
      forcePathStyle: true,
      // R2 does not implement the new default flexible checksums.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED'
    });
    cachedClientSignature = signature;
  }
  return cachedClient;
}

// --- Multer (memory storage) ---

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIME_TYPES.test(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  }
});

// --- URL helpers ---

/**
 * Build the public URL for an object key or a value already stored in the
 * database (legacy local filenames, absolute URLs, or an R2 key).
 */
function publicUrlFor(fileNameOrKey) {
  if (!fileNameOrKey) return '';
  const value = String(fileNameOrKey);
  const databaseId = parseDbImageRef(value);
  if (databaseId) {
    const base = String(process.env.PUBLIC_URL || process.env.APP_BASE_URL || '').replace(/\/+$/, '');
    return base ? `${base}/images/${databaseId}` : `/images/${databaseId}`;
  }
  if (/^https?:\/\//i.test(value) || value.startsWith('data:')) return value;

  const key = value.replace(/^\/+/, '').replace(/^uploads\//, '');
  // Never require full R2 credentials just to render a URL.
  const publicDomain = normalizeDomain(process.env.R2_PUBLIC_DOMAIN);

  if (!publicDomain) {
    // Local development without R2_PUBLIC_DOMAIN: keep the old relative path.
    return `/uploads/${key}`;
  }
  if (value.startsWith('/uploads/')) {
    return `${publicDomain}/${key}`;
  }
  return `${publicDomain}/${value.replace(/^\/+/, '')}`;
}

function buildObjectKey(originalName) {
  const extension = path.extname(originalName || '').toLowerCase();
  const prefix = process.env.R2_OBJECT_KEY_PREFIX || DEFAULT_OBJECT_KEY_PREFIX;
  const date = new Date();
  const folder = `${date.getUTCFullYear()}/${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
  return `${prefix}/${folder}/${crypto.randomUUID()}${extension}`;
}

/**
 * Store an in-memory image buffer.
 *
 * R2 is used when configured; otherwise imgbb when Zephyr injects a key; the
 * database is the always-available fallback. A deployment is therefore never
 * unable to serve uploads just because R2 credentials are absent.
 *
 * @param {object} file - multer file object (memory storage: has .buffer)
 * @param {object} [options]
 * @param {string} [options.key] - explicit R2 object key
 * @returns {Promise<{key: string, filename: string, url: string, thumbUrl: string, provider: string, size: number}>}
 */
async function storeImage(file, options = {}) {
  if (!file || !file.buffer) {
    throw new Error('No image buffer received (multer must use memory storage)');
  }

  const mode = (process.env.IMAGE_STORAGE || 'auto').toLowerCase();
  if (mode === 'database' || mode === 'db') return storeImageInDatabase(file);
  if (mode === 'imgbb') {
    if (!process.env.IMGBB_API_KEY) throw new Error('IMAGE_STORAGE=imgbb but IMGBB_API_KEY is not set');
    return storeImageInImgbb(file);
  }
  if (mode === 'r2') {
    if (!isR2Configured()) throw new Error('IMAGE_STORAGE=r2 but R2_* is not configured');
    return storeImageInR2(file, options);
  }

  if (isR2Configured()) {
    return storeImageInR2(file, options);
  }
  if (process.env.IMGBB_API_KEY) {
    return storeImageInImgbb(file);
  }
  return storeImageInDatabase(file);
}

async function storeImageInR2(file, options) {
  const config = getR2Config();
  const key = options.key || buildObjectKey(file.originalname);
  const contentType = file.mimetype || 'application/octet-stream';

  await getR2Client().send(new PutObjectCommand({
    Bucket: config.bucketName,
    Key: key,
    Body: file.buffer,
    ContentType: contentType,
    CacheControl: 'public, max-age=31536000, immutable'
  }));

  const url = config.publicDomain ? `${config.publicDomain}/${key}` : `/uploads/${path.basename(key)}`;

  return {
    key,
    filename: url,
    url,
    thumbUrl: url,
    provider: 'r2',
    size: file.size
  };
}

async function storeImageInImgbb(file) {
  const form = new FormData();
  form.append('image', file.buffer.toString('base64'));
  if (file.originalname) form.append('name', path.basename(file.originalname));

  const response = await fetch(
    `https://api.imgbb.com/1/upload?key=${encodeURIComponent(process.env.IMGBB_API_KEY)}`,
    { method: 'POST', body: form, signal: AbortSignal.timeout(30000) }
  );
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || payload.success !== true || !payload.data) {
    throw new Error(`imgbb upload failed (HTTP ${response.status})`);
  }

  const url = payload.data.url || payload.data.display_url;
  if (!url) throw new Error('imgbb upload returned no URL');
  return {
    key: url,
    filename: url,
    url,
    thumbUrl: (payload.data.thumb && payload.data.thumb.url) || url,
    provider: 'imgbb',
    size: file.size
  };
}

async function storeImageInDatabase(file) {
  const db = await getDb();
  const id = crypto.randomUUID();
  const url = `/images/${id}`;
  try {
    await db.prepare(
      'INSERT INTO image_blobs (id, filename, content_type, size, data) VALUES (?, ?, ?, ?, ?)'
    ).run(
      id,
      file.originalname || null,
      file.mimetype || 'application/octet-stream',
      file.size || file.buffer.length,
      file.buffer.toString('base64')
    );
  } finally {
    await db.close();
  }

  return {
    key: `${DB_IMAGE_PREFIX}${id}`,
    filename: url,
    url,
    thumbUrl: url,
    provider: 'database',
    size: file.size || file.buffer.length
  };
}

/** Load a database-backed image/document for GET /images/:id. */
async function getImageBlob(id) {
  if (!id) return null;
  const db = await getDb();
  try {
    return await db.prepare(
      'SELECT id, filename, content_type, size, data FROM image_blobs WHERE id = ?'
    ).get(id);
  } finally {
    await db.close();
  }
}

/**
 * Delete an object from R2 or an `image_blobs` row. Accepts an R2 key, a public
 * URL, a `db:<id>` key or `/images/<id>`. Failures are swallowed by callers when
 * best-effort.
 */
async function deleteImage(fileNameOrUrl) {
  if (!fileNameOrUrl) return false;

  const databaseId = parseDbImageRef(fileNameOrUrl);
  if (databaseId) {
    const db = await getDb();
    try {
      const result = await db.prepare('DELETE FROM image_blobs WHERE id = ?').run(databaseId);
      return (result.changes || 0) > 0;
    } finally {
      await db.close();
    }
  }

  if (!isR2Configured()) return false;

  const config = getR2Config();
  const key = objectKeyFrom(fileNameOrUrl, config.publicDomain);

  await getR2Client().send(new DeleteObjectCommand({
    Bucket: config.bucketName,
    Key: key
  }));
  return true;
}

function parseDbImageRef(value) {
  const text = String(value);
  if (text.startsWith(DB_IMAGE_PREFIX)) {
    return text.slice(DB_IMAGE_PREFIX.length) || null;
  }
  const match = text.match(/^\/images\/([A-Za-z0-9-]+)$/);
  return match ? match[1] : null;
}

function objectKeyFrom(fileNameOrUrl, publicDomain) {
  const value = String(fileNameOrUrl);

  if (publicDomain && value.startsWith(publicDomain + '/')) {
    return value.slice(publicDomain.length + 1);
  }

  if (/^https?:\/\//i.test(value)) {
    return new URL(value).pathname.replace(/^\/+/, '');
  }

  return value.replace(/^\/+/, '').replace(/^uploads\//, '');
}

/**
 * Express middleware to handle multer errors gracefully.
 * Use after upload.single() or upload.array() calls.
 */
function handleUploadError(err, req, res, next) {
  if (err) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File too large. Maximum size is 50 MB.' });
    }
    if (err.message === 'Only image files are allowed') {
      return res.status(400).json({ error: err.message });
    }
    return res.status(400).json({ error: 'Upload failed: ' + err.message });
  }
  next();
}

module.exports = {
  upload,
  storeImage,
  deleteImage,
  getImageBlob,
  publicUrlFor,
  getR2Config,
  isR2Configured,
  handleUploadError,
  ALLOWED_MIME_TYPES,
  MAX_FILE_SIZE
};
