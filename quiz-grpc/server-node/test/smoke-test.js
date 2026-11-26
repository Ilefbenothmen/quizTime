'use strict';
// Test de bout en bout : démarre le serveur, simule un animateur + 2 joueurs et déroule une partie complète.
// Lancer avec :  npm test
process.env.DATABASE_PATH = ':memory:';

const assert = require('assert');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');
const config = require('../config');
const { startServer } = require('../server');

const definition = protoLoader.loadSync(config.PROTO_PATH, {
  keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true,
});
const proto = grpc.loadPackageDefinition(definition).quiz.v1;

// ---------- Petits outils ----------
const step = (title) => console.log(`\n▶ ${title}`);

const withToken = (token) => {
  const md = new grpc.Metadata();
  if (token) md.set('authorization', `Bearer ${token}`);
  return md;
};

// Appel unary promisifié : client.Methode(requête, metadata, callback)
const unary = (client, method, request, token) =>
  new Promise((resolve, reject) =>
    client[method](request, withToken(token), (err, res) => (err ? reject(err) : resolve(res))));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Attend que le client ait reçu au moins n événements de ce type, puis renvoie le n-ième
async function waitFor(client, type, n = 1, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    const found = client.received.filter((e) => e.event === type);
    if (found.length >= n) return found[n - 1];
    if (Date.now() - start > timeoutMs) throw new Error(`Timeout : [${client.name}] n'a pas reçu "${type}" (x${n})`);
    await sleep(10);
  }
}

// Ouvre un flux Play et mémorise tout ce qu'il reçoit
function openPlayStream(game, name, token) {
  const call = game.Play(withToken(token));
  const received = [];
  call.on('data', (ev) => { received.push(ev); console.log(`   ↳ [${name}] reçoit : ${ev.event}`); });
  call.on('error', () => {});
  return { name, call, received, send: (msg) => call.write(msg) };
}

const { normalizeText } = require('../game/rooms');
assert.strictEqual(normalizeText('  Électricité  '), 'electricite');
assert.strictEqual(normalizeText('PROTOCOL   Buffers'), 'protocol buffers');

