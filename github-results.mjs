const segments = '0123456789abcdef';
const filePath = (segment) => `/contents/quiz-results/${segment}.jsonl`;

export async function createGitHubResults(repository, token) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !token) {
    throw new Error('Задайте QUIZ_GITHUB_REPO в формате владелец/репозиторий и QUIZ_GITHUB_TOKEN.');
  }

  const base = `https://api.github.com/repos/${repository}`;
  const request = async (path, { method = 'GET', body } = {}) => {
    const response = await fetch(base + path, {
      method,
      redirect: 'error',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    });
    return { status: response.status, ok: response.ok, data: await response.json() };
  };

  async function assertPrivate() {
    const response = await request('');
    if (!response.ok || response.data.visibility !== 'private') {
      throw new Error('GitHub: для результатов требуется доступный приватный репозиторий.');
    }
  }

  await assertPrivate();
  let writes = Promise.resolve();

  async function load(segment) {
    const response = await request(filePath(segment));
    if (response.status === 404) return { records: [] };
    if (!response.ok || response.data.encoding !== 'base64') {
      throw new Error(`GitHub: не удалось прочитать результаты (${response.status}).`);
    }
    const content = Buffer.from(response.data.content, 'base64').toString('utf8');
    return {
      sha: response.data.sha,
      records: content.split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    };
  }

  async function save(record) {
    await assertPrivate();
    const segment = record.attempt_id[0];
    for (let retry = 0; retry < 4; retry++) {
      const { records, sha } = await load(segment);
      const previous = records.find((item) => item.attempt_id === record.attempt_id);
      if (previous) return previous;

      const text = [...records, record].map((item) => JSON.stringify(item)).join('\n') + '\n';
      const response = await request(filePath(segment), {
        method: 'PUT',
        body: {
          message: 'Сохранить результат теста',
          content: Buffer.from(text).toString('base64'),
          ...(sha && { sha }),
        },
      });
      if (response.ok) return record;
      if (response.status !== 409 && response.status !== 422) {
        throw new Error(`GitHub: не удалось сохранить результат (${response.status}).`);
      }
    }
    throw new Error('GitHub: запись результатов изменилась во время сохранения.');
  }

  return {
    async find(id) {
      const { records } = await load(id[0]);
      return records.find((item) => item.attempt_id === id);
    },
    save(record) {
      const operation = writes.then(() => save(record));
      writes = operation.catch(() => {});
      return operation;
    },
    async list() {
      await assertPrivate();
      const segmentResults = await Promise.all(Array.from(segments, load));
      return segmentResults.flatMap(({ records }) => records)
        .sort((left, right) => right.completed_at.localeCompare(left.completed_at));
    },
  };
}
