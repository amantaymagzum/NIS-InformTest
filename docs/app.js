'use strict';

const storageKey = 'infosec-quiz.attempt.v2';
const total = 60;
const byId = (id) => document.getElementById(id);
const startScreen = byId('start-screen');
const quizScreen = byId('quiz-screen');
const resultScreen = byId('result-screen');
const startForm = byId('start-form');
const nameField = byId('student-name');
const classField = byId('student-class');
const startButton = startForm.querySelector('button');
const startMessage = byId('start-message');
const answerForm = byId('answer-form');
const questionTitle = byId('question-title');
const casePanel = byId('case');
const optionsField = byId('options');
const nextButton = byId('next-button');
const resultTitle = byId('result-title');
const resultContent = byId('result-content');
const resultMessage = byId('result-message');
const retryActions = byId('retry-actions');

function resolveApiOrigin() {
  try {
    const url = new URL(globalThis.QUIZ_API_ORIGIN);
    if (url.href !== url.origin + '/') return null;
    if (url.protocol === 'https:' || (url.protocol === 'http:' && url.origin === location.origin)) {
      return url.origin;
    }
  } catch {
    // The GitHub Pages configuration has not been filled in.
  }
  return null;
}

const apiOrigin = resolveApiOrigin();

function readAttempt() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey));
    if (typeof saved?.attemptId === 'string' && Array.isArray(saved.questions) &&
      saved.questions.length === total && Array.isArray(saved.answers) && saved.answers.length <= total) {
      return saved;
    }
  } catch {
    // The test can run even when browser storage is unavailable.
  }
  return null;
}

let attempt = readAttempt();
let sending = false;

function saveAttempt() {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(attempt));
  } catch {
    // Keep the current attempt in memory.
  }
}

async function api(path, init) {
  const response = await fetch(new URL(path, apiOrigin), { credentials: 'omit', ...init });
  let body;
  try {
    body = await response.json();
  } catch {
    body = {};
  }
  if (!response.ok) {
    const error = new Error(body.error || 'Не удалось связаться с сервером.');
    error.status = response.status;
    throw error;
  }
  return body;
}

function showMessage(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

function showQuestion() {
  const position = attempt.answers.length;
  const question = attempt.questions[position];

  startScreen.hidden = true;
  quizScreen.hidden = false;
  byId('question-topic').textContent = question.title;
  byId('question-count').textContent = `Вопрос ${position + 1} из ${total}`;
  questionTitle.textContent = question.prompt;

  casePanel.hidden = !question.situation;
  if (question.situation) {
    const [title, ...details] = question.situation;
    byId('case-title').textContent = title;
    byId('case-details').replaceChildren(...details.map((detail) => {
      const item = document.createElement('li');
      item.textContent = detail;
      return item;
    }));
  }

  optionsField.replaceChildren(...question.options.map(({ id, text }) => {
    const label = document.createElement('label');
    label.className = 'option';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'answer';
    input.value = id;
    input.required = true;
    const optionText = document.createElement('span');
    optionText.textContent = text;
    label.append(input, optionText);
    return label;
  }));

  nextButton.disabled = true;
  nextButton.textContent = position === total - 1 ? 'Завершить' : 'Далее';
  questionTitle.focus();
}

function showResult() {
  const { name, className, score, total: questionCount } = attempt.result;
  resultTitle.textContent = 'Тест завершён';
  byId('result-student').textContent = `${name} · ${className}`;
  byId('result-score').textContent = `${score} из ${questionCount}`;
  resultContent.hidden = false;
  resultTitle.focus();
}

async function finish() {
  if (sending) return;
  startScreen.hidden = true;
  quizScreen.hidden = true;
  resultScreen.hidden = false;
  if (attempt.result) {
    showResult();
    return;
  }

  sending = true;
  retryActions.hidden = true;
  showMessage(resultMessage, '');
  resultTitle.textContent = 'Сохраняем результат…';
  resultTitle.focus();

  const { attemptId, version, name, className, questions, answers } = attempt;
  try {
    attempt.result = await api('/api/results', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attemptId,
        version,
        name,
        className,
        answers: Object.fromEntries(questions.map(({ id }, index) => [id, answers[index]])),
      }),
    });
    saveAttempt();
    showResult();
  } catch (error) {
    resultTitle.textContent = 'Результат ещё не сохранён';
    showMessage(resultMessage, error.status
      ? error.message
      : 'Не удалось связаться с сервером. Ответы остались в этой вкладке.');
    retryActions.hidden = error.status >= 400 && error.status < 500;
    resultTitle.focus();
  } finally {
    sending = false;
  }
}

for (const field of [nameField, classField]) {
  field.addEventListener('input', () => field.setCustomValidity(''));
}

startForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (attempt || startButton.disabled) return;
  const name = nameField.value.normalize('NFC').trim().replace(/\s+/gu, ' ');
  const className = classField.value.trim();
  const nameWords = name.split(' ');
  const nameWordPattern = /^\p{L}[\p{L}\p{M}]*(?:[-'’]\p{L}[\p{L}\p{M}]*)*$/u;
  const classPattern = /^([1-9]|1[0-2])(?:-?[\p{Script=Cyrillic}A-Z]{1,3})?$/u;
  nameField.setCustomValidity(nameWords.length >= 2 && nameWords.every((word) => nameWordPattern.test(word))
    ? '' : 'Введи имя и фамилию.');
  classField.setCustomValidity(classPattern.test(className.normalize('NFKC').replace(/\s+/gu, '').toUpperCase())
    ? '' : 'Укажи класс, например 7А.');
  if (!startForm.reportValidity()) return;

  startButton.disabled = true;
  showMessage(startMessage, '');
  try {
    const quiz = await api('/api/quiz');
    if (quiz.questions?.length !== total) throw new Error('Неполный список вопросов');
    attempt = { ...quiz, name, className, answers: [] };
    startForm.reset();
    saveAttempt();
    showQuestion();
  } catch {
    showMessage(startMessage, 'Не удалось загрузить вопросы. Попробуй начать ещё раз.');
  } finally {
    startButton.disabled = false;
  }
});

answerForm.addEventListener('change', () => {
  nextButton.disabled = !answerForm.querySelector('input[name="answer"]:checked');
});

answerForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!attempt || attempt.answers.length === total) return;
  const selected = answerForm.querySelector('input[name="answer"]:checked');
  if (!selected) return;

  attempt.answers.push(selected.value);
  saveAttempt();
  if (attempt.answers.length === total) finish();
  else showQuestion();
});

byId('retry-button').addEventListener('click', finish);
if (!apiOrigin) {
  startButton.disabled = true;
  showMessage(startMessage, 'Сайт ещё подключается к серверу результатов. Обратись к учителю.');
} else if (attempt?.answers.length === total) finish();
else if (attempt) showQuestion();
