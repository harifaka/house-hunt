const { loadQuestions } = require('./questions');

/**
 * Questions that can be answered from property photos with direct visual
 * evidence. Each rule tells the model what must be visible before it may
 * answer. Questions about ownership, legal status, hidden defects, measured
 * values or maintenance history are intentionally excluded.
 *
 * The rule is also a guardrail: if the photo does not show the relevant
 * object or surface, the model must leave the question unanswered. A missing
 * object in a photo is never evidence that it is missing in the property.
 */
const VISUAL_QUESTION_RULES = {
  q3: 'Only if a garage, carport or paved yard parking area is clearly visible. Do not infer from a street view where no parking area is shown.',
  q6: 'Only if the slope of the lot or a visible drainage channel / water trap can be seen.',
  q7: 'Judge only the visible garden: planted, maintained, overgrown or bare. Do not guess unseen parts of the lot.',
  q8: 'Only if a fence or gate is visible. Do not mark it missing just because it is outside the frame.',
  q11: 'Only if the plinth / foundation edge is visible close enough to see cracks or damp.',
  q12: 'Only if the wall material is visually identifiable (brick, block, mixed).',
  q13: 'Only if the facade surface is visible. A clean visible area supports good condition; do not infer unseen walls.',
  q14: 'Only if insulation boards, a visible insulation layer or its edge is clearly visible. Absence of visible insulation is NOT evidence that it does not exist.',
  q15: 'Only if a balcony, terrace railing or similar facade element is visible.',
  q17: 'Only if gutters or downpipes are visible.',
  q19: 'Only if steps, walkways or paved surfaces are visible.',
  q21: 'Only if the facade paint / finish is visible.',
  q22: 'Only if facade surfaces are clearly visible. "No visible sign" may be selected only for the surfaces actually shown.',
  q25: 'Only if the roof covering is visible enough to identify the material and condition.',
  q29: 'Only if roof penetrations, chimneys or flashing are visible.',
  q32: 'Only if roof drainage (gutters, downpipes, slope) is visible.',
  q34: 'Only if windows are visible enough to judge frame material and glazing type.',
  q36: 'Only if the entrance door is visible.',
  q38: 'Only if thresholds or window sills are visible.',
  q40: 'Only if garage or storage doors are visible.',
  q44: 'Only if interior floor surfaces are visible.',
  q45: 'Only if interior wall surfaces are visible. Do not infer hidden walls or moisture.',
  q52: 'Only if built-in storage, pantry or wardrobes are visible.',
  q53: 'Judge only the cleanliness / presentation visible in the photos.',
  q54: 'Only if stairs or level changes are visible.',
  q55: 'Judge only the visible interior style and condition.',
  q56: 'Only if floor-to-door / floor-to-wall junctions are visible.',
  q59: 'Only if exposed indoor pipes or wiring are visible. Do not infer hidden piping.',
  q60: 'Only if mould, damp stains or ventilation openings are visible. Smell cannot be assessed.',
  q64: 'Only if bathroom grout / waterproofing surfaces are visible.',
  q65: 'Only if a bathtub / shower tray is visible.',
  q68: 'Only if kitchen or bathroom tiles / surfaces are visible.',
  q69: 'Only if limescale or water staining is visible.',
  q72: 'Judge only the visible kitchen layout and storage.',
  q73: 'Only if basement walls / floor are visible. Do not infer dryness from a single dry-looking corner.',
  q74: 'Only if basement wall / ceiling structure is visible.',
  q75: 'Only if the garage interior, floor or door is visible.',
  q76: 'Only if a hobby room / gym is visible.',
  q77: 'Only if a shed or storage room is visible.',
  q78: 'Only if basement mechanical equipment is visible.',
  q85: 'Only if the electrical distribution board is visible.',
  q90: 'Only if water pipes are exposed and their material is visible.',
  q93: 'Only if the hot-water source (boiler, combi, solar) is visible.',
  q112: 'Only if the chimney is visible.',
  q115: 'Only if wall surfaces with possible damp / salt damage are visible.'
};

const DEFAULT_MIN_CONFIDENCE = 0.6;

function getVisionQuestionCatalog(lang = 'hu') {
  const data = loadQuestions();
  const catalog = [];

  for (const group of data.groups) {
    for (const question of group.questions) {
      const rule = VISUAL_QUESTION_RULES[question.id];
      if (!rule) continue;
      catalog.push({
        id: question.id,
        groupId: group.id,
        text: question.text[lang] || question.text.hu,
        type: question.type,
        hint: rule,
        options: question.options.map(option => ({
          id: option.id,
          text: option.text[lang] || option.text.hu
        }))
      });
    }
  }

  return catalog;
}

