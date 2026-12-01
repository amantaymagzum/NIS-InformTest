import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createGitHubResults } from './github-results.mjs';

const dataDir = process.env.QUIZ_DATA_DIR || fileURLToPath(new URL('./data/', import.meta.url));
const port = Number(process.env.PORT || process.env.QUIZ_PORT || 8080);
const secureCookies = process.env.QUIZ_HTTPS === '1';
const pagesOrigin = process.env.QUIZ_PAGES_ORIGIN;
const teacherPassword = process.env.QUIZ_TEACHER_PASSWORD;
const sessionSeconds = 8 * 60 * 60;
const loginWindow = 60_000;
const maxLoginFailures = 10;
const bodyLimit = 16_384;
const apiMethods = new Map([['/api/quiz', 'GET'], ['/api/results', 'POST']]);

if (!teacherPassword || teacherPassword.length < 16) {
  throw new Error('Задайте QUIZ_TEACHER_PASSWORD длиной от 16 символов.');
}

const bankFile = readFileSync(new URL('./questions.json', import.meta.url));
const bank = JSON.parse(bankFile);
let answerKey;
try {
  answerKey = JSON.parse(readFileSync(join(dataDir, 'answer-key.json'), 'utf8'));
} catch (error) {
  throw new Error('Поместите файл answer-key.json из архива в каталог данных.', { cause: error });
}

if (bank.length !== 60 || Object.keys(answerKey).length !== bank.length || bank.some(({ id, options }) =>
  options.length !== 4 || !options.some((option) => option.id === answerKey[id])
)) {
  throw new Error('Банк вопросов и ключ ответов не совпадают.');
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const quizVersion = sha256(bankFile);
const passwordDigest = Buffer.from(sha256(teacherPassword), 'hex');
const githubRepo = process.env.QUIZ_GITHUB_REPO;
const githubToken = process.env.QUIZ_GITHUB_TOKEN;
const githubResults = githubRepo || githubToken ? await createGitHubResults(githubRepo || '', githubToken) : null;

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(dataDir, 'results.sqlite3'));
db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS results (
    attempt_id TEXT PRIMARY KEY,
    submission_hash TEXT NOT NULL,
    student_name TEXT NOT NULL,
    class_name TEXT NOT NULL,
    completed_at TEXT NOT NULL,
    score INTEGER NOT NULL,
    total INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS results_class_date ON results (class_name, completed_at DESC);

  CREATE TABLE IF NOT EXISTS teacher_sessions (
    token_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
`);

const findResult = db.prepare('SELECT submission_hash, score, total FROM results WHERE attempt_id = ?');
const insertResult = db.prepare(`
  INSERT INTO results (attempt_id, submission_hash, student_name, class_name, completed_at, score, total)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(attempt_id) DO NOTHING
`);
const listClasses = db.prepare('SELECT DISTINCT class_name FROM results ORDER BY class_name');
const listResults = db.prepare('SELECT * FROM results ORDER BY completed_at DESC, attempt_id');
const listClassResults = db.prepare('SELECT * FROM results WHERE class_name = ? ORDER BY completed_at DESC, attempt_id');
const insertSession = db.prepare('INSERT INTO teacher_sessions VALUES (?, ?)');
const findSession = db.prepare('SELECT 1 FROM teacher_sessions WHERE token_hash = ? AND expires_at > ?');
const deleteSession = db.prepare('DELETE FROM teacher_sessions WHERE token_hash = ?');
const deleteExpiredSessions = db.prepare('DELETE FROM teacher_sessions WHERE expires_at <= ?');

let loginFailures = 0;
let loginWindowEnds = 0;
const classLetters = Object.fromEntries(Array.from('ABCEHKMOPTXY', (letter, index) =>
  [letter, 'АВСЕНКМОРТХУ'[index]]
));

const publicFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
].map(([path, [file, type]]) => [
  path, [readFileSync(new URL(`./docs/${file}`, import.meta.url)), type],
]));
publicFiles.set('/config.js', [
  'globalThis.QUIZ_API_ORIGIN = globalThis.location.origin;',
  'text/javascript; charset=utf-8',
]);

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, type, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(body);
}

function sendJson(res, status, value) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value));
}

function redirect(res, location, headers = {}) {
  send(res, 303, 'text/plain; charset=utf-8', '', { Location: location, ...headers });
}

async function readBody(req, contentType) {
  if (req.headers['content-type']?.split(';')[0].trim() !== contentType) {
    throw new RequestError(415, 'Неподдерживаемый формат запроса.');
  }
  if (Number(req.headers['content-length']) > bodyLimit) {
    throw new RequestError(413, 'Слишком большой запрос.');
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) throw new RequestError(413, 'Слишком большой запрос.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function normalizeName(value) {
  if (typeof value !== 'string') return null;
  const name = value.normalize('NFC').trim().replace(/\s+/gu, ' ');
  const words = name.split(' ');
  const word = /^\p{L}[\p{L}\p{M}]*(?:[-'’]\p{L}[\p{L}\p{M}]*)*$/u;
  return name.length <= 120 && words.length >= 2 && words.every((part) => word.test(part)) ? name : null;
}

function normalizeClass(value) {
  if (typeof value !== 'string') return null;
  const match = value.normalize('NFKC').replace(/\s+/gu, '').toUpperCase()
    .match(/^([1-9]|1[0-2])(?:-?([\p{Script=Cyrillic}A-Z]{1,3}))?$/u);
  if (!match) return null;
  const [, grade, letter = ''] = match;
  return grade + letter.replace(/[ABCEHKMOPTXY]/g, (char) => classLetters[char]);
}

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function sessionToken(req) {
  return req.headers.cookie?.match(/(?:^|;\s*)quiz_teacher=([a-f0-9]{64})(?:$|;)/)?.[1];
}

function isTeacher(req) {
  const token = sessionToken(req);
  return token && findSession.get(sha256(token), Date.now());
}

function teacherCookie(value, maxAge) {
  return `quiz_teacher=${value}; Path=/teacher; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookies ? '; Secure' : ''}`;
}

function checkFormOrigin(req) {
  const scheme = secureCookies ? 'https' : 'http';
  if (req.headers.origin !== `${scheme}://${req.headers.host}`) {
    throw new RequestError(403, 'Откройте журнал по его обычному адресу и повторите действие.');
  }
}

