const request = require('supertest');
const crypto = require('crypto');
const { installD1Emulator } = require('./helpers/d1-emulator');

// Emulate the Cloudflare D1 REST API before the app loads
const emulator = installD1Emulator();
const emulatorFetch = global.fetch;

process.env.DEEPSEEK_API_KEY = 'test-deepseek-key';
process.env.DEEPSEEK_BASE_URL = 'https://vision.test/v1';
process.env.DEEPSEEK_VISION_MODEL = 'test-vision-model';
process.env.R2_PUBLIC_DOMAIN = 'https://images.test';

const app = require('../app');
const { getDb } = require('../src/database');
const { analyzePropertyImages } = require('../src/ai-service');

const ANALYSIS_TEXT = 'Structural condition: crack above the window. Repair needed.';

let visionCalls = [];
let visionResponse;

function installVisionMock() {
  global.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input && input.url);

    if (url.includes('/d1/database/')) return emulatorFetch(input, init);

    visionCalls.push({
      url,
      init,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null
    });

    return {
      ok: visionResponse.status >= 200 && visionResponse.status < 300,
      status: visionResponse.status,
      text: async () => JSON.stringify(visionResponse.body),
      json: async () => visionResponse.body
    };
  };
}

async function createHouse(name, imageFilenames = []) {
  const db = await getDb();
  const id = crypto.randomUUID();
  try {
    await db.prepare('INSERT INTO houses (id, name) VALUES (?, ?)').run(id, name);
    for (let i = 0; i < imageFilenames.length; i++) {
      await db.prepare(
        'INSERT INTO house_images (id, house_id, filename, caption, sort_order) VALUES (?, ?, ?, ?, ?)'
      ).run(crypto.randomUUID(), id, imageFilenames[i], 'Photo ' + (i + 1), i);
    }
  } finally {
    await db.close();
  }
  return id;
}

beforeAll(() => {
  installVisionMock();
});

beforeEach(() => {
  visionCalls = [];
  visionResponse = {
    status: 200,
    body: { choices: [{ message: { content: ANALYSIS_TEXT } }] }
  };
  process.env.DEEPSEEK_API_KEY = 'test-deepseek-key';
});

afterEach(() => {
  process.env.DEEPSEEK_API_KEY = 'test-deepseek-key';
});

afterAll(() => {
  emulator.restore();
});

async function waitForVisionStatus(houseId) {
  let last;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    last = await request(app).get(`/api/houses/${houseId}/vision-status`);
    if (last.body.status !== 'running' && last.body.status !== 'idle') return last;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Vision job did not finish: ' + JSON.stringify(last && last.body));
}

