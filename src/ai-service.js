const crypto = require('crypto');
const { getDb } = require('./database');
const { publicUrlFor } = require('./image-service');
const { validateVisionAnswers } = require('./vision-question-map');

/**
 * Call the configured LLM endpoint with a prompt.
 * Supports OpenAI-compatible APIs (OpenAI, Ollama, LM Studio, etc.)
 */
async function callLLM(prompt, config) {
  const endpoint = (config.endpoint || '').replace(/\/+$/, '');
  const url = endpoint + '/v1/chat/completions';

  const headers = { 'Content-Type': 'application/json' };
  if (config.api_key) {
    headers.Authorization = 'Bearer ' + config.api_key;
  }

  const body = {
    model: config.model || 'default',
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.7,
    max_tokens: 2048
  };

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000)
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`LLM API error ${response.status}: ${text}`);
  }

  const data = await response.json();
  if (data.choices && data.choices[0] && data.choices[0].message) {
    return data.choices[0].message.content;
  }
  throw new Error('Unexpected LLM response format');
}

/**
 * Get the AI configuration from settings.
 */
async function getAIConfig() {
  const db = await getDb();
  try {
    const rows = await db.prepare("SELECT key, value FROM settings WHERE key LIKE 'ai_%'").all();
    const config = {};
    for (const r of rows) config[r.key.replace('ai_', '')] = r.value;
    return config;
  } finally {
    await db.close();
  }
}

// --- DeepSeek Vision (OpenAI-compatible image analysis) ---

const DEFAULT_VISION_BASE_URL = 'https://api.deepseek.com/v1';
const DEFAULT_VISION_MODEL = 'deepseek-v4-flash-vision-exp';
const VISION_MAX_IMAGES = 12;
const VISION_TIMEOUT_MS = 120000;
const DEFAULT_VISION_MAX_TOKENS = 3000;
const DEFAULT_VISION_QA_MAX_TOKENS = 6000;

const DEFAULT_VISION_PROMPT = 'Analyze these property images. Identify structural conditions, ' +
  'note visible damages (cracks, leaks), estimate the overall state of the rooms, and list potential repair needs.';

function normalizeBaseUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

/**
 * Build the chat completions URL from a provider base URL. Accepts both
 * `https://api.deepseek.com/v1` and a full `.../chat/completions` endpoint.
 */
function visionEndpoint(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return '';
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

function visionError(message, status, code, details) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (details) error.details = details;
  return error;
}

/**
 * Resolve the DeepSeek Vision configuration.
 *
 * `DEEPSEEK_*` environment variables take precedence. When no key is present
 * the admin-configured AI settings are used as a fallback so an existing
 * OpenAI-compatible provider keeps working.
 */
async function getVisionConfig() {
  if (process.env.DEEPSEEK_API_KEY) {
    return {
      apiKey: process.env.DEEPSEEK_API_KEY.trim(),
      baseUrl: normalizeBaseUrl(process.env.DEEPSEEK_BASE_URL) || DEFAULT_VISION_BASE_URL,
      model: (process.env.DEEPSEEK_VISION_MODEL || '').trim() || DEFAULT_VISION_MODEL,
      source: 'env'
    };
  }

  const settings = await getAIConfig();
  const apiKey = (settings.api_key || '').trim();
  return {
    apiKey,
    baseUrl: normalizeBaseUrl(settings.endpoint) || DEFAULT_VISION_BASE_URL,
    model: (settings.model || '').trim() || DEFAULT_VISION_MODEL,
    source: apiKey ? 'settings' : 'none'
  };
}

function normalizeImageUrls(imageUrls) {
  const list = Array.isArray(imageUrls) ? imageUrls : [imageUrls];
  return list
    .filter(url => typeof url === 'string')
    .map(url => url.trim())
    .filter(url => /^(https?:\/\/|data:image\/)/i.test(url))
    .slice(0, VISION_MAX_IMAGES);
}

// DeepSeek's vision models reason before writing the answer. That reasoning is
// billed as completion tokens and can exhaust a small token budget, leaving an
// empty or truncated analysis. Thinking is disabled for this extraction task so
// the budget is spent on the actual report.
function isDeepSeekVision(config) {
  return /deepseek/i.test(config.baseUrl || '') || /deepseek/i.test(config.model || '');
}

