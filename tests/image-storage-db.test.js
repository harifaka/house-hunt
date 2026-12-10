const request = require('supertest');
const { installD1Emulator } = require('./helpers/d1-emulator');

const emulator = installD1Emulator();

// Force the self-contained fallback: no R2, no imgbb.
for (const key of [
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME',
  'R2_PUBLIC_DOMAIN',
  'R2_ENDPOINT',
  'IMGBB_API_KEY'
]) {
  delete process.env[key];
}

const app = require('../app');
const { initDb } = require('../src/database');
const { storeImage, deleteImage, publicUrlFor } = require('../src/image-service');

afterAll(() => emulator.restore());

describe('database-backed image storage fallback', () => {
  test('stores and serves an uploaded image without R2 or imgbb', async () => {
    await initDb();

    const bytes = Buffer.from('89504e470d0a1a0a-fake-png-bytes');
    const stored = await storeImage({
      buffer: bytes,
      originalname: 'photo.png',
      mimetype: 'image/png',
      size: bytes.length
    });

    expect(stored.provider).toBe('database');
    expect(stored.url).toMatch(/^\/images\/[0-9a-f-]{36}$/);
    expect(publicUrlFor(stored.filename)).toBe(stored.url);

    const served = await request(app).get(stored.url);
    expect(served.status).toBe(200);
    expect(served.headers['content-type']).toBe('image/png');
    expect(Buffer.compare(served.body, bytes)).toBe(0);

    expect(await deleteImage(stored.url)).toBe(true);
    const gone = await request(app).get(stored.url);
    expect(gone.status).toBe(404);
  });

  test('publicUrlFor passes through database image URLs', () => {
    expect(publicUrlFor('/images/11111111-1111-4111-8111-111111111111')).toBe(
      '/images/11111111-1111-4111-8111-111111111111'
    );
    expect(publicUrlFor('db:11111111-1111-4111-8111-111111111111')).toBe(
      '/images/11111111-1111-4111-8111-111111111111'
    );
  });
});
