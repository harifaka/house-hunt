const { parsePrice, extractCity, calculatePriceStats, extractProperty } = require('../src/scraper');

describe('Scraper Utilities', () => {
  describe('parsePrice', () => {
    test('parses Hungarian price format with spaces', () => {
      expect(parsePrice('45 000 000 Ft')).toBe(45000000);
    });

    test('parses million shorthand', () => {
      expect(parsePrice('45M Ft')).toBe(45000000);
    });

    test('parses decimal million shorthand', () => {
      expect(parsePrice('45.5M Ft')).toBe(45500000);
    });

    test('parses Hungarian million wording and decimal comma', () => {
      expect(parsePrice('2,5 millió Ft')).toBe(2500000);
    });

    test('returns null for invalid input', () => {
      expect(parsePrice('')).toBeNull();
      expect(parsePrice(null)).toBeNull();
      expect(parsePrice(undefined)).toBeNull();
    });
  });

  describe('extractCity', () => {
    test('extracts city from comma-separated address', () => {
      const city = extractCity('Budapest, XIII. kerület');
      expect(city).toBeTruthy();
    });

    test('returns input for single location', () => {
      expect(extractCity('Debrecen')).toBe('Debrecen');
    });

    test('handles empty input', () => {
      expect(extractCity('')).toBeNull();
      expect(extractCity(null)).toBeNull();
    });
  });

  describe('calculatePriceStats', () => {
    test('calculates stats for a set of prices', () => {
      const stats = calculatePriceStats([10, 20, 30, 40, 50]);
      expect(stats.avg).toBe(30);
      expect(stats.median).toBe(30);
      expect(stats.min).toBe(10);
      expect(stats.max).toBe(50);
    });

    test('handles single price', () => {
      const stats = calculatePriceStats([100]);
      expect(stats.avg).toBe(100);
      expect(stats.median).toBe(100);
    });

    test('handles empty array', () => {
      const stats = calculatePriceStats([]);
      expect(stats.avg).toBe(0);
      expect(stats.min).toBe(0);
      expect(stats.max).toBe(0);
    });
  });

  describe('extractProperty', () => {
    test('extracts ingatlan.com listing fields and gallery data attributes', () => {
      const html = `<html><head><title>Eladó ház</title></head><body>
        <h1>Eladó családi ház</h1>
        <meta name="description" content="Short metadata description">
        <div data-details-page--moneycheck-listing-data-value='{"price":"89 000 000 Ft","Alapterület":"85 m²","Telekterület":"600 m²","Szobák":"3","address":"Szeged","description":"Complete listing description with all the details."}'></div>
        <p id="listing-description">Complete listing description<br>with all the details.</p>
        <div data-details-page--gallery-elements-value='[{"originalUrl":"https://cdn.example.test/house-large.jpg"},{"url":"https://cdn.example.test/house-2.jpg"}]'></div>
        <img src="https://cdn.example.test/logo.svg"><img data-src="https://cdn.example.test/house-3.jpg">
      </body></html>`;

      const property = extractProperty(html, 'https://ingatlan.com/12345678');

      expect(property.title).toBe('Eladó családi ház');
      expect(property.price).toBe(89000000);
      expect(property.sizeSqm).toBe(85);
      expect(property.lotSizeSqm).toBe(600);
      expect(property.rooms).toBe(3);
      expect(property.location).toBe('Szeged');
      expect(property.description).toBe('Complete listing description\nwith all the details.');
      expect(property.imageUrls).toContain('https://cdn.example.test/house-large.jpg');
      expect(property.imageUrls).not.toContain('https://cdn.example.test/logo.svg');
    });

    test('parses current ingatlan.com price and location markup', () => {
      const html = `<html><head><meta property="og:title" content="Eladó családi ház, Tápiószecső"></head><body>
        <h1><span>Tápiószecső, Pest megye</span><span>Eladó családi ház</span></h1>
        <div>118,50 millió Ft</div><div>Alapterület 150 m²</div>
        <div data-details-page--moneycheck-listing-data-value='{"priceHuf":{"amount":"11850000000","currency":"HUF"},"property":{"lotSize":662,"roomCount":3}}'></div>
      </body></html>`;

      const property = extractProperty(html, 'https://ingatlan.com/35383142');

      expect(property.price).toBe(118500000);
      expect(property.location).toBe('Tápiószecső, Pest megye');
      expect(property.city).toBe('Tápiószecső');
      expect(property.sizeSqm).toBe(150);
      expect(property.lotSizeSqm).toBe(662);
      expect(property.rooms).toBe(3);
    });

    test('uses schema.org, Open Graph, and generic Hungarian text on other hosts', () => {
      const html = `<html><head>
        <meta property="og:title" content="Otthoncentrum listing">
        <meta property="og:image" content="https://cdn.example.test/og-home.jpg">
        <script type="application/ld+json">{"@type":"Product","name":"Modern house","offers":{"@type":"Offer","price":"125000000","priceCurrency":"HUF"},"floorSize":{"value":92},"numberOfRooms":4,"image":["https://cdn.example.test/schema-home.jpg"]}</script>
      </head><body><main>Alapterület: 92 m², telekterület: 450 m², 4 szoba, 125 000 000 Ft</main></body></html>`;

      const property = extractProperty(html, 'https://otthoncentrum.hu/listing/456');

      expect(property.title).toBe('Modern house');
      expect(property.price).toBe(125000000);
      expect(property.sizeSqm).toBe(92);
      expect(property.lotSizeSqm).toBe(450);
      expect(property.rooms).toBe(4);
      expect(property.imageUrls).toEqual(expect.arrayContaining([
        'https://cdn.example.test/schema-home.jpg',
        'https://cdn.example.test/og-home.jpg',
      ]));
    });

    test('imports a saved page without a listing URL and reads its meta description', () => {
      const html = '<html><head><title>Saved house</title><meta name="description" content="A complete saved-page description."></head><body></body></html>';
      const property = extractProperty(html, null);

      expect(property.title).toBe('Saved house');
      expect(property.url).toBeNull();
      expect(property.listingId).toBeNull();
      expect(property.description).toBe('A complete saved-page description.');
    });

    test('extracts current saved-page image sets, lazy attributes and relative URLs', () => {
      const html = `<html><head>
        <base href="https://ingatlan.com/">
        <meta property="og:image" content="https://cdn.example.test/og-home.jpg">
        <script id="__NEXT_DATA__" type="application/json">{"props":{"images":[{"originalUrl":"https://cdn.example.test/original.jpg"},{"url":"/images/gallery.jpg"}]}}</script>
      </head><body>
        <img src="/images/lead.jpg" data-src="//img.example.test/lazy.jpg"
             srcset="/images/small.jpg 320w, /images/large.jpg 1200w">
        <img src="https://cdn.example.test/logo.png">
        <img src="https://cdn.example.test/1x1.gif">
        <div style="background-image:url('https://cdn.example.test/bg.webp')"></div>
        <a href="/images/linked.jpg">linked image</a>
        <script>window.gallery=["https:\\/\\/cdn.example.test\\/escaped.jpg"];</script>
      </body></html>`;

      const property = extractProperty(html, null);
      expect(property.url).toBeNull();
      expect(property.imageUrls).toEqual(expect.arrayContaining([
        'https://ingatlan.com/images/lead.jpg',
        'https://ingatlan.com/images/gallery.jpg',
        'https://ingatlan.com/images/large.jpg',
        'https://ingatlan.com/images/linked.jpg',
        'https://img.example.test/lazy.jpg',
        'https://cdn.example.test/og-home.jpg',
        'https://cdn.example.test/original.jpg',
        'https://cdn.example.test/bg.webp',
        'https://cdn.example.test/escaped.jpg'
      ]));
      expect(property.imageUrls).not.toContain('https://ingatlan.com/images/small.jpg');
      expect(property.imageUrls.join(' ')).not.toMatch(/logo|1x1/i);
    });
    test('pairs resized thumbnails with the same ingatlan gallery key', () => {
      const key = 'eyJrZXkiOiJlMFwvMWVcLzM1MzgzMTQyXzI0NDc0MjE3My5qcGciLCJrZWVwX3JhdGlvIjp0cnVlfQ==';
      const thumb = `https://ip.ingatlancdn.com/resize/office/228x171/hash/${key}?source=gallery`;
      const full = `https://ip.ingatlancdn.com/resize/office/1920x1080/hash/${key}?source=gallery`;
      const html = `<html><head><base href="https://ingatlan.com/"><div data-details-page--gallery-elements-value='${JSON.stringify([{ url: thumb }, { url: full }])}'></div></head><body></body></html>`;
      const property = extractProperty(html, 'https://ingatlan.com/35383142');
      expect(property.imageUrls).toEqual([full]);
      expect(property.imageVariants).toEqual([{ key: 'e0/1e/35383142_244742173.jpg', thumb, full, caption: '' }]);
    });

    test('prioritizes the ingatlan.com gallery CDN and ignores UI icons', () => {
      const gallery = [
        'https://ip.ingatlancdn.com/resize/office/800x800/hash1/base64one==?source=gallery',
        'https://ip.ingatlancdn.com/resize/office/1920x1080/hash2/base64two==?source=gallery'
      ];
      const html = `<html><head><base href="https://ingatlan.com/">
        <div data-details-page--gallery-elements-value='${JSON.stringify(gallery.map((url) => ({ url, type: 'image' })))}'></div>
      </head><body>
        <img src="https://assets.ingatlancdn.com/icons/line/general/menu-01.svg" width="24" height="24">
        <img src="https://assets.ingatlancdn.com/searcher-web/images/favicons/favicon-32x32.png" width="32" height="32">
        <img src="https://assets.ingatlancdn.com/searcher-web/build/images/facebook-icon.png" class="social-icon">
        <img src="https://ot.ingatlancdn.com/logo/referensnagy/r_97669_0.jpg" class="avatar">
        <img src="https://d3dogjcsys7uwa.cloudfront.net/wp-content/uploads/news.jpg" class="news-card-image">
      </body></html>`;

      const property = extractProperty(html, 'https://ingatlan.com/35383142');
      expect(property.imageUrls).toEqual(gallery);
      expect(property.imageUrls.join(' ')).not.toMatch(/assets\.ingatlancdn|ot\.ingatlancdn|cloudfront|favicon|facebook/i);
    });
  });
});