function visionMaxTokens() {
  const configured = Number.parseInt(process.env.DEEPSEEK_MAX_TOKENS || '', 10);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_VISION_MAX_TOKENS;
}

function visionQaMaxTokens() {
  const configured = Number.parseInt(process.env.DEEPSEEK_QA_MAX_TOKENS || '', 10);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_VISION_QA_MAX_TOKENS;
}

function describeVisionFailure(providerStatus, details) {
  if (providerStatus === 401 || providerStatus === 403) {
    return 'DeepSeek authentication failed — check DEEPSEEK_API_KEY';
  }
  if (providerStatus === 429) {
    return 'DeepSeek rate limit exceeded — please retry later';
  }
  if (providerStatus === 404) {
    return 'DeepSeek model or endpoint not found — check DEEPSEEK_BASE_URL and DEEPSEEK_VISION_MODEL';
  }
  const suffix = details ? `: ${String(details).slice(0, 300)}` : '';
  return `DeepSeek Vision API error ${providerStatus}${suffix}`;
}

function visionErrorStatus(providerStatus) {
  if (providerStatus === 429) return 429;
  if (providerStatus === 408) return 504;
  return 502;
}

/**
 * Extract the assistant text from a chat completion choice. Some providers
 * return an array of content parts instead of a plain string.
 */
function extractVisionText(choice) {
  const content = choice && choice.message ? choice.message.content : null;
  if (Array.isArray(content)) {
    return content.map(part => (typeof part === 'string' ? part : (part && part.text) || '')).join('\n').trim();
  }
  return typeof content === 'string' ? content.trim() : '';
}

/**
 * Parse a JSON answer from the vision model. Models occasionally wrap JSON in
 * a markdown fence despite being asked not to, so accept that form too.
 */
function parseVisionJsonPayload(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (_error) {
      // Try the next candidate.
    }
  }
  return null;
}

/**
 * Send one OpenAI-compatible vision request and return the text plus the
 * provider metadata needed for error handling.
 */
async function requestVisionCompletion(urls, prompt, config, options = {}) {
  const endpoint = visionEndpoint(config.baseUrl);
  if (!endpoint) {
    throw visionError('DEEPSEEK_BASE_URL is not configured', 503, 'AI_NOT_CONFIGURED');
  }

  const body = {
    model: config.model,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        ...urls.map(url => ({ type: 'image_url', image_url: { url } }))
      ]
    }],
    temperature: options.temperature == null ? 0.2 : options.temperature,
    max_tokens: options.maxTokens || visionMaxTokens(),
    stream: false
  };
  if (isDeepSeekVision(config)) {
    body.thinking = { type: 'disabled' };
  }
  if (options.responseFormat) {
    body.response_format = options.responseFormat;
  }

  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + config.apiKey
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(VISION_TIMEOUT_MS)
    });
  } catch (error) {
    const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw visionError(
      timedOut
        ? 'DeepSeek Vision request timed out'
        : 'DeepSeek Vision request failed: ' + error.message,
      timedOut ? 504 : 502,
      timedOut ? 'AI_TIMEOUT' : 'AI_UNREACHABLE'
    );
  }

  if (!response.ok) {
    const details = await response.text().catch(() => '');
    throw visionError(
      describeVisionFailure(response.status, details),
      visionErrorStatus(response.status),
      'AI_PROVIDER_ERROR',
      details ? String(details).slice(0, 500) : ''
    );
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw visionError('DeepSeek returned an invalid JSON response', 502, 'AI_INVALID_RESPONSE');
  }

  const choice = data && data.choices && data.choices[0];
  const text = extractVisionText(choice);

  if (!text) {
    throw visionError('DeepSeek returned an empty analysis', 502, 'AI_EMPTY_RESPONSE');
  }

  // A reasoning model can stop at max_tokens after emitting only an intro.
  // Do not persist such a stub as a completed analysis.
  const minLength = Number.isFinite(options.minLength) ? options.minLength : 200;
  if (choice.finish_reason === 'length' && text.length < minLength) {
    throw visionError(
      'DeepSeek stopped before the analysis was complete — increase DEEPSEEK_MAX_TOKENS',
      502,
      'AI_TRUNCATED_RESPONSE'
    );
  }

  return {
    text,
    finishReason: (choice && choice.finish_reason) || null,
    usage: (data && data.usage) || null
  };
}

