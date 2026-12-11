const {
  getVisionQuestionCatalog,
  validateVisionAnswers,
  buildVisionQuestionPrompt
} = require('../src/vision-question-map');

describe('vision question catalog', () => {
  const catalog = getVisionQuestionCatalog('hu');

  test('contains only visually verifiable questions', () => {
    const ids = catalog.map(question => question.id);
    expect(ids).toContain('q3');
    expect(ids).toContain('q45');
    expect(ids).toContain('q75');
    expect(ids).not.toContain('q1');
    expect(ids).not.toContain('q102');
    expect(ids).not.toContain('q121');
  });

  test('builds a prompt with evidence rules and JSON output instructions', () => {
    const prompt = buildVisionQuestionPrompt({
      lang: 'hu',
      catalog,
      imageCaptions: ['Elölnézet', 'Kert']
    });

    expect(prompt).toContain('STRICT EVIDENCE RULES');
    expect(prompt).toContain('1. Elölnézet');
    expect(prompt).toContain('[q3] single_choice');
    expect(prompt).toContain('"question_id": "q3"');
    expect(prompt).toContain('Hungarian');
  });
});

describe('validateVisionAnswers', () => {
  const catalog = getVisionQuestionCatalog('hu');

  test('accepts a valid single-choice answer', () => {
    const answers = validateVisionAnswers([{
      question_id: 'q3',
      option_ids: ['q3_a'],
      confidence: 0.92,
      reason: 'A 2. képen fedett garázs és udvari parkoló látható.'
    }], catalog);

    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({
      question_id: 'q3',
      option_ids: ['q3_a'],
      option_id: 'q3_a',
      confidence: 0.92
    });
  });

  test('rejects unknown questions, invalid options and low confidence', () => {
    const answers = validateVisionAnswers([
      { question_id: 'q1', option_ids: ['q1_a'], confidence: 0.9, reason: 'Nem fotózható.' },
      { question_id: 'q3', option_ids: ['q3_bad'], confidence: 0.9, reason: 'Érvénytelen opció.' },
      { question_id: 'q45', option_ids: ['q45_a'], confidence: 0.2, reason: 'Bizonytalan.' }
    ], catalog);

    expect(answers).toHaveLength(0);
  });

  test('requires a written justification', () => {
    const answers = validateVisionAnswers([{
      question_id: 'q3',
      option_ids: ['q3_a'],
      confidence: 0.9,
      reason: ''
    }], catalog);

    expect(answers).toHaveLength(0);
  });

  test('accepts multiple options for multi-choice and rejects multiple for single-choice', () => {
    const answers = validateVisionAnswers([
      {
        question_id: 'q29',
        option_ids: ['q29_a', 'q29_b'],
        confidence: 0.8,
        reason: 'A kémény és a bádogozás is látható.'
      },
      {
        question_id: 'q3',
        option_ids: ['q3_a', 'q3_c'],
        confidence: 0.8,
        reason: 'Két opció egy single-choice kérdésnél.'
      }
    ], catalog);

    expect(answers).toHaveLength(1);
    expect(answers[0].question_id).toBe('q29');
    expect(answers[0].option_ids).toEqual(['q29_a', 'q29_b']);
  });

  test('keeps the higher-confidence duplicate', () => {
    const answers = validateVisionAnswers([
      { question_id: 'q3', option_ids: ['q3_a'], confidence: 0.7, reason: 'Első észlelés.' },
      { question_id: 'q3', option_ids: ['q3_c'], confidence: 0.95, reason: 'Pontosabb észlelés.' }
    ], catalog);

    expect(answers).toHaveLength(1);
    expect(answers[0].option_ids).toEqual(['q3_c']);
  });
});
