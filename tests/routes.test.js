const request = require('supertest');
const crypto = require('crypto');
const vm = require('vm');
const { installD1Emulator } = require('./helpers/d1-emulator');

// Emulate the Cloudflare D1 REST API before the app loads
const emulator = installD1Emulator();
const emulatorFetch = global.fetch;

const app = require('../app');
const { getDb } = require('../src/database');

afterAll(() => {
  emulator.restore();
});

describe('API Routes', () => {
  let houseId;

  beforeAll(async () => {
    const db = await getDb();
    try {
      houseId = crypto.randomUUID();
      await db.prepare('INSERT INTO houses (id, name, address, asking_price) VALUES (?, ?, ?, ?)')
        .run(houseId, 'API Test House', '789 API St', 40000000);
    } finally {
      await db.close();
    }
  });

  test('GET /api/houses returns JSON list', async () => {
    const res = await request(app).get('/api/houses');
    expect(res.status).toBe(200);
    expect(res.body).toBeInstanceOf(Array);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
  });

  test('GET /api/houses/:id returns house detail', async () => {
    const res = await request(app).get(`/api/houses/${houseId}`);
    expect(res.status).toBe(200);
    expect(res.body.house).toBeDefined();
    expect(res.body.house.name).toBe('API Test House');
  });

  test('GET /api/export/:houseId/json returns export data', async () => {
    const res = await request(app).get(`/api/export/${houseId}/json`);
    expect(res.status).toBe(200);
    expect(res.body.house).toBeDefined();
    expect(res.body.house.name).toBe('API Test House');
  });

  test('GET /api/export/:houseId/csv returns CSV', async () => {
    const res = await request(app).get(`/api/export/${houseId}/csv`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
  });

  test('GET /api/ai/config returns AI configuration', async () => {
    const res = await request(app).get('/api/ai/config');
    expect(res.status).toBe(200);
    expect(res.body).toBeDefined();
  });
});

describe('Calculator Routes', () => {
  test('GET /calculators/energy returns 200', async () => {
    const res = await request(app).get('/calculators/energy');
    expect(res.status).toBe(200);
  });

  test('GET /calculators/heating returns 200', async () => {
    const res = await request(app).get('/calculators/heating');
    expect(res.status).toBe(200);
  });
});

describe('Admin Routes', () => {
  test('GET /admin returns 200', async () => {
    const res = await request(app).get('/admin');
    expect(res.status).toBe(200);
  });

  test('GET /admin/export returns 200', async () => {
    const res = await request(app).get('/admin/export');
    expect(res.status).toBe(200);
  });
});

describe('Property Finder Routes', () => {
  test('GET /property-finder returns 200', async () => {
    const res = await request(app).get('/property-finder');
    expect(res.status).toBe(200);
  });

  test('POST /property-finder/scrape-html imports a saved ingatlan.com page', async () => {
    const url = `https://ingatlan.com/35383142?route-test=${Date.now()}`;
    const html = `<html><head><meta property="og:title" content="Eladó családi ház, Tápiószecső"></head><body>
      <h1><span>Tápiószecső, Pest megye</span><span>Eladó családi ház</span></h1>
      <div>118,50 millió Ft</div><div>Alapterület 150 m²</div>
      <div data-details-page--moneycheck-listing-data-value='{"priceHuf":{"amount":"11850000000","currency":"HUF"},"property":{"lotSize":662,"roomCount":3}}'></div>
      <div data-details-page--gallery-elements-value='[]'></div>
    </body></html>`;

    const res = await request(app)
      .post('/property-finder/scrape-html')
      .field('url', url)
      .attach('html', Buffer.from(html), { filename: 'listing.html', contentType: 'text/html' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.imported).toBe(true);
    expect(res.body.property.price).toBe(118500000);
    expect(res.body.property.location).toBe('Tápiószecső, Pest megye');
    expect(res.body.property.size_sqm).toBe(150);
    expect(res.body.property.rooms).toBe(3);
  });

  test('POST /property-finder/scrape-html imports a saved page without a URL', async () => {
    const html = '<html><head><title>Saved house</title><meta name="description" content="Full saved-page description."></head><body><h1>Saved house</h1></body></html>';
    const res = await request(app)
      .post('/property-finder/scrape-html')
      .attach('html', Buffer.from(html), { filename: 'saved-house.html', contentType: 'text/html' });

    expect(res.status).toBe(200);
    expect(res.body.property.url).toBeNull();
    expect(res.body.property.description).toBe('Full saved-page description.');

    const detail = await request(app).get(`/property-finder/property/${res.body.property.id}`);
    expect(detail.status).toBe(200);
    expect(detail.text).toContain('Full saved-page description.');
    expect(detail.text).not.toContain('<td class="font-bold">URL</td>');

    const added = await request(app).get(`/property-finder/property/${res.body.property.id}/add-to-houses`);
    expect(added.status).toBe(302);
    const postAgain = await request(app).post(`/property-finder/property/${res.body.property.id}/add-to-houses`);
    expect(postAgain.status).toBe(302);
    expect(postAgain.headers.location).toBe(added.headers.location);

    const verifyDb = await getDb();
    try {
      const house = await verifyDb.prepare('SELECT * FROM houses WHERE id = ?').get(added.headers.location.split('/').pop());
      expect(house.name).toBe('Saved house');
      expect(house.description).toBe('Full saved-page description.');
      expect(house.notes).toContain(res.body.property.id);
    } finally {
      await verifyDb.close();
    }
  });

  test('re-importing saved HTML updates the existing listing', async () => {
    const url = `https://ingatlan.com/reimport-${Date.now()}`;
    const first = await request(app)
      .post('/property-finder/scrape-html')
      .field('url', url)
      .attach('html', Buffer.from('<html><body><h1>First title</h1></body></html>'), { filename: 'first.html', contentType: 'text/html' });
    expect(first.status).toBe(200);
    expect(first.body.updated).toBe(false);

    const second = await request(app)
      .post('/property-finder/scrape-html')
      .field('url', url)
      .attach('html', Buffer.from('<html><body><h1>Second title</h1></body></html>'), { filename: 'second.html', contentType: 'text/html' });
    expect(second.status).toBe(200);
    expect(second.body.updated).toBe(true);
    expect(second.body.property.id).toBe(first.body.property.id);
    expect(second.body.property.title).toBe('Second title');
  });

  test('uploads multiple house images and edits their captions', async () => {
    const db = await getDb();
    const houseId = crypto.randomUUID();
    await db.prepare('INSERT INTO houses (id, name) VALUES (?, ?)').run(houseId, 'Upload Test House');
    const png = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00,0x00,0x00,0x0d]);
    const res = await request(app)
      .post(`/houses/${houseId}/upload-image`)
      .field('caption', 'first caption')
      .attach('images', png, { filename: 'one.png', contentType: 'image/png' })
      .attach('images', png, { filename: 'two.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(2);
    expect(res.body.images).toHaveLength(2);

    try {
      const rows = await db.prepare('SELECT id, caption FROM house_images WHERE house_id = ? ORDER BY created_at DESC LIMIT 2').all(houseId);
      expect(rows).toHaveLength(2);
      expect(rows[0].caption).toBe('first caption');
      const edit = await request(app)
        .post(`/houses/${houseId}/images/${rows[0].id}/caption`)
        .send({ caption: 'edited caption' });
      expect(edit.status).toBe(200);
      const updated = await db.prepare('SELECT caption FROM house_images WHERE id = ?').get(rows[0].id);
      expect(updated.caption).toBe('edited caption');
    } finally {
      await db.prepare('DELETE FROM houses WHERE id = ?').run(houseId);
      await db.close();
    }
  });

  test('POST /property-finder/property/:id/add-to-houses copies a listing for review', async () => {
    const db = await getDb();
    const propertyId = crypto.randomUUID();
    const listingUrl = `https://ingatlan.com/review-${Date.now()}`;
    const fullDescription = 'Full listing description, first paragraph.\n\nSecond paragraph with all details.';
    const listingImages = ['https://cdn.example.test/review-house-1.jpg', 'https://cdn.example.test/review-house-2.jpg'];
    const appImage = '/images/11111111-1111-4111-8111-111111111111';
    const scrapedImageUrls = [...listingImages, appImage, 'https://ingatlan.com/not-an-image'];
    try {
      await db.prepare(`INSERT INTO scraped_properties (id, url, title, price, location, description, image_urls)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(propertyId, listingUrl, 'Review House', 72000000, 'Szeged', fullDescription, JSON.stringify(scrapedImageUrls));
    } finally {
      await db.close();
    }

    const finder = await request(app).get('/property-finder');
    expect(finder.text).toContain(`/property-finder/property/${propertyId}/add-to-houses`);
    expect(finder.text).toContain(`class="pf-property-card__image-link" href="/property-finder/property/${propertyId}"`);

    const detail = await request(app).get(`/property-finder/property/${propertyId}`);
    expect(detail.status).toBe(200);
    expect(detail.text).toContain(`<a href="${listingUrl}" target="_blank" rel="noopener noreferrer">${listingUrl}</a>`);
    const inlineScript = detail.text.match(/<script>\s*([\s\S]*?)<\/script>/);
    expect(inlineScript).not.toBeNull();
    expect(() => new vm.Script(inlineScript[1])).not.toThrow();

    const res = await request(app).post(`/property-finder/property/${propertyId}/add-to-houses`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/houses\//);

    const getAction = await request(app).get(`/property-finder/property/${propertyId}/add-to-houses`);
    expect(getAction.status).toBe(302);
    expect(getAction.headers.location).toBe(res.headers.location);

    const resetImportedData = await getDb();
    try {
      const houseId = res.headers.location.split('/').pop();
      await resetImportedData.prepare('UPDATE houses SET description = ? WHERE id = ?').run('Old truncated description...', houseId);
      await resetImportedData.prepare('DELETE FROM house_images WHERE house_id = ?').run(houseId);
    } finally {
      await resetImportedData.close();
    }
    const repairedImport = await request(app).get(`/property-finder/property/${propertyId}/add-to-houses`);
    expect(repairedImport.status).toBe(302);
    expect(repairedImport.headers.location).toBe(res.headers.location);

    const verifyDb = await getDb();
    try {
      const house = await verifyDb.prepare('SELECT * FROM houses WHERE id = ?').get(res.headers.location.split('/').pop());
      expect(house.name).toBe('Review House');
      expect(house.address).toBe('Szeged');
      expect(house.asking_price).toBe(72000000);
      expect(house.description).toBe(fullDescription);
      expect(house.source).toBe('scraped');
      await verifyDb.prepare('INSERT INTO house_images (id, house_id, filename, caption) VALUES (?, ?, ?, ?)')
        .run('custom-upload-image', house.id, 'custom-photo.jpg', 'Custom photo');
      const houseImages = await verifyDb.prepare('SELECT filename FROM house_images WHERE house_id = ? ORDER BY sort_order').all(house.id);
      expect(houseImages.map(image => image.filename)).toEqual(expect.arrayContaining([...listingImages, appImage, 'custom-photo.jpg']));
      expect(houseImages).toHaveLength(4);

      const housePage = await request(app).get(`/houses/${house.id}`);
      expect(housePage.status).toBe(200);
      expect(housePage.text).toContain(fullDescription);
      listingImages.forEach(imageUrl => expect(housePage.text).toContain(`src="${imageUrl}"`));
      expect(housePage.text).toContain(appImage);
      expect(housePage.text).toContain('src="/uploads/custom-photo.jpg"');
      expect(housePage.text).toContain('id="upload-image-modal"');
    } finally {
      await verifyDb.close();
    }
  });

  test('POST /property-finder/city-info-search saves sourced Google fallback results', async () => {
    const googleHtml = `<div class="MjjYud"><a href="https://example.com/szeged"><h3>Szeged city facts</h3></a>
      <div class="VwiC3b">Szeged is a university city in southern Hungary with a strong public transport network.</div></div>`;
    // Only intercept the Google search request; D1 calls keep hitting the emulator.
    global.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : String(input && input.url);
      if (url.includes('/d1/database/')) return emulatorFetch(input, init);
      return {
        ok: true,
        status: 200,
        text: async () => googleHtml,
      };
    };

    try {
      const res = await request(app)
        .post('/property-finder/city-info-search')
        .send({ city: 'Szeged' });

      expect(res.status).toBe(200);
      expect(res.body.source).toBe('Google Search');
      expect(res.body.cityInfo.generalInfo).toContain('university city');
      expect(res.body.cityInfo.extraData.sources[0].url).toBe('https://example.com/szeged');
    } finally {
      global.fetch = emulatorFetch;
    }
  });
});