/**
 * Analyze several property images with a vision-capable DeepSeek model.
 *
 * Images are referenced by public URL (R2 public bucket domain) or embedded as
 * data URLs, so the model receives the pixels directly.
 *
 * @param {string[]} imageUrls - public image URLs or data:image URLs
 * @param {string} [prompt] - instruction sent alongside the images
 * @param {{config?: object}} [options]
 * @returns {Promise<string>} analysis text
 */
async function analyzePropertyImages(imageUrls, prompt, options = {}) {
  const urls = normalizeImageUrls(imageUrls);
  if (urls.length === 0) {
    throw visionError('No publicly accessible image URLs to analyze', 400, 'NO_IMAGES');
  }

  const config = options.config || await getVisionConfig();
  if (!config.apiKey) {
    throw visionError(
      'DeepSeek Vision is not configured. Set DEEPSEEK_API_KEY (see .env.example).',
      503,
      'AI_NOT_CONFIGURED'
    );
  }

  const text = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : DEFAULT_VISION_PROMPT;
  const result = await requestVisionCompletion(urls, text, config, {
    maxTokens: visionMaxTokens()
  });
  return result.text;
}

/**
 * One vision call that returns both a human-readable condition report and
 * structured answers for the visually verifiable inspection questions.
 *
 * The question catalog comes from vision-question-map.js. Only answers whose
 * question, option and written reason validate are returned.
 */
async function analyzePropertyImagesWithQuestions(imageUrls, questionCatalog, prompt, options = {}) {
  const urls = normalizeImageUrls(imageUrls);
  if (urls.length === 0) {
    throw visionError('No publicly accessible image URLs to analyze', 400, 'NO_IMAGES');
  }

  const config = options.config || await getVisionConfig();
  if (!config.apiKey) {
    throw visionError(
      'DeepSeek Vision is not configured. Set DEEPSEEK_API_KEY (see .env.example).',
      503,
      'AI_NOT_CONFIGURED'
    );
  }

  const text = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : DEFAULT_VISION_PROMPT;
  const result = await requestVisionCompletion(urls, text, config, {
    maxTokens: options.maxTokens || visionQaMaxTokens(),
    responseFormat: { type: 'json_object' },
    minLength: 40
  });

  const parsed = parseVisionJsonPayload(result.text);
  if (!parsed) {
    // Older prompts/providers may return a plain report. Keep the analysis
    // usable instead of failing the whole job, but there are no structured
    // answers to store in that case.
    return {
      analysis: result.text,
      summary: '',
      answers: [],
      usage: result.usage
    };
  }

  const analysis = String(parsed.analysis || parsed.report || '').trim();
  const summary = String(parsed.summary || '').trim();
  const answers = validateVisionAnswers(parsed.answers, questionCatalog, {
    minConfidence: options.minConfidence
  });

  if (!analysis && !summary && answers.length === 0) {
    throw visionError('DeepSeek returned no usable analysis or answers', 502, 'AI_EMPTY_RESPONSE');
  }

  return {
    analysis: analysis || summary,
    summary,
    answers,
    usage: result.usage
  };
}

/**
 * Download the bytes for a stored image. Images live in Cloudflare R2, so the
 * value stored on the answer (a public URL or key) is resolved and fetched
 * over HTTP instead of being read from the local filesystem.
 */
async function fetchImageBuffer(imagePath) {
  const url = publicUrlFor(imagePath);
  if (!url) return null;

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) return null;
    const arrayBuffer = await response.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      contentType: (response.headers.get('content-type') || '').split(';')[0] || guessMimeType(url)
    };
  } catch {
    return null;
  }
}