async function saveResult(req, res) {
  const body = await readBody(req, 'application/json');
  let submission;
  try {
    submission = JSON.parse(body);
  } catch {
    throw new RequestError(400, 'Не удалось прочитать ответы.');
  }

  const { attemptId, version, name: inputName, className: inputClass, answers } = submission ?? {};
  const name = normalizeName(inputName);
  const className = normalizeClass(inputClass);
  if (!name || !className || typeof attemptId !== 'string' ||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(attemptId) ||
    typeof version !== 'string' || !answers || Array.isArray(answers) || typeof answers !== 'object'
  ) {
    throw new RequestError(400, 'Проверь имя, фамилию, класс и данные попытки.');
  }

  const answerEntries = Object.entries(answers).sort(([left], [right]) => left.localeCompare(right));
  const fingerprint = sha256(JSON.stringify([version, name, className, answerEntries]));
  let saved = githubResults ? await githubResults.find(attemptId) : findResult.get(attemptId);
  if (!saved) {
    if (version !== quizVersion) {
      throw new RequestError(409, 'Вопросы обновились. Закрой вкладку и открой тест заново.');
    }
    if (answerEntries.length !== bank.length ||
      bank.some(({ id, options }) => !options.some((option) => option.id === answers[id]))
    ) {
      throw new RequestError(400, 'Для сохранения нужен один допустимый ответ на каждый вопрос.');
    }
    const score = bank.filter(({ id }) => answerKey[id] === answers[id]).length;
    const completedAt = new Date().toISOString();
    if (githubResults) {
      saved = await githubResults.save({
        attempt_id: attemptId, submission_hash: fingerprint, student_name: name, class_name: className,
        completed_at: completedAt, score, total: bank.length,
      });
    } else {
      insertResult.run(attemptId, fingerprint, name, className, completedAt, score, bank.length);
      saved = findResult.get(attemptId);
    }
  }
  if (saved.submission_hash !== fingerprint) {
    throw new RequestError(409, 'Этот результат уже сохранён с другими ответами.');
  }
  sendJson(res, 200, { name, className, score: saved.score, total: saved.total });
}

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
);