describe('POST /api/houses/:id/analyze-vision', () => {
  test('queues the analysis, sends the public URLs to DeepSeek and stores the result', async () => {
    const houseId = await createHouse('Vision House', [
      'house-hunt/2026/01/front.jpg',
      'house-hunt/2026/01/kitchen.jpg'
    ]);

    const res = await request(app).post(`/api/houses/${houseId}/analyze-vision?lang=en`).send({});
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('running');
    expect(res.body.imageCount).toBe(2);

    const status = await waitForVisionStatus(houseId);
    expect(status.status).toBe(200);
    expect(status.body.status).toBe('completed');
    expect(status.body.analysis).toBe(ANALYSIS_TEXT);

    expect(visionCalls).toHaveLength(1);
    const call = visionCalls[0];
    expect(call.url).toBe('https://vision.test/v1/chat/completions');
    expect(call.init.method).toBe('POST');
    expect(call.init.headers.Authorization).toBe('Bearer test-deepseek-key');
    expect(call.body.model).toBe('test-vision-model');
    expect(call.body.stream).toBe(false);

    const content = call.body.messages[0].content;
    expect(content[0].type).toBe('text');
    expect(content[0].text).toContain('STRICT EVIDENCE RULES');
    expect(content.filter(part => part.type === 'image_url').map(part => part.image_url.url)).toEqual([
      'https://images.test/house-hunt/2026/01/front.jpg',
      'https://images.test/house-hunt/2026/01/kitchen.jpg'
    ]);

    const db = await getDb();
    try {
      const house = await db.prepare('SELECT ai_vision_notes, ai_vision_status FROM houses WHERE id = ?').get(houseId);
      expect(house.ai_vision_notes).toBe(ANALYSIS_TEXT);
      expect(house.ai_vision_status).toBe('completed');
    } finally {
      await db.close();
    }
  });

  test('uses a Hungarian prompt for the default language', async () => {
    const houseId = await createHouse('Magyar Ház', ['house-hunt/2026/01/szoba.jpg']);
    const res = await request(app).post(`/api/houses/${houseId}/analyze-vision`).send({});
    expect(res.status).toBe(202);
    await waitForVisionStatus(houseId);
    expect(visionCalls[0].body.messages[0].content[0].text).toContain('Hungarian');
    expect(visionCalls[0].body.messages[0].content[0].text).toContain('Parkolás / garázs');
  });

  test('renders the saved analysis on the house detail page', async () => {
    const houseId = await createHouse('Saved Analysis House', ['house-hunt/2026/01/saved.jpg']);
    const queued = await request(app).post(`/api/houses/${houseId}/analyze-vision`).send({});
    expect(queued.status).toBe(202);
    await waitForVisionStatus(houseId);

    const page = await request(app).get(`/houses/${houseId}?lang=en`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('AI Vision Analysis');
    expect(page.text).toContain('Analyze photos');
    expect(page.text).toContain('Structural condition: crack above the window. Repair needed.');
  });

  test('stores validated AI pre-answers and exposes the summary', async () => {
    const houseId = await createHouse('Pre-answered House', [
      'house-hunt/2026/01/front.jpg',
      'house-hunt/2026/01/living.jpg'
    ]);

    visionResponse = {
      status: 200,
      body: {
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              analysis: '# Report\n\nThe house is in good visible condition.',
              summary: 'Two questions were answered from the photos; hidden systems were not assessed.',
              answers: [
                {
                  question_id: 'q3',
                  option_ids: ['q3_a'],
                  confidence: 0.93,
                  reason: 'Photo 1 shows a covered garage and paved yard parking.'
                },
                {
                  question_id: 'q45',
                  option_ids: ['q45_a'],
                  confidence: 0.81,
                  reason: 'Photo 2 shows intact, freshly painted interior walls.'
                }
              ]
            })
          }
        }]
      }
    };

    const res = await request(app).post(`/api/houses/${houseId}/analyze-vision`).send({});
    expect(res.status).toBe(202);
    expect(res.body.questionCount).toBeGreaterThan(10);

    const status = await waitForVisionStatus(houseId);
    expect(status.body.status).toBe('completed');
    expect(status.body.summary).toContain('Two questions');
    expect(status.body.answerCount).toBe(2);

    const call = visionCalls[0];
    expect(call.body.response_format).toEqual({ type: 'json_object' });
    expect(call.body.messages[0].content[0].text).toContain('STRICT EVIDENCE RULES');
    expect(call.body.messages[0].content[0].text).toContain('[q3] single_choice');

    const db = await getDb();
    try {
      const house = await db.prepare(
        'SELECT ai_vision_summary, ai_vision_answer_count, ai_vision_notes FROM houses WHERE id = ?'
      ).get(houseId);
      expect(house.ai_vision_summary).toContain('Two questions');
      expect(house.ai_vision_answer_count).toBe(2);
      expect(house.ai_vision_notes).toContain('good visible condition');

      const answers = await db.prepare(
        'SELECT question_id, option_id, answer_source, ai_reason, ai_confidence, ai_analyzed_at FROM answers WHERE house_id = ? ORDER BY question_id'
      ).all(houseId);
      expect(answers).toHaveLength(2);
      expect(answers[0]).toMatchObject({
        question_id: 'q3',
        option_id: 'q3_a',
        answer_source: 'ai_vision'
      });
      expect(answers[0].ai_reason).toContain('Photo 1');
      expect(answers[0].ai_confidence).toBeCloseTo(0.93);
      expect(answers[0].ai_analyzed_at).toBeTruthy();
    } finally {
      await db.close();
    }

    const groupPage = await request(app).get(`/quiz/${houseId}/lot_environment?lang=en`);
    expect(groupPage.status).toBe(200);
    expect(groupPage.text).toContain('AI suggestion');
    expect(groupPage.text).toContain('Photo 1 shows a covered garage');
  });

  test('does not overwrite a manually answered question', async () => {
    const houseId = await createHouse('Manual Answer House', ['house-hunt/2026/01/photo.jpg']);

    const db = await getDb();
    try {
      await db.prepare(
        'INSERT INTO answers (house_id, question_id, option_id, answer_source) VALUES (?, ?, ?, ?)'
      ).run(houseId, 'q3', 'q3_b', 'manual');
    } finally {
      await db.close();
    }

    visionResponse = {
      status: 200,
      body: {
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              analysis: '# Report',
              summary: 'One new answer was added.',
              answers: [
                {
                  question_id: 'q3',
                  option_ids: ['q3_a'],
                  confidence: 0.9,
                  reason: 'Photo 1 shows a garage.'
                },
                {
                  question_id: 'q45',
                  option_ids: ['q45_a'],
                  confidence: 0.85,
                  reason: 'The walls look intact.'
                }
              ]
            })
          }
        }]
      }
    };

    await request(app).post(`/api/houses/${houseId}/analyze-vision`).send({});
    const status = await waitForVisionStatus(houseId);
    expect(status.body.status).toBe('completed');
    expect(status.body.answerCount).toBe(1);

    const checkDb = await getDb();
    try {
      const manual = await checkDb.prepare(
        'SELECT option_id, answer_source FROM answers WHERE house_id = ? AND question_id = ?'
      ).get(houseId, 'q3');
      expect(manual.option_id).toBe('q3_b');
      expect(manual.answer_source).toBe('manual');

      const ai = await checkDb.prepare(
        'SELECT option_id, answer_source FROM answers WHERE house_id = ? AND question_id = ?'
      ).get(houseId, 'q45');
      expect(ai.option_id).toBe('q45_a');
      expect(ai.answer_source).toBe('ai_vision');
    } finally {
      await checkDb.close();
    }
  });

  test('keeps eligible AI answers, removes stale catalog answers and reports the total', async () => {
    const houseId = await createHouse('Stale AI Answer House', ['house-hunt/2026/01/photo.jpg']);

    const db = await getDb();
    try {
      await db.prepare(
        "INSERT INTO answers (house_id, question_id, option_id, answer_source, ai_reason, ai_confidence) VALUES (?, ?, ?, 'ai_vision', ?, ?)"
      ).run(houseId, 'q45', 'q45_a', 'Earlier AI answer for a still eligible question.', 0.8);
      await db.prepare(
        "INSERT INTO answers (house_id, question_id, option_id, answer_source, ai_reason, ai_confidence) VALUES (?, ?, ?, 'ai_vision', ?, ?)"
      ).run(houseId, 'q8', 'q8_a', 'Old answer for a question removed from the visual catalog.', 0.8);
    } finally {
      await db.close();
    }

    visionResponse = {
      status: 200,
      body: {
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              analysis: '# Report',
              summary: 'One new visible answer.',
              answers: [{
                question_id: 'q3',
                option_ids: ['q3_a'],
                confidence: 0.9,
                reason: 'Photo 1 shows a garage.'
              }]
            })
          }
        }]
      }
    };

    await request(app).post(`/api/houses/${houseId}/analyze-vision`).send({});
    const status = await waitForVisionStatus(houseId);
    expect(status.body.status).toBe('completed');
    expect(status.body.answerCount).toBe(2);

    const checkDb = await getDb();
    try {
      const rows = await checkDb.prepare(
        'SELECT question_id FROM answers WHERE house_id = ? ORDER BY question_id'
      ).all(houseId);
      expect(rows.map(row => row.question_id)).toEqual(['q3', 'q45']);
    } finally {
      await checkDb.close();
    }
  });

  test('returns 404 for an unknown house', async () => {
    const res = await request(app).post('/api/houses/does-not-exist/analyze-vision').send({});
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('HOUSE_NOT_FOUND');
    expect(visionCalls).toHaveLength(0);
  });

  test('returns 400 when the house has no photos', async () => {
    const houseId = await createHouse('No Photos House');
    const res = await request(app).post(`/api/houses/${houseId}/analyze-vision`).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('NO_IMAGES');
    expect(visionCalls).toHaveLength(0);
  });

  test('returns 400 when photos are not publicly reachable', async () => {
    const publicDomain = process.env.R2_PUBLIC_DOMAIN;
    delete process.env.R2_PUBLIC_DOMAIN;
    const houseId = await createHouse('Private Photos House', ['house-hunt/2026/01/private.jpg']);
    try {
      const res = await request(app).post(`/api/houses/${houseId}/analyze-vision`).send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('IMAGES_NOT_PUBLIC');
      expect(visionCalls).toHaveLength(0);
    } finally {
      process.env.R2_PUBLIC_DOMAIN = publicDomain;
    }
  });

  test('returns 503 when no DeepSeek key is configured', async () => {
    delete process.env.DEEPSEEK_API_KEY;
    const houseId = await createHouse('Unconfigured House', ['house-hunt/2026/01/photo.jpg']);
    const res = await request(app).post(`/api/houses/${houseId}/analyze-vision`).send({});
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('AI_NOT_CONFIGURED');
    expect(visionCalls).toHaveLength(0);
  });

  test('records a failed status when the DeepSeek API fails', async () => {
    visionResponse = { status: 500, body: { error: { message: 'upstream exploded' } } };
    const houseId = await createHouse('Provider Error House', ['house-hunt/2026/01/photo.jpg']);
    const res = await request(app).post(`/api/houses/${houseId}/analyze-vision`).send({});
    expect(res.status).toBe(202);
    const status = await waitForVisionStatus(houseId);
    expect(status.body.status).toBe('failed');
    expect(status.body.code).toBe('AI_PROVIDER_ERROR');
  });

  test('records a rate-limit failure as a failed status', async () => {
    visionResponse = { status: 429, body: { error: { message: 'slow down' } } };
    const houseId = await createHouse('Rate Limited House', ['house-hunt/2026/01/photo.jpg']);
    const res = await request(app).post(`/api/houses/${houseId}/analyze-vision`).send({});
    expect(res.status).toBe(202);
    const status = await waitForVisionStatus(houseId);
    expect(status.body.status).toBe('failed');
    expect(status.body.error).toContain('rate limit');
  });

  test('records an empty analysis as a failed status', async () => {
    visionResponse = { status: 200, body: { choices: [{ message: { content: '   ' } }] } };
    const houseId = await createHouse('Empty Response House', ['house-hunt/2026/01/photo.jpg']);
    const res = await request(app).post(`/api/houses/${houseId}/analyze-vision`).send({});
    expect(res.status).toBe(202);
    const status = await waitForVisionStatus(houseId);
    expect(status.body.status).toBe('failed');
    expect(status.body.code).toBe('AI_EMPTY_RESPONSE');
  });
});

