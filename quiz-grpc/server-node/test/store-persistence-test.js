'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const databasePath = path.join(os.tmpdir(), `quizlive-persistence-${randomUUID()}.sqlite`);
const env = { ...process.env, DATABASE_PATH: databasePath };

if (process.argv[2] === 'write') {
  const store = require('../store');
  const host = store.createUser('Animateur', 'password-hash');
  const quiz = store.createQuiz({
    title: 'Quiz sauvegardé',
    ownerId: host.id,
    questions: [{ id: 'question-1', text: 'Question initiale' }],
  });
  store.addQuestion(quiz.id, { id: 'question-2', text: 'Question ajoutée' });
} else if (process.argv[2] === 'verify') {
  const store = require('../store');
  const host = store.findUserByUsername('ANIMATEUR');
  assert.ok(host, 'le compte doit rester disponible après redémarrage');

  const [quiz] = store.listQuizzesByOwner(host.id);
  assert.equal(quiz.title, 'Quiz sauvegardé');
  assert.deepEqual(quiz.questions.map((question) => question.id), ['question-1', 'question-2']);
} else {
  try {
    execFileSync(process.execPath, [__filename, 'write'], { env, stdio: 'inherit' });
    execFileSync(process.execPath, [__filename, 'verify'], { env, stdio: 'inherit' });
    console.log('✔ Comptes et quiz persistés après redémarrage du processus');
  } finally {
    for (const suffix of ['', '-journal', '-wal', '-shm'])
      fs.rmSync(databasePath + suffix, { force: true });
  }
}