(async () => {
  const { server, port } = await startServer('127.0.0.1', 0);
  const address = `127.0.0.1:${port}`;
  const creds = grpc.credentials.createInsecure();
  const auth = new proto.AuthService(address, creds);
  const quiz = new proto.QuizService(address, creds);
  const game = new proto.GameService(address, creds);
  const score = new proto.ScoreService(address, creds);

  step('1. AuthService (unary) + sécurité JWT');
  const host = await unary(auth, 'Register', { username: 'animateur', password: 'secret1' });
  const alice = await unary(auth, 'Register', { username: 'alice', password: 'secret1' });
  const bob = await unary(auth, 'Register', { username: 'bob', password: 'secret1' });
  await unary(auth, 'Login', { username: 'alice', password: 'secret1' });
  await assert.rejects(unary(auth, 'Login', { username: 'alice', password: 'faux' }),
    (e) => e.code === grpc.status.UNAUTHENTICATED);
  await assert.rejects(unary(quiz, 'ListQuizzes', {}),               // aucun token
    (e) => e.code === grpc.status.UNAUTHENTICATED);
  console.log('   ✔ inscription, connexion, refus sans token');

  step('2. QuizService : CreateQuiz (unary) + ImportQuestions (client streaming)');
  const created = await unary(quiz, 'CreateQuiz', {
    title: 'Culture gRPC',
    questions: [{ text: 'Quel protocole de transport utilise gRPC ?', choices: ['HTTP/1.1', 'HTTP/2', 'FTP', 'SMTP'],
                  correctIndex: 1, timeLimitSeconds: 10, points: 1000 }],
  }, host.token);

  const summary = await new Promise((resolve, reject) => {
    const call = quiz.ImportQuestions(withToken(host.token), (err, res) => (err ? reject(err) : resolve(res)));
    call.write({ quizId: created.id, question: { text: 'Quel format gRPC utilise-t-il par défaut ?', choices: ['JSON', 'XML', 'Protobuf'], correctIndex: 2 } });
    call.write({ quizId: created.id, question: { text: '', choices: ['a'], correctIndex: 0 } }); // invalide : texte vide
    call.write({ quizId: created.id, question: { text: 'Complète : gRPC sérialise avec ______', type: 'FILL_BLANK',
                                                 acceptedAnswers: ['Protobuf', 'Protocol Buffers'] } });
    call.write({ quizId: created.id, question: { text: 'Réponse libre sans réponse acceptée', type: 'FILL_BLANK' } }); // invalide
    call.end();
  });
  assert.strictEqual(summary.received, 4);
  assert.strictEqual(summary.imported, 2);
  assert.strictEqual(summary.rejected, 2);
  console.log(`   ✔ import : ${summary.imported} accepté, ${summary.rejected} rejeté (${summary.errors[0]})`);

  // Sécurité : alice forge l'en-tête interne x-user-id pour se faire passer pour l'animateur.
  // authInterceptor doit l'écraser par l'identité tirée du token.
  const forged = withToken(alice.token);
  forged.set('x-user-id', host.userId);
  const aliceQuizzes = await new Promise((resolve, reject) =>
    quiz.ListQuizzes({}, forged, (err, res) => (err ? reject(err) : resolve(res))));
  assert.strictEqual(aliceQuizzes.quizzes.length, 0, "l'en-tête forgé ne doit pas donner accès aux quiz de l'animateur");
  const hostQuizzes = await unary(quiz, 'ListQuizzes', {}, host.token);
  assert.strictEqual(hostQuizzes.quizzes.length, 1);
  console.log("   ✔ en-tête x-user-id forgé ignoré (l'identité vient du token)");

  step('3. GameService : CreateRoom / JoinRoom (unary)');
  const room = await unary(game, 'CreateRoom', { quizId: created.id, examMode: true }, host.token);
  assert.strictEqual(room.roomCode.length, 4);
  assert.strictEqual(room.examMode, true);
  const joined = await unary(game, 'JoinRoom', { roomCode: room.roomCode.toLowerCase() }, alice.token);
  assert.strictEqual(joined.examMode, true);
  await assert.rejects(unary(game, 'JoinRoom', { roomCode: 'ZZZZ' }, alice.token),
    (e) => e.code === grpc.status.NOT_FOUND);
  console.log(`   ✔ salle ${room.roomCode} créée`);

  step('4. ScoreService.WatchLeaderboard (server streaming)');
  const leaderboards = [];
  const watch = score.WatchLeaderboard({ roomCode: room.roomCode }, withToken(host.token));
  watch.on('data', (lb) => leaderboards.push(lb));
  const watchEnded = new Promise((resolve) => watch.on('end', resolve));
  watch.on('error', () => {});

  step('5. GameService.Play (bidirectional streaming) : le lobby');
  const h = openPlayStream(game, 'animateur', host.token);
  const a = openPlayStream(game, 'alice', alice.token);
  const b = openPlayStream(game, 'bob', bob.token);
  [h, a, b].forEach((c) => c.send({ join: { roomCode: room.roomCode } }));
  await waitFor(h, 'playerJoined', 2);

  a.send({ startGame: {} }); // alice n'est pas l'animateur
  const err = await waitFor(a, 'error');
  assert.strictEqual(err.error.code, 'NOT_HOST');
  console.log('   ✔ un joueur ne peut pas démarrer la partie (NOT_HOST)');

  step('6. Question 1');
  h.send({ startGame: {} });
  assert.strictEqual((await waitFor(a, 'gameStarted')).gameStarted.examMode, true);
  const q1 = (await waitFor(a, 'question', 1)).question;
  assert.ok(!('correctIndex' in q1), 'la bonne réponse ne doit JAMAIS être envoyée aux joueurs');
  a.send({ submitAnswer: { questionId: q1.questionId, choiceIndex: 1 } }); // correct
  b.send({ submitAnswer: { questionId: q1.questionId, choiceIndex: 0 } }); // faux
  const ra = (await waitFor(a, 'answerResult', 1)).answerResult;
  const rb = (await waitFor(b, 'answerResult', 1)).answerResult;
  assert.ok(ra.correct && ra.pointsEarned >= 500);
  assert.ok(!rb.correct && rb.pointsEarned === 0);
  const end1 = (await waitFor(h, 'questionEnded', 1)).questionEnded;
  assert.strictEqual(end1.correctIndex, 1);
  assert.deepStrictEqual(end1.answersPerChoice, [1, 1, 0, 0]);
  assert.strictEqual(end1.leaderboard.entries[0].username, 'alice');
  console.log(`   ✔ alice +${ra.pointsEarned} pts, bob +0 ; fin anticipée (tout le monde a répondu)`);

  step('7. Question 2 puis fin de partie');
  h.send({ nextQuestion: {} });
  const q2 = (await waitFor(a, 'question', 2)).question;
  a.send({ submitAnswer: { questionId: q2.questionId, choiceIndex: 2 } });
  b.send({ submitAnswer: { questionId: q2.questionId, choiceIndex: 2 } });
  await waitFor(h, 'questionEnded', 2);

  step('7b. Question 3 : réponse libre (FILL_BLANK)');
  h.send({ nextQuestion: {} });
  const q3 = (await waitFor(a, 'question', 3)).question;
  assert.strictEqual(q3.type, 'FILL_BLANK');
  assert.strictEqual(q3.choices.length, 0);
  b.send({ submitAnswer: { questionId: q3.questionId, textAnswer: '   ' } }); // réponse vide : refusée
  assert.strictEqual((await waitFor(b, 'error')).error.code, 'INVALID_ANSWER');
  a.send({ submitAnswer: { questionId: q3.questionId, textAnswer: '  PROTOCOL   buffers ' } }); // casse/espaces ignorés
  b.send({ submitAnswer: { questionId: q3.questionId, textAnswer: 'json' } });
  assert.ok((await waitFor(a, 'answerResult', 3)).answerResult.correct);
  assert.ok(!(await waitFor(b, 'answerResult', 3)).answerResult.correct);
  const end3 = (await waitFor(h, 'questionEnded', 3)).questionEnded;
  assert.strictEqual(end3.correctAnswer, 'Protobuf / Protocol Buffers');
  console.log('   ✔ réponse libre corrigée (casse et espaces ignorés), bonne réponse :', end3.correctAnswer);

  h.send({ nextQuestion: {} });
  const final = (await waitFor(b, 'gameFinished')).gameFinished.finalLeaderboard;
  assert.strictEqual(final.entries[0].username, 'alice');
  assert.strictEqual(final.entries[1].username, 'bob');
  console.log('   ✔ classement final :', final.entries.map((e) => `${e.rank}. ${e.username} (${e.score})`).join(' | '));

  await watchEnded;
  assert.ok(leaderboards.length >= 3, 'le flux WatchLeaderboard doit avoir poussé plusieurs mises à jour');
  assert.strictEqual(leaderboards[leaderboards.length - 1].entries[0].username, 'alice');
  console.log(`   ✔ WatchLeaderboard : ${leaderboards.length} mises à jour reçues, flux fermé à la fin`);

  const afterGame = await unary(score, 'GetLeaderboard', { roomCode: room.roomCode }, host.token);
  assert.strictEqual(afterGame.entries.length, 2);

  console.log('\n✅ Tous les tests passent');
  server.forceShutdown();
  process.exit(0);
})().catch((e) => {
  console.error('\n❌ Échec :', e);
  process.exit(1);
});