describe('analyzePropertyImages', () => {
  const config = {
    apiKey: 'test-key',
    baseUrl: 'https://vision.test/v1',
    model: 'test-vision-model'
  };

  test('does not duplicate the chat completions path', async () => {
    await analyzePropertyImages(['https://images.test/a.jpg'], 'prompt', {
      config: { ...config, baseUrl: 'https://vision.test/v1/chat/completions/' }
    });

    expect(visionCalls[0].url).toBe('https://vision.test/v1/chat/completions');
  });

  test('rejects calls without publicly reachable images', async () => {
    await expect(analyzePropertyImages(['/uploads/photo.jpg'], 'prompt', { config }))
      .rejects.toMatchObject({ status: 400, code: 'NO_IMAGES' });
    expect(visionCalls).toHaveLength(0);
  });

  test('caps the number of images sent to the model', async () => {
    const urls = Array.from({ length: 20 }, (_, i) => `https://images.test/${i}.jpg`);
    await analyzePropertyImages(urls, 'prompt', { config });

    const imageParts = visionCalls[0].body.messages[0].content.filter(part => part.type === 'image_url');
    expect(imageParts).toHaveLength(12);
  });

  test('requires an API key', async () => {
    await expect(analyzePropertyImages(['https://images.test/a.jpg'], 'prompt', {
      config: { ...config, apiKey: '' }
    })).rejects.toMatchObject({ status: 503, code: 'AI_NOT_CONFIGURED' });
    expect(visionCalls).toHaveLength(0);
  });

  test('disables DeepSeek reasoning and gives the report a larger token budget', async () => {
    await analyzePropertyImages(['https://images.test/a.jpg'], 'prompt', {
      config: {
        ...config,
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-v4-flash-vision-exp'
      }
    });

    expect(visionCalls[0].body.thinking).toEqual({ type: 'disabled' });
    expect(visionCalls[0].body.max_tokens).toBeGreaterThanOrEqual(3000);
  });

  test('rejects a truncated stub instead of storing it as complete', async () => {
    visionResponse = {
      status: 200,
      body: {
        choices: [{
          finish_reason: 'length',
          message: { content: 'Az ingatlanfotók alapján készített elemzésemet az alábbi szakaszokban foglalom össze.' }
        }]
      }
    };

    await expect(analyzePropertyImages(['https://images.test/a.jpg'], 'prompt', { config }))
      .rejects.toMatchObject({ code: 'AI_TRUNCATED_RESPONSE' });
  });
});