function teacherPage(title, content) {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Информационная безопасность</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <main class="shell teacher-shell">
    <header class="site-header">Информационная безопасность</header>
    <section class="panel">
      ${content}
    </section>
  </main>
</body>
</html>`;
}

function showLogin(res, error = '', status = 200) {
  send(res, status, 'text/html; charset=utf-8', teacherPage('Вход в журнал', `
    <div class="intro"><h1>Журнал результатов</h1></div>
    <form class="teacher-login" action="/teacher/login" method="post">
      <label for="teacher-password">Пароль учителя
        <input type="password" id="teacher-password" name="password" autocomplete="current-password" required>
      </label>
      ${error ? `<p class="form-message" role="alert">${error}</p>` : ''}
      <div class="actions"><button type="submit">Войти</button></div>
    </form>
  `));
}

async function login(req, res) {
  checkFormOrigin(req);
  const now = Date.now();
  if (now >= loginWindowEnds) {
    loginFailures = 0;
    loginWindowEnds = now + loginWindow;
  }
  if (loginFailures >= maxLoginFailures) {
    showLogin(res, 'Слишком много попыток. Попробуйте через минуту.', 429);
    return;
  }

  const fields = new URLSearchParams(await readBody(req, 'application/x-www-form-urlencoded'));
  const supplied = Buffer.from(sha256(fields.get('password') || ''), 'hex');
  if (!timingSafeEqual(supplied, passwordDigest)) {
    loginFailures++;
    showLogin(res, 'Пароль не подошёл.', 401);
    return;
  }

  loginFailures = 0;
  const previous = sessionToken(req);
  if (previous) deleteSession.run(sha256(previous));
  deleteExpiredSessions.run(now);
  const token = randomBytes(32).toString('hex');
  insertSession.run(sha256(token), now + sessionSeconds * 1000);
  redirect(res, '/teacher', { 'Set-Cookie': teacherCookie(token, sessionSeconds) });
}

const dateFormat = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Asia/Almaty', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
});

function showJournal(res, currentClass, results, classes) {
  const options = classes.map(({ class_name }) =>
    `<option value="${escapeHtml(class_name)}"${class_name === currentClass ? ' selected' : ''}>${escapeHtml(class_name)}</option>`
  ).join('');
  const rows = results.map((row) => `<tr>
    <td>${escapeHtml(row.student_name)}</td>
    <td>${escapeHtml(row.class_name)}</td>
    <td>${escapeHtml(dateFormat.format(new Date(row.completed_at)))}</td>
    <td>${escapeHtml(row.score)} из ${escapeHtml(row.total)}</td>
  </tr>`).join('');
  const exportUrl = currentClass ? `/teacher/results.csv?class=${encodeURIComponent(currentClass)}` : '/teacher/results.csv';

  send(res, 200, 'text/html; charset=utf-8', teacherPage('Журнал результатов', `
    <div class="journal-header">
      <h1>Журнал результатов</h1>
      <form action="/teacher/logout" method="post"><button class="secondary" type="submit">Выйти</button></form>
    </div>
    <div class="journal-tools">
      <form action="/teacher" method="get" class="class-filter">
        <label for="class-filter">Класс</label>
        <select id="class-filter" name="class"><option value="">Все классы</option>${options}</select>
        <button class="secondary" type="submit">Показать</button>
      </form>
      <a class="button-link" href="${exportUrl}">Скачать CSV</a>
    </div>
    ${results.length ? `<div class="journal-table">
      <table>
        <caption>Результатов: ${results.length}</caption>
        <thead><tr><th scope="col">Имя и фамилия</th><th scope="col">Класс</th><th scope="col">Дата и время</th><th scope="col">Балл</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>` : '<p class="empty-journal">Завершённых попыток пока нет.</p>'}
  `));
}

function sendCsv(res, results) {
  const columns = ['Имя и фамилия', 'Класс', 'Дата и время (Астана)', 'Правильных ответов', 'Всего вопросов'];
  const rows = results.map((row) => [
    row.student_name, row.class_name, dateFormat.format(new Date(row.completed_at)), row.score, row.total,
  ]);
  const cell = (value) => {
    const text = String(value);
    const safeText = /^[=+\-@\t\r\n]/.test(text.trimStart()) ? "'" + text : text;
    return '"' + safeText.replaceAll('"', '""') + '"';
  };
  const csv = [columns, ...rows].map((row) => row.map(cell).join(';')).join('\r\n');
  send(res, 200, 'text/csv; charset=utf-8', '\uFEFF' + csv + '\r\n', {
    'Content-Disposition': 'attachment; filename="quiz-results.csv"',
  });
}

async function route(req, res) {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  const apiMethod = apiMethods.get(pathname);
  if (apiMethod) {
    const origin = req.headers.origin;
    const fromPages = Boolean(pagesOrigin && origin === pagesOrigin);
    res.setHeader('Vary', 'Origin');
    if (fromPages) res.setHeader('Access-Control-Allow-Origin', pagesOrigin);
    if (req.method === 'OPTIONS') {
      if (!fromPages || req.headers['access-control-request-method'] !== apiMethod) {
        throw new RequestError(403, 'Адрес страницы не разрешён для этого запроса.');
      }
      send(res, 204, 'text/plain; charset=utf-8', '', {
        'Access-Control-Allow-Methods': apiMethod,
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      return;
    }
    if (origin && !fromPages) checkFormOrigin(req);
  }

  if (req.method === 'GET' && publicFiles.has(pathname)) {
    const [body, type] = publicFiles.get(pathname);
    send(res, 200, type, body);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/quiz') {
    const questions = shuffle(bank).map((question) => ({ ...question, options: shuffle(question.options) }));
    sendJson(res, 200, { attemptId: randomUUID(), version: quizVersion, questions });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/results') {
    await saveResult(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/teacher/login') {
    await login(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/teacher/logout') {
    checkFormOrigin(req);
    const token = sessionToken(req);
    if (token) deleteSession.run(sha256(token));
    redirect(res, '/teacher', { 'Set-Cookie': teacherCookie('', 0) });
    return;
  }

  if (req.method === 'GET' && (pathname === '/teacher' || pathname === '/teacher/results.csv')) {
    if (!isTeacher(req)) {
      if (pathname === '/teacher') showLogin(res);
      else redirect(res, '/teacher');
      return;
    }
    const currentClass = searchParams.get('class') || '';
    const githubRows = githubResults ? await githubResults.list() : null;
    const results = githubRows
      ? githubRows.filter((row) => !currentClass || row.class_name === currentClass)
      : currentClass ? listClassResults.all(currentClass) : listResults.all();
    if (pathname === '/teacher') {
      const classes = githubRows
        ? [...new Set(githubRows.map((row) => row.class_name))].sort().map((class_name) => ({ class_name }))
        : listClasses.all();
      showJournal(res, currentClass, results, classes);
    }
    else sendCsv(res, results);
    return;
  }

  send(res, 404, 'text/plain; charset=utf-8', 'Страница не найдена.');
}

const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
  route(req, res).catch((error) => {
    const status = error instanceof RequestError ? error.status : 500;
    const message = status === 500 ? 'Сервер временно не смог выполнить запрос.' : error.message;
    if (status === 500) console.error(error);
    if (!res.headersSent) sendJson(res, status, { error: message });
    else res.end();
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Тест: http://127.0.0.1:${port}/ · Журнал: /teacher`);
});
