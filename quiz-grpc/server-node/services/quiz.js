'use strict';
// QuizService : catalogue de quiz
//   CreateQuiz, ListQuizzes  -> unary
//   ImportQuestions          -> CLIENT streaming (le client envoie N messages, le serveur répond 1 fois)
const crypto = require('crypto');
const store = require('../store');
const { rpcError, status } = require('../errors');

// Valide une question reçue et applique les valeurs par défaut.
// Deux types : MULTIPLE_CHOICE (QCM, aussi utilisé pour Vrai/Faux) et FILL_BLANK (réponse libre).
// Un ancien client qui n'envoie pas de type (QUESTION_TYPE_UNSPECIFIED) est traité comme un QCM.
function normalizeQuestion(q) {
  if (!q || !q.text || !q.text.trim()) throw new Error('Texte de la question vide');

  const common = {
    id: crypto.randomUUID(),
    text: q.text.trim(),
    timeLimitSeconds: q.timeLimitSeconds > 0 ? q.timeLimitSeconds : 20,
    points: q.points > 0 ? q.points : 1000,
  };

  if (q.type === 'FILL_BLANK') {
    const acceptedAnswers = (q.acceptedAnswers || []).map((a) => a.trim()).filter(Boolean);
    if (acceptedAnswers.length === 0) {
      throw new Error('Une question à réponse libre doit avoir au moins une réponse acceptée');
    }
    return { ...common, type: 'FILL_BLANK', choices: [], correctIndex: 0, acceptedAnswers };
  }

  const choices = q.choices || [];
  if (choices.length < 2 || choices.length > 4) throw new Error('Une question doit avoir 2 à 4 choix');
  if (q.correctIndex < 0 || q.correctIndex >= choices.length) throw new Error('correct_index hors limites');
  return { ...common, type: 'MULTIPLE_CHOICE', choices, correctIndex: q.correctIndex, acceptedAnswers: [] };
}

function createQuiz(call, callback) {
  const title = (call.request.title || '').trim();
  if (!title) return callback(rpcError(status.INVALID_ARGUMENT, 'Le titre est obligatoire'));

  let questions;
  try {
    questions = (call.request.questions || []).map(normalizeQuestion);
  } catch (err) {
    return callback(rpcError(status.INVALID_ARGUMENT, err.message));
  }

  callback(null, store.createQuiz({ title, ownerId: call.user.id, questions }));
}

function listQuizzes(call, callback) {
  callback(null, { quizzes: store.listQuizzesByOwner(call.user.id) });
}

function importQuestions(call, callback) {
  const summary = { received: 0, imported: 0, rejected: 0, errors: [] };

  // 'data' : déclenché à chaque message reçu du client
  call.on('data', (req) => {
    summary.received += 1;
    try {
      const quiz = store.getQuiz(req.quizId);
      if (!quiz) throw new Error(`Quiz introuvable : ${req.quizId}`);
      if (quiz.ownerId !== call.user.id) throw new Error("Tu n'es pas propriétaire de ce quiz");
      store.addQuestion(quiz.id, normalizeQuestion(req.question));
      summary.imported += 1;
    } catch (err) {
      summary.rejected += 1;
      if (summary.errors.length < 20) summary.errors.push(`message #${summary.received} : ${err.message}`);
    }
  });

  // 'end' : le client a fini d'envoyer -> on renvoie LA réponse unique
  call.on('end', () => callback(null, summary));
  call.on('error', (err) => console.warn('[ImportQuestions] flux interrompu :', err.message));
}

module.exports = { createQuiz, listQuizzes, importQuestions };
