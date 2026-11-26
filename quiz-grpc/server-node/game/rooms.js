'use strict';
// Logique de jeu : salles, questions, réponses, scores.
// Ce fichier ne connaît PAS gRPC : il reçoit des "flux" (streams) sur lesquels il fait stream.write(événement).
// C'est services/game.js qui fait le lien entre gRPC et cette logique.
const EventEmitter = require('events');
const crypto = require('crypto');
const config = require('../config');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sans 0/O, 1/I pour éviter les confusions
const ANSWER_GRACE_MS = 500; // tolérance réseau après la fin du chrono

const rooms = new Map(); // code -> Room

// Compare deux textes sans tenir compte de la casse, des accents ni des espaces multiples :
// "  Électricité " et "electricite" sont considérés identiques.
function normalizeText(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

// Erreur "métier" : renvoyée au client sous forme d'événement ErrorEvent (le flux reste ouvert)
class GameError extends Error {
  constructor(code, message, { fatal = false } = {}) {
    super(message);
    this.code = code;
    this.fatal = fatal; // true => on ferme le flux après l'avoir envoyée
  }
}

function safeWrite(stream, event) {
  if (!stream) return;
  try { stream.write(event); } catch (err) { /* flux déjà fermé */ }
}

function safeEnd(stream) {
  if (!stream) return;
  try { stream.end(); } catch (err) { /* flux déjà fermé */ }
}

class Room extends EventEmitter {
  constructor({ code, quiz, host, examMode = false }) {
    super();
    this.code = code;
    this.examMode = examMode; // les clients verrouillent leur fenêtre pendant la partie
    this.quizId = quiz.id;
    this.questions = quiz.questions.map((q) => ({ ...q })); // copie : modifier le quiz ensuite n'affecte pas la partie
    this.hostId = host.id;
    this.state = 'LOBBY';
    this.players = new Map(); // userId -> { userId, username, score, stream }
    this.hostStream = null;
    this.currentIndex = -1;
    this.round = null; // { question, deadline, answers: Map(userId -> { choiceIndex }) }
    this.timer = null;
  }

  // ---------- Infos ----------
  info() {
    return {
      roomCode: this.code,
      quizId: this.quizId,
      hostId: this.hostId,
      state: this.state,
      players: [...this.players.values()].map((p) => p.username),
      examMode: this.examMode,
    };
  }

  connectedPlayers() {
    return [...this.players.values()].filter((p) => p.stream);
  }

  leaderboard() {
    const sorted = [...this.players.values()].sort((a, b) => b.score - a.score);
    let lastScore = null;
    let lastRank = 0;
    const entries = sorted.map((p, i) => {
      if (p.score !== lastScore) { lastRank = i + 1; lastScore = p.score; } // ex æquo = même rang
      return { rank: lastRank, username: p.username, score: p.score };
    });
    return { roomCode: this.code, entries };
  }

  // ---------- Diffusion ----------
  broadcast(event) {
    safeWrite(this.hostStream, event);
    for (const p of this.players.values()) safeWrite(p.stream, event);
  }

  sendTo(userId, event) {
    const player = this.players.get(userId);
    if (player) safeWrite(player.stream, event);
  }

  assertHost(userId) {
    if (userId !== this.hostId) throw new GameError('NOT_HOST', "Seul l'animateur peut faire ça");
  }

  // ---------- Connexion / déconnexion d'un flux Play ----------
  attach(user, stream) {
    if (user.id === this.hostId) {
      if (this.hostStream) throw new GameError('ALREADY_CONNECTED', "L'animateur est déjà connecté", { fatal: true });
      this.hostStream = stream;
      return 'host';
    }
    if (this.state !== 'LOBBY') throw new GameError('GAME_ALREADY_STARTED', 'La partie a déjà commencé', { fatal: true });
    if (this.players.has(user.id)) throw new GameError('ALREADY_JOINED', 'Tu es déjà dans cette salle', { fatal: true });

    this.players.set(user.id, { userId: user.id, username: user.username, score: 0, stream });
    this.broadcast({ playerJoined: { username: user.username, playersCount: this.connectedPlayers().length } });
    this.emit('leaderboard');
    return 'player';
  }

  detach(user) {
    if (this.state === 'FINISHED') return;

    if (user.id === this.hostId) {
      this.hostStream = null;
      this.abort('HOST_LEFT', "L'animateur a quitté la partie");
      return;
    }

    const player = this.players.get(user.id);
    if (!player) return;
    if (this.state === 'LOBBY') this.players.delete(user.id); // avant le début : il disparaît
    else player.stream = null;                                  // en cours de partie : on garde son score

    this.broadcast({ playerLeft: { username: player.username, playersCount: this.connectedPlayers().length } });
    this.emit('leaderboard');
    if (this.state === 'QUESTION' && this.allAnswered()) this.endQuestion();
  }

  // ---------- Déroulement de la partie ----------
  startGame(userId) {
    this.assertHost(userId);
    if (this.state !== 'LOBBY') throw new GameError('INVALID_STATE', 'La partie a déjà démarré');
    if (this.connectedPlayers().length === 0) throw new GameError('NO_PLAYERS', 'Aucun joueur dans la salle');

    this.broadcast({ gameStarted: { totalQuestions: this.questions.length, examMode: this.examMode } });
    this.pushNextQuestion();
  }

  pushNextQuestion() {
    this.currentIndex += 1;
    const q = this.questions[this.currentIndex];
    const deadline = Date.now() + q.timeLimitSeconds * 1000;

    this.state = 'QUESTION';
    this.round = { question: q, deadline, answers: new Map() };

    // PublicQuestion : on n'envoie JAMAIS correctIndex ici
    this.broadcast({
      question: {
        questionId: q.id,
        number: this.currentIndex + 1,
        total: this.questions.length,
        text: q.text,
        choices: q.choices,
        timeLimitSeconds: q.timeLimitSeconds,
        deadlineUnixMs: deadline,
        type: q.type,
      },
    });

    this.timer = setTimeout(() => this.endQuestion(), q.timeLimitSeconds * 1000);
  }

  allAnswered() {
    return this.connectedPlayers().every((p) => this.round.answers.has(p.userId));
  }

  submitAnswer(userId, { questionId, choiceIndex, textAnswer }) {
    const player = this.players.get(userId);
    if (!player) throw new GameError('NOT_PLAYER', "Seuls les joueurs peuvent répondre");
    if (this.state !== 'QUESTION') throw new GameError('INVALID_STATE', "Aucune question en cours");

    const { question, deadline, answers } = this.round;
    if (questionId !== question.id) throw new GameError('STALE_QUESTION', "Cette question n'est plus d'actualité");
    if (answers.has(userId)) throw new GameError('ALREADY_ANSWERED', 'Tu as déjà répondu');

    // Validation et correction selon le type de la question
    let correct;
    let answer;
    if (question.type === 'FILL_BLANK') {
      const text = String(textAnswer || '').trim();
      if (!text) throw new GameError('INVALID_ANSWER', 'Réponse vide');
      if (text.length > 100) throw new GameError('INVALID_ANSWER', 'Réponse trop longue (100 caractères max)');
      correct = question.acceptedAnswers.some((accepted) => normalizeText(accepted) === normalizeText(text));
      answer = { text };
    } else {
      if (!Number.isInteger(choiceIndex) || choiceIndex < 0 || choiceIndex >= question.choices.length) {
        throw new GameError('INVALID_CHOICE', 'Choix invalide');
      }
      correct = choiceIndex === question.correctIndex;
      answer = { choiceIndex };
    }

    const now = Date.now();
    if (now > deadline + ANSWER_GRACE_MS) throw new GameError('TOO_LATE', 'Temps écoulé');

    // Plus on répond vite, plus on gagne de points : de 100 % à 50 % des points de base
    const remainingRatio = Math.min(1, Math.max(0, (deadline - now) / (question.timeLimitSeconds * 1000)));
    const pointsEarned = correct ? Math.round(question.points * (0.5 + 0.5 * remainingRatio)) : 0;

    answers.set(userId, answer);
    player.score += pointsEarned;

    // Réponse privée : seul ce joueur la reçoit
    this.sendTo(userId, {
      answerResult: { questionId, correct, pointsEarned, totalScore: player.score },
    });

    if (this.allAnswered()) this.endQuestion(); // tout le monde a répondu : on n'attend pas la fin du chrono
  }

  endQuestion() {
    if (this.state !== 'QUESTION') return;
    clearTimeout(this.timer);
    this.state = 'RESULTS';

    const { question, answers } = this.round;
    const answersPerChoice = question.choices.map(() => 0); // vide pour une réponse libre
    for (const { choiceIndex } of answers.values()) {
      if (choiceIndex !== undefined) answersPerChoice[choiceIndex] += 1;
    }

    this.broadcast({
      questionEnded: {
        questionId: question.id,
        correctIndex: question.correctIndex,
        answersPerChoice,
        leaderboard: this.leaderboard(),
        correctAnswer: question.type === 'FILL_BLANK' ? question.acceptedAnswers.join(' / ') : '',
      },
    });
    this.emit('leaderboard');
  }

  nextQuestion(userId) {
    this.assertHost(userId);
    if (this.state !== 'RESULTS') throw new GameError('INVALID_STATE', "Impossible de passer à la suite maintenant");

    if (this.currentIndex + 1 < this.questions.length) this.pushNextQuestion();
    else this.finish();
  }

  finish() {
    this.broadcast({ gameFinished: { finalLeaderboard: this.leaderboard() } });
    this.close();
  }

  abort(code, message) {
    this.broadcast({ error: { code, message } });
    this.close();
  }

  // Ferme la salle : état FINISHED, fin des flux, suppression différée
  close() {
    clearTimeout(this.timer);
    this.state = 'FINISHED';
    this.emit('leaderboard');
    this.emit('finished');

    safeEnd(this.hostStream);
    for (const p of this.players.values()) safeEnd(p.stream);

    setTimeout(() => rooms.delete(this.code), config.ROOM_CLEANUP_MS).unref();
  }
}

// ---------- Registre des salles ----------
function generateCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function createRoom({ quiz, host, examMode = false }) {
  const room = new Room({ code: generateCode(), quiz, host, examMode });
  rooms.set(room.code, room);
  return room;
}

function getRoom(code) {
  return rooms.get(String(code || '').trim().toUpperCase());
}

module.exports = { createRoom, getRoom, GameError, safeWrite, normalizeText };