function guessMimeType(url) {
  const pathname = url.split('?')[0].toLowerCase();
  if (pathname.endsWith('.png')) return 'image/png';
  if (pathname.endsWith('.gif')) return 'image/gif';
  if (pathname.endsWith('.webp')) return 'image/webp';
  if (pathname.endsWith('.bmp')) return 'image/bmp';
  if (pathname.endsWith('.svg')) return 'image/svg+xml';
  return 'image/jpeg';
}

/**
 * Compute SHA-256 hash of a stored image for caching AI descriptions.
 */
async function computeImageHash(imagePath) {
  const image = await fetchImageBuffer(imagePath);
  if (!image) return null;
  return crypto.createHash('sha256').update(image.buffer).digest('hex');
}

/**
 * Analyze an image using the LLM (vision-capable models).
 * Caches result by image hash.
 */
async function analyzeImage(imagePath, config, lang) {
  const image = await fetchImageBuffer(imagePath);
  if (!image) return null;

  const hash = crypto.createHash('sha256').update(image.buffer).digest('hex');

  // Check cache
  const db = await getDb();
  try {
    const cached = await db.prepare('SELECT description FROM image_descriptions WHERE image_hash = ?').get(hash);
    if (cached) return cached.description;
  } finally {
    await db.close();
  }

  const base64Image = image.buffer.toString('base64');
  const mimeType = image.contentType || 'image/jpeg';

  const endpoint = (config.endpoint || '').replace(/\/+$/, '');
  const url = endpoint + '/v1/chat/completions';

  const headers = { 'Content-Type': 'application/json' };
  if (config.api_key) {
    headers.Authorization = 'Bearer ' + config.api_key;
  }

  const body = {
    model: config.model || 'default',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: (lang === 'en' ? 'Answer in English.' : 'Válaszolj magyarul.') + ' Describe what you see in this house inspection image. Focus on the condition of the property, any visible issues, materials, and overall state. Be concise but thorough.' },
        { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64Image}` } }
      ]
    }],
    max_tokens: 512
  };

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000)
    });

    if (!response.ok) return null;

    const data = await response.json();
    const description = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : null;

    if (description) {
      // Cache the result
      const db2 = await getDb();
      try {
        await db2.prepare(
          'INSERT OR REPLACE INTO image_descriptions (id, image_hash, image_path, description) VALUES (?, ?, ?, ?)'
        ).run(crypto.randomUUID(), hash, imagePath, description);
      } finally {
        await db2.close();
      }
    }

    return description;
  } catch {
    return null;
  }
}

/**
 * Build a section prompt for the AI report.
 */
function buildSectionPrompt(section, houseData, lang) {
  const langInstr = lang === 'en'
    ? 'Answer in English.'
    : 'Válaszolj magyarul.';

  const houseInfo = `Property: ${houseData.house.name}` +
    (houseData.house.address ? `, Address: ${houseData.house.address}` : '') +
    (houseData.house.asking_price ? `, Asking price: ${Number(houseData.house.asking_price).toLocaleString()} Ft` : '') +
    (houseData.house.notes ? `\nNotes: ${houseData.house.notes}` : '');

  const answers = section.questions.map(q => {
    const parts = [];
    if (q.selectedOption) {
      parts.push(`${q.text}: ${q.selectedOption.text} (score: ${q.selectedOption.score}/10, impact: ${q.selectedOption.impact || 'neutral'})`);
      if (q.selectedOption.estimatedCost) parts.push(`  Estimated cost: ${q.selectedOption.estimatedCost}`);
    } else {
      parts.push(`${q.text}: Not answered`);
    }
    if (q.answer && q.answer.notes) parts.push(`  Notes: ${q.answer.notes}`);
    if (q.answer && q.answer.image_description) parts.push(`  Image observation: ${q.answer.image_description}`);
    return parts.join('\n');
  }).join('\n');

  return `${langInstr}

You are a professional house inspector writing a report section about "${section.name}" for a property inspection report.

${houseInfo}

Section: ${section.name} (Score: ${section.score}%)
Inspection findings:
${answers}

Write a professional, flowing narrative paragraph about this section's findings. Do NOT use bullet points, question numbers, or Q&A format. Write it as if you are describing the property in a book — natural, readable prose that a buyer would find easy to understand. Include specific findings, condition assessments, and any cost implications where relevant.`;
}

/**
 * Build a summary prompt from all section reports.
 */
