const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { getDb } = require('../database');
const { getAllQuestions, calculateScore, getGroups } = require('../questions');
const { logger } = require('../logger');
const { upload, storeImage, deleteImage, publicUrlFor, handleUploadError } = require('../image-service');

// GET / — Dashboard
router.get('/', async (req, res) => {
  const db = await getDb();
  try {
    const lang = req.lang;
    const houses = await db.prepare('SELECT * FROM houses ORDER BY created_at DESC').all();
    const totalQuestions = getAllQuestions(lang).length;
    const groups = getGroups(lang);

    const housesWithStats = await Promise.all(houses.map(async house => {
      const answers = await db.prepare('SELECT * FROM answers WHERE house_id = ?').all(house.id);
      const answeredCount = answers.filter(a => a.option_id).length;
      const { overallScore, groupScores } = calculateScore(answers, lang);
      const progress = totalQuestions > 0 ? Math.round((answeredCount / totalQuestions) * 100) : 0;
      const thumb = await db.prepare('SELECT filename FROM house_images WHERE house_id = ? ORDER BY sort_order, created_at LIMIT 1').get(house.id);
      return { ...house, answers, answeredCount, totalQuestions, overallScore, groupScores, progress, thumbnail: thumb ? thumb.filename : null };
    }));

    const avgScore = housesWithStats.length > 0
      ? Math.round(housesWithStats.reduce((sum, h) => sum + h.overallScore, 0) / housesWithStats.length)
      : 0;
    const completedCount = housesWithStats.filter(h => h.progress === 100).length;

    res.render('home', {
      pageTitle: res.locals.t.home,
      currentPath: '/',
      houses: housesWithStats,
      totalHouses: houses.length,
      avgScore,
      completedCount,
      groups
    });
  } finally {
    await db.close();
  }
});

// GET /houses — House list
router.get('/houses', async (req, res) => {
  const db = await getDb();
  try {
    const lang = req.lang;
    const houses = await db.prepare('SELECT * FROM houses ORDER BY created_at DESC').all();
    const totalQuestions = getAllQuestions(lang).length;

    const housesWithStats = await Promise.all(houses.map(async house => {
      const answers = await db.prepare('SELECT * FROM answers WHERE house_id = ?').all(house.id);
      const answeredCount = answers.filter(a => a.option_id).length;
      const { overallScore, groupScores } = calculateScore(answers, lang);
      const progress = totalQuestions > 0 ? Math.round((answeredCount / totalQuestions) * 100) : 0;
      const thumb = await db.prepare('SELECT filename FROM house_images WHERE house_id = ? ORDER BY sort_order, created_at LIMIT 1').get(house.id);
      return { ...house, answeredCount, totalQuestions, overallScore, groupScores, progress, thumbnail: thumb ? thumb.filename : null };
    }));

    res.render('houses', {
      pageTitle: res.locals.t.houses,
      currentPath: '/houses',
      houses: housesWithStats
    });
  } finally {
    await db.close();
  }
});

