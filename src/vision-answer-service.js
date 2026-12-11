/**
 * Persist AI vision pre-answers without overwriting answers the user has
 * already reviewed or entered manually.
 */
async function applyVisionAnswers(db, houseId, answers, analyzedAt = new Date().toISOString(), allowedQuestionIds = null) {
  const incomingAnswers = Array.isArray(answers) ? answers : [];
  const existing = await db.prepare(
    'SELECT question_id, option_id, answer_source FROM answers WHERE house_id = ?'
  ).all(houseId);
  const byQuestion = new Map(existing.map(answer => [answer.question_id, answer]));
  const allowed = Array.isArray(allowedQuestionIds) ? new Set(allowedQuestionIds) : null;

  let applied = 0;
  await db.transaction(async () => {
    // If the visual question catalog changed, remove AI answers that are no
    // longer eligible. Manual answers are always preserved.
    if (allowed) {
      for (const current of existing) {
        if (current.answer_source === 'ai_vision' && !allowed.has(current.question_id)) {
          await db.prepare(
            "DELETE FROM answers WHERE house_id = ? AND question_id = ? AND answer_source = 'ai_vision'"
          ).run(houseId, current.question_id);
        }
      }
    }

    for (const answer of incomingAnswers) {
      const current = byQuestion.get(answer.question_id);
      const isManual = current && current.option_id && current.answer_source !== 'ai_vision';
      if (isManual) continue;

      const optionId = Array.isArray(answer.option_ids)
        ? answer.option_ids.join(',')
        : String(answer.option_id || '');

      if (!optionId) continue;

      if (current) {
        await db.prepare(
          'UPDATE answers SET option_id = ?, answer_source = ?, ai_reason = ?, ai_confidence = ?, ai_analyzed_at = ? WHERE house_id = ? AND question_id = ?'
        ).run(
          optionId,
          'ai_vision',
          answer.reason || null,
          answer.confidence,
          analyzedAt,
          houseId,
          answer.question_id
        );
      } else {
        await db.prepare(
          'INSERT INTO answers (house_id, question_id, option_id, answer_source, ai_reason, ai_confidence, ai_analyzed_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(
          houseId,
          answer.question_id,
          optionId,
          'ai_vision',
          answer.reason || null,
          answer.confidence,
          analyzedAt
        );
      }
      applied++;
    }
  });

  const totalRow = await db.prepare(
    "SELECT COUNT(*) AS count FROM answers WHERE house_id = ? AND answer_source = 'ai_vision'"
  ).get(houseId);

  return {
    applied,
    total: Number(totalRow && totalRow.count) || 0
  };
}

module.exports = { applyVisionAnswers };
