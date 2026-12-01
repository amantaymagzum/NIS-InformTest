'use strict';

const shuffle = (items) => {
  const order = [...items];
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
};

const byId = (id) => document.getElementById(id);
const startScreen = byId('start-screen');
const quizScreen = byId('quiz-screen');
const resultScreen = byId('result-screen');
const startForm = byId('start-form');
const nameField = byId('student-name');
const classField = byId('student-class');
const answerForm = byId('answer-form');
const questionTitle = byId('question-title');
const casePanel = byId('case');
const optionsField = byId('options');
const nextButton = byId('next-button');
let attempt;

function showQuestion() {
  const { questions, position } = attempt;
  const { title, prompt, options, situation } = questions[position];

  byId('question-topic').textContent = title;
  byId('question-count').textContent = `Вопрос ${position + 1} из ${questions.length}`;
  questionTitle.textContent = prompt;

  casePanel.hidden = !situation;
  if (situation) {
    const [caseTitle, ...details] = situation;
    byId('case-title').textContent = caseTitle;
    byId('case-details').replaceChildren(...details.map((detail) => {
      const item = document.createElement('li');
      item.textContent = detail;
      return item;
    }));
  }

  optionsField.replaceChildren(...options.map(({ text }, index) => {
    const label = document.createElement('label');
    label.className = 'option';

    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'answer';
    input.value = String(index);
    input.required = true;

    const optionText = document.createElement('span');
    optionText.textContent = text;
    label.append(input, optionText);
    return label;
  }));

  nextButton.disabled = true;
  nextButton.textContent = position === questions.length - 1 ? 'Завершить' : 'Далее';
  questionTitle.focus();
}

function showResult() {
  const { name, className, score, questions } = attempt;
  quizScreen.hidden = true;
  resultScreen.hidden = false;
  byId('result-student').textContent = `${name} · ${className}`;
  byId('result-score').textContent = `${score} из ${questions.length}`;
  byId('result-title').focus();
}

for (const field of [nameField, classField]) {
  field.addEventListener('input', () => field.setCustomValidity(''));
}

startForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (attempt) return;

  const name = nameField.value.trim().replace(/\s+/g, ' ');
  const className = classField.value.trim();

  nameField.setCustomValidity(name.split(' ').length >= 2 ? '' : 'Введи имя и фамилию.');
  classField.setCustomValidity(className ? '' : 'Укажи свой класс.');
  if (!startForm.reportValidity()) return;

  const questions = quizTopics.flatMap(({ title, questions }) =>
    questions.map(([prompt, choices, situation]) => ({
      title,
      prompt,
      options: shuffle(choices.map((text, index) => ({ text, correct: index === 0 }))),
      situation,
    }))
  );

  attempt = { name, className, questions: shuffle(questions), score: 0, position: 0 };
  startForm.reset();
  startScreen.hidden = true;
  quizScreen.hidden = false;
  showQuestion();
});

answerForm.addEventListener('change', () => {
  nextButton.disabled = !answerForm.querySelector('input[name="answer"]:checked');
});

answerForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!attempt || attempt.position === attempt.questions.length) return;

  const selected = answerForm.querySelector('input[name="answer"]:checked');
  if (!selected) return;

  const option = attempt.questions[attempt.position].options[Number(selected.value)];
  if (option.correct) attempt.score += 1;
  attempt.position += 1;

  if (attempt.position === attempt.questions.length) showResult();
  else showQuestion();
});