function buildSummaryPrompt(sectionReports, houseData, lang) {
  const langInstr = lang === 'en'
    ? 'Answer in English.'
    : 'Válaszolj magyarul.';

  const houseInfo = `Property: ${houseData.house.name}` +
    (houseData.house.address ? `, Address: ${houseData.house.address}` : '') +
    (houseData.house.asking_price ? `, Asking price: ${Number(houseData.house.asking_price).toLocaleString()} Ft` : '');

  const sectionsText = sectionReports.map(r =>
    `--- ${r.section_name} ---\n${r.report_text}`
  ).join('\n\n');

  return `${langInstr}

You are a professional house inspector writing an executive summary for a property inspection report.

${houseInfo}
Overall Score: ${houseData.overallScore}%

The following section reports have been written:

${sectionsText}

Write a comprehensive executive summary that synthesizes all the section findings into a cohesive overview. Include:
- Overall property condition assessment
- Key strengths and concerns
- Major cost items if any
- A clear buy/don't-buy recommendation with reasoning

Write in natural, flowing prose — like a professional report summary. No bullet points or numbered lists.`;
}

/**
 * Run async AI report generation for a house.
 * Generates section-by-section, then a summary.
 * Stores results in ai_reports table (old reports preserved).
 */
async function generateReport(houseId, houseData, lang) {
  const config = await getAIConfig();
  const reportId = crypto.randomUUID();

  // Create initial pending report
  const db = await getDb();
  try {
    const inputSnapshot = JSON.stringify({
      overallScore: houseData.overallScore,
      groups: houseData.groups.map(g => ({
        name: g.name,
        score: g.score,
        answered: g.answered,
        total: g.total,
        questions: g.questions.map(q => ({
          text: q.text,
          answer: q.selectedOption ? q.selectedOption.text : null,
          score: q.selectedOption ? q.selectedOption.score : null,
          notes: q.answer ? q.answer.notes : null,
          imageDescription: q.answer ? q.answer.image_description : null
        }))
      }))
    });

    await db.prepare(
      'INSERT INTO ai_reports (id, house_id, status, lang, input_snapshot, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(reportId, houseId, 'generating', lang, inputSnapshot, new Date().toISOString());
  } finally {
    await db.close();
  }

  try {
    // Generate section reports
    const sectionReports = [];
    for (const group of houseData.groups) {
      if (group.answered === 0) continue;

      const prompt = buildSectionPrompt(group, houseData, lang);
      const text = await callLLM(prompt, config);

      sectionReports.push({
        section_name: group.name,
        report_text: text,
        score: group.score
      });
    }

    // Generate summary from all sections
    let summary = '';
    if (sectionReports.length > 0) {
      const summaryPrompt = buildSummaryPrompt(sectionReports, houseData, lang);
      summary = await callLLM(summaryPrompt, config);
    }

    // Save completed report
    const db2 = await getDb();
    try {
      const reportData = JSON.stringify({ sections: sectionReports });
      await db2.prepare(
        'UPDATE ai_reports SET status = ?, report_text = ?, summary = ?, completed_at = ? WHERE id = ?'
      ).run('completed', reportData, summary, new Date().toISOString(), reportId);
    } finally {
      await db2.close();
    }

    return { id: reportId, status: 'completed' };
  } catch (err) {
    // Mark as failed
    const db3 = await getDb();
    try {
      await db3.prepare(
        'UPDATE ai_reports SET status = ?, report_text = ?, completed_at = ? WHERE id = ?'
      ).run('failed', err.message, new Date().toISOString(), reportId);
    } finally {
      await db3.close();
    }

    return { id: reportId, status: 'failed', error: err.message };
  }
}

module.exports = {
  callLLM,
  getAIConfig,
  getVisionConfig,
  analyzePropertyImages,
  analyzePropertyImagesWithQuestions,
  computeImageHash,
  analyzeImage,
  generateReport,
  buildSectionPrompt,
  buildSummaryPrompt,
  DEFAULT_VISION_PROMPT,
  DEFAULT_VISION_BASE_URL,
  DEFAULT_VISION_MODEL,
  VISION_MAX_IMAGES
};
