const { storeImage } = require('../src/image-service');
const { ingestImageUrls, isPrivateIp, sniffImageMime } = require('../src/image-ingest');

jest.mock('../src/image-service', () => ({
  storeImage: jest.fn()
}));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

function response(buffer, contentType = 'image/png') {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': contentType, 'content-length': String(buffer.length) }),
    arrayBuffer: async () => buffer
  };
}

describe('image ingestion', () => {
  beforeEach(() => {
    storeImage.mockReset();
    storeImage.mockImplementation(async (file) => ({
      url: `/images/${file.originalname.replace(/\W+/g, '-')}`,
      provider: 'database'
    }));
  });

  test('downloads with browser headers and stores every image', async () => {
    const calls = [];
    global.fetch = jest.fn(async (url, options) => {
      calls.push({ url: String(url), options });
      return response(PNG);
    });

    const result = await ingestImageUrls(
      ['https://cdn.example.test/a.jpg', 'https://cdn.example.test/b.webp'],
      { referer: 'https://ingatlan.com/35383142', skipDnsCheck: true, concurrency: 1 }
    );

    expect(result.stored).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.urls).toHaveLength(2);
    expect(calls).toHaveLength(2);
    expect(calls[0].options.headers['User-Agent']).toMatch(/Mozilla\/5\.0/);
    expect(calls[0].options.headers['Referer']).toBe('https://ingatlan.com/35383142');
    expect(calls[0].options.headers['Sec-Fetch-Dest']).toBe('image');
    expect(storeImage).toHaveBeenCalledTimes(2);
  });

  test('keeps the source URL when the response is not an image', async () => {
    global.fetch = jest.fn(async () => response(Buffer.from('<html>blocked</html>'), 'text/html'));

    const result = await ingestImageUrls(
      ['https://cdn.example.test/blocked.jpg'],
      { skipDnsCheck: true, concurrency: 1 }
    );

    expect(result.stored).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.urls).toEqual(['https://cdn.example.test/blocked.jpg']);
    expect(result.results[0].ok).toBe(false);
    expect(storeImage).not.toHaveBeenCalled();
  });

  test('blocks private targets before fetching', async () => {
    global.fetch = jest.fn();
    const result = await ingestImageUrls(
      ['http://127.0.0.1/secret.jpg', 'http://169.254.169.254/latest/meta-data.jpg'],
      { skipDnsCheck: true, concurrency: 1 }
    );

    expect(global.fetch).not.toHaveBeenCalled();
    expect(result.stored).toBe(0);
    expect(result.failed).toBe(2);
    expect(isPrivateIp('127.0.0.1')).toBe(true);
    expect(isPrivateIp('10.0.0.1')).toBe(true);
    expect(isPrivateIp('8.8.8.8')).toBe(false);
  });

  test('sniffs common image signatures', () => {
    expect(sniffImageMime(PNG)).toBe('image/png');
    expect(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]))).toBe('image/jpeg');
    expect(sniffImageMime(Buffer.from('not an image'))).toBeNull();
  });
});