function normalizeOptionIds(value) {
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map(item => item.trim()).filter(Boolean);
  return [];
}

/**
 * Keep only answers that are backed by a valid option, a written reason and a
 * confidence above the threshold. Unknown question IDs and invalid option IDs
 * are discarded so a malformed model response can never corrupt the quiz.
 */
function validateVisionAnswers(rawAnswers, catalog, options = {}) {
  if (!Array.isArray(rawAnswers)) return [];

  const minConfidence = Number.isFinite(options.minConfidence)
    ? options.minConfidence
    : DEFAULT_MIN_CONFIDENCE;
  const byId = new Map(catalog.map(question => [question.id, question]));
  const accepted = new Map();

  for (const raw of rawAnswers) {
    if (!raw || typeof raw !== 'object') continue;

    const question = byId.get(String(raw.question_id || ''));
    if (!question) continue;

    const validOptionIds = new Set(question.options.map(option => option.id));
    const optionIds = [...new Set(normalizeOptionIds(raw.option_ids))]
      .filter(optionId => validOptionIds.has(optionId));

    if (optionIds.length === 0) continue;
    if (question.type === 'single_choice' && optionIds.length !== 1) continue;

    const reason = String(raw.reason || raw.evidence || '').trim();
    if (reason.length < 8) continue;

    const confidence = Number(raw.confidence);
    if (!Number.isFinite(confidence) || confidence < minConfidence || confidence > 1) continue;

    const existing = accepted.get(question.id);
    if (!existing || confidence > existing.confidence) {
      accepted.set(question.id, {
        question_id: question.id,
        option_ids: optionIds,
        option_id: optionIds.join(','),
        confidence,
        reason
      });
    }
  }

  const order = new Map(catalog.map((question, index) => [question.id, index]));
  return [...accepted.values()].sort((a, b) => order.get(a.question_id) - order.get(b.question_id));
}

function buildImageCaptionLines(imageCaptions) {
  return imageCaptions.map((caption, index) => {
    const text = String(caption || '').trim();
    return `${index + 1}. ${text || '(no caption)'}`;
  }).join('\n');
}

function buildQuestionCatalogLines(catalog) {
  return catalog.map(question => {
    const options = question.options
      .map(option => `  ${option.id}: ${option.text}`)
      .join('\n');
    return `[${question.id}] ${question.type}: ${question.text}\n${options}\n  Evidence rule: ${question.hint}`;
  }).join('\n\n');
}

function buildVisionQuestionPrompt({ lang = 'hu', catalog, imageCaptions = [] }) {
  const language = lang === 'en' ? 'English' : 'Hungarian';
  const captionLines = buildImageCaptionLines(imageCaptions);
  const catalogLines = buildQuestionCatalogLines(catalog);

  return [
    'You are a property inspection assistant. Analyze the attached photos of one property.',
    '',
    'STRICT EVIDENCE RULES',
    '- Only state what is directly visible in the photos.',
    '- If something is not visible, do NOT infer that it is missing, broken or absent in the property. "Not visible" is not evidence.',
    '- Do not answer legal, ownership, documentation, measurement, hidden-defect or maintenance-history questions.',
    '- Do not claim that equipment works, is operational or has been maintained; judge only visible condition.',
    '- For every generated answer, name the photo (for example "photo 3") and the visible detail that supports it.',
    '- If a question cannot be answered from the photos, omit it. It is always better to omit than to guess.',
    '- Answer a question only with option IDs that belong to that question.',
    '',
    'PHOTOS',
    captionLines || '(no captions)',
    '',
    'QUESTION CATALOG — answer only these questions',
    catalogLines,
    '',
    'TASK',
    `1. Write a concise property condition report in ${language}, using short markdown sections (maximum about 500 words).`,
    `2. Answer only the catalog questions that have clear visual evidence.`,
    `3. Add a short justification (maximum 25 words) for every answer, naming the photo and what is visible.`,
    `4. Add a 2-3 sentence summary in ${language} about the generated answers and what could not be assessed.`,
    '5. Return ONLY a valid JSON object with this exact shape:',
    '{',
    '  "analysis": "markdown report",',
    '  "summary": "2-3 sentences",',
    '  "answers": [',
    '    {"question_id": "q3", "option_ids": ["q3_a"], "confidence": 0.9, "reason": "Photo 2 shows a covered garage and paved yard parking."}',
    '  ]',
    '}',
    'Do not wrap the JSON in markdown fences. Do not include any text outside the JSON object.'
  ].join('\n');
}

module.exports = {
  VISUAL_QUESTION_RULES,
  DEFAULT_MIN_CONFIDENCE,
  getVisionQuestionCatalog,
  validateVisionAnswers,
  buildVisionQuestionPrompt
};