// POST /houses — Create house
router.post('/houses', async (req, res) => {
  const db = await getDb();
  try {
    const { name, address, asking_price, notes, description, source } = req.body;
    const id = crypto.randomUUID();
    const price = asking_price ? parseFloat(asking_price) : null;

    await db.prepare(
      'INSERT INTO houses (id, name, address, asking_price, notes, description, source) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(id, name, address || null, price, notes || null, description || null, source || 'manual');

    res.redirect('/houses/' + id);
  } finally {
    await db.close();
  }
});

// GET /houses/:id — House detail
router.get('/houses/:id', async (req, res) => {
  const db = await getDb();
  try {
    const lang = req.lang;
    const house = await db.prepare('SELECT * FROM houses WHERE id = ?').get(req.params.id);
    if (!house) {
      return res.redirect('/houses');
    }

    const answers = await db.prepare('SELECT * FROM answers WHERE house_id = ?').all(house.id);
    const totalQuestions = getAllQuestions(lang).length;
    const answeredCount = answers.filter(a => a.option_id).length;
    const { overallScore, groupScores } = calculateScore(answers, lang);
    const progress = totalQuestions > 0 ? Math.round((answeredCount / totalQuestions) * 100) : 0;
    const groups = getGroups(lang);
    const images = await db.prepare('SELECT * FROM house_images WHERE house_id = ? ORDER BY sort_order, created_at').all(house.id);

    res.render('house-detail', {
      pageTitle: house.name,
      currentPath: '/houses/' + house.id,
      house: { ...house, answeredCount, totalQuestions, overallScore, groupScores, progress },
      groups,
      answers,
      images
    });
  } finally {
    await db.close();
  }
});

// POST /houses/:id — Update house
router.post('/houses/:id', async (req, res) => {
  const db = await getDb();
  try {
    const { name, address, asking_price, notes, description, source } = req.body;
    const price = asking_price ? parseFloat(asking_price) : null;

    await db.prepare(
      'UPDATE houses SET name = ?, address = ?, asking_price = ?, notes = ?, description = ?, source = ?, updated_at = ? WHERE id = ?'
    ).run(name, address || null, price, notes || null, description || null, source || 'manual', new Date().toISOString(), req.params.id);

    res.redirect('/houses/' + req.params.id);
  } finally {
    await db.close();
  }
});

// POST /houses/:id/delete — Delete house
router.post('/houses/:id/delete', async (req, res) => {
  const db = await getDb();
  try {
    const images = await db.prepare('SELECT filename FROM house_images WHERE house_id = ?').all(req.params.id);
    await db.prepare('DELETE FROM houses WHERE id = ?').run(req.params.id);
    await removeStoredImages(images.map(image => image.filename));
    res.redirect('/houses');
  } finally {
    await db.close();
  }
});

// POST /houses/:id/upload-image — Upload one or more images to a house
router.post('/houses/:id/upload-image', (req, res, next) => {
  upload.fields([
    { name: 'images', maxCount: 20 },
    { name: 'image', maxCount: 1 }
  ])(req, res, (err) => {
    if (err) return handleUploadError(err, req, res, next);
    next();
  });
}, async (req, res) => {
  const db = await getDb();
  try {
    const house = await db.prepare('SELECT * FROM houses WHERE id = ?').get(req.params.id);
    if (!house) return res.status(404).json({ error: 'House not found' });

    const files = [
      ...((req.files && req.files.images) || []),
      ...((req.files && req.files.image) || [])
    ];
    if (files.length === 0) return res.status(400).json({ error: 'No file uploaded' });

    const totalBytes = files.reduce((sum, file) => sum + Number(file.size || file.buffer.length), 0);
    if (totalBytes > 50 * 1024 * 1024) {
      return res.status(413).json({ error: 'The selected photos exceed the 50 MB total limit.' });
    }

    const caption = req.body.caption || null;
    const storedImages = [];
    const meta = { ip: req.ip, ua: (req.headers['user-agent'] || '').substring(0, 255) };

    for (const file of files) {
      const stored = await storeImage(file);
      const id = crypto.randomUUID();
      await db.prepare(
        'INSERT INTO house_images (id, house_id, filename, thumb_filename, caption) VALUES (?, ?, ?, ?, ?)'
      ).run(id, house.id, stored.filename, stored.filename, caption);
      storedImages.push({
        id,
        filename: stored.filename,
        thumbFilename: stored.filename,
        url: stored.url,
        provider: stored.provider
      });
      logger.imageUploaded(house.id, 'house', stored.filename, meta).catch(() => {});
    }

    const first = storedImages[0] || {};
    res.json({
      success: true,
      count: storedImages.length,
      images: storedImages,
      id: first.id,
      filename: first.filename,
      url: first.url,
      provider: first.provider
    });
  } finally {
    await db.close();
  }
});

// POST /houses/:id/images/:imageId/caption — Update an image caption
router.post('/houses/:id/images/:imageId/caption', async (req, res) => {
  const db = await getDb();
  try {
    const image = await db.prepare(
      'SELECT id FROM house_images WHERE id = ? AND house_id = ?'
    ).get(req.params.imageId, req.params.id);
    if (!image) return res.status(404).json({ error: 'Image not found' });

    const caption = typeof req.body.caption === 'string' ? req.body.caption.trim() : '';
    await db.prepare(
      'UPDATE house_images SET caption = ? WHERE id = ? AND house_id = ?'
    ).run(caption || null, req.params.imageId, req.params.id);

    res.json({ success: true, caption: caption || null });
  } finally {
    await db.close();
  }
});

// POST /houses/:id/delete-image/:imageId — Delete house image
router.post('/houses/:id/delete-image/:imageId', async (req, res) => {
  const db = await getDb();
  try {
    const image = await db.prepare(
      'SELECT filename FROM house_images WHERE id = ? AND house_id = ?'
    ).get(req.params.imageId, req.params.id);
    await db.prepare('DELETE FROM house_images WHERE id = ? AND house_id = ?').run(req.params.imageId, req.params.id);
    if (image) {
      // The photo is gone from R2, so drop any quiz answers still pointing at it.
      await db.prepare(
        'UPDATE answers SET image_path = NULL, image_description = NULL WHERE house_id = ? AND image_path = ?'
      ).run(req.params.id, image.filename);
      await removeStoredImages([image.filename]);
    }
    res.redirect('/houses/' + req.params.id);
  } finally {
    await db.close();
  }
});

// GET /api/houses/:id/images — JSON list of house images (for live polling)
router.get('/api/houses/:id/images', async (req, res) => {
  const db = await getDb();
  try {
    const images = await db.prepare('SELECT * FROM house_images WHERE house_id = ? ORDER BY sort_order, created_at').all(req.params.id);
    res.json(images.map(image => ({
      ...image,
      url: publicUrlFor(image.filename),
      thumbUrl: publicUrlFor(image.thumb_filename || image.filename)
    })));
  } finally {
    await db.close();
  }
});

/**
 * Best-effort removal of objects from R2. Never fails the request: orphaned
 * objects are preferable to a broken user action.
 */
async function removeStoredImages(fileNames) {
  for (const fileName of fileNames) {
    if (!fileName) continue;
    try {
      await deleteImage(fileName);
    } catch (error) {
      console.error('[image-service] Failed to delete image from R2:', error.message);
    }
  }
}

// GET /guide — User guide / tutorial page
router.get('/guide', (req, res) => {
  res.render('guide', {
    pageTitle: req.lang === 'en' ? 'User Guide' : 'Felhasználói útmutató',
    currentPath: '/guide'
  });
});

module.exports = router;
