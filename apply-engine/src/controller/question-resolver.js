// Resolves required questions the deterministic matcher could not place: one batched
// cheap-model call per page, grounded only in the applicant's own answer bank. A proposal is
// accepted only when it is confident and, for choice controls, is one of the page's options.

const MAX_QUESTIONS = 20;
// Topics the model may never settle by inference: they are claims about the applicant's schedule,
// experience or leadership that the bank does not state (Target: the model answered
// "available on weekends and holidays?" with No). These always stop for the applicant.
const PERSONAL_CLAIM = /\b(?:weekends?|holidays?|shifts?|overnight|evenings?|travel|years? of (?:\w+ )?experience|leadership|led|leading|team size|size of the teams?|managed|supervis\w*|pronouns?|how many (?:prior )?internships?|master'?s?|mba|ph ?d|doctora\w*|(?<!under)graduate (?:degree|gpa|school|program))\b/i;
const MIN_CONFIDENCE = 0.9;
const RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["answers"],
  properties: {
    answers: {
      type: "array",
      maxItems: MAX_QUESTIONS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["index", "answer", "confidence", "basis"],
        properties: {
          index: { type: "integer" },
          answer: { type: "string" },
          confidence: { type: "number" },
          basis: { type: "string" }
        }
      }
    }
  }
});

function text(value, limit) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, limit) : "";
}

export function sanitizeQuestions(questions) {
  if (!Array.isArray(questions) || !questions.length || questions.length > MAX_QUESTIONS) return [];
  return questions.map(item => ({
    label: text(item?.label, 200),
    question: text(item?.question, 500) || text(item?.label, 200),
    kind: text(item?.kind, 40) || "text",
    options: Array.isArray(item?.options) ? item.options.map(option => text(option, 200)).filter(Boolean).slice(0, 60) : []
  })).filter(item => item.question);
}

// The bank the model may draw from: compiled answers minus credentials, plus recorded entries
// reduced to their answers. Nothing else about the applicant is sent.
export function answerBank(answers) {
  const { credentials, recorded, ...rest } = answers ?? {};
  const bank = structuredClone(rest);
  bank.recordedAnswers = Object.fromEntries(Object.entries(recorded ?? {}).map(([id, entry]) => [
    id,
    { asked: entry.exact?.slice(0, 3) ?? [], answer: entry.kind === "options" ? entry.options : entry.value }
  ]));
  return bank;
}

export function createQuestionResolver({ model, host = "" } = {}) {
  return async function resolveQuestions(rawQuestions, { answers, employerHost = host } = {}) {
    const questions = sanitizeQuestions(rawQuestions);
    if (!questions.length || !model || typeof model.completeJson !== "function") return { entries: {}, asked: questions.length, accepted: 0 };
    let response;
    try {
      response = await model.completeJson({
        task: "question_resolution",
        context: {
          rules: [
            "Answer each application question using only the applicant's answer bank.",
            "When options are listed, the answer must be copied exactly from the options or be null.",
            "Never invent facts, dates, employers, or preferences. If the bank does not settle it, answer with an empty string and confidence 0.",
            "Written essay prompts always get an empty string."
          ],
          employer: employerHost,
          answerBank: answerBank(answers),
          questions: questions.map((item, index) => ({ index, question: item.question, kind: item.kind, options: item.options }))
        },
        responseSchema: RESPONSE_SCHEMA
      });
    } catch {
      return { entries: {}, asked: questions.length, accepted: 0, error: "model_unavailable" };
    }
    const entries = {};
    for (const proposal of Array.isArray(response?.answers) ? response.answers : []) {
      const question = questions[proposal?.index];
      const answer = text(proposal?.answer, 400);
      if (!question || !answer || !(Number(proposal.confidence) >= MIN_CONFIDENCE) || !(Number(proposal.confidence) <= 1)) continue;
      if (PERSONAL_CLAIM.test(question.question)) continue;
      if (question.options.length && !question.options.includes(answer)) continue;
      if (!question.options.length && /\b(?:why|describe|tell us|explain)\b/i.test(question.question) && answer.length > 120) continue;
      const id = `ai_${proposal.index}_${Date.now().toString(36)}`;
      entries[id] = {
        kind: question.options.length ? "options" : "value",
        exact: [question.question, question.label].filter(Boolean),
        patterns: [],
        guards: [],
        control: question.options.length ? "choice" : "any",
        scope: "employer",
        employer: employerHost || "unknown.invalid",
        ...(question.options.length ? { options: [answer] } : { value: answer }),
        basis: text(proposal.basis, 300)
      };
    }
    return { entries, asked: questions.length, accepted: Object.keys(entries).length };
  };
}
