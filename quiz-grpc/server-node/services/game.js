'use strict';
// GameService
//   CreateRoom, JoinRoom -> unary
//   Play                 -> BIDIRECTIONAL streaming : un flux ouvert par participant pendant toute la partie
const store = require('../store');
const rooms = require('../game/rooms');
const { rpcError, status } = require('../errors');

const { GameError, safeWrite } = rooms;

function createRoom(call, callback) {
  const quiz = store.getQuiz(call.request.quizId);
  if (!quiz) return callback(rpcError(status.NOT_FOUND, 'Quiz introuvable'));
  if (quiz.ownerId !== call.user.id) return callback(rpcError(status.PERMISSION_DENIED, "Ce quiz ne t'appartient pas"));
  if (quiz.questions.length === 0) return callback(rpcError(status.FAILED_PRECONDITION, 'Le quiz ne contient aucune question'));

  callback(null, rooms.createRoom({ quiz, host: call.user, examMode: call.request.examMode }).info());
}

function joinRoom(call, callback) {
  const room = rooms.getRoom(call.request.roomCode);
  if (!room) return callback(rpcError(status.NOT_FOUND, 'Salle introuvable'));
  if (room.state !== 'LOBBY') return callback(rpcError(status.FAILED_PRECONDITION, 'La partie a déjà commencé'));
  callback(null, room.info());
}

function play(call) {
  const user = call.user;
  let room = null;
  let attached = false;

  // Erreur métier -> événement ErrorEvent envoyé au client (le flux reste ouvert sauf erreur fatale)
  const fail = (err) => {
    if (err instanceof GameError) {
      safeWrite(call, { error: { code: err.code, message: err.message } });
      if (err.fatal) call.end();
    } else {
      console.error('[Play] erreur inattendue :', err);
      safeWrite(call, { error: { code: 'INTERNAL', message: 'Erreur interne du serveur' } });
    }
  };

  const handleMessage = (msg) => {
    // 1er message obligatoire : Join -> rattache ce flux à une salle
    if (!attached) {
      if (msg.event !== 'join') throw new GameError('JOIN_REQUIRED', 'Le premier message doit être Join', { fatal: true });
      room = rooms.getRoom(msg.join.roomCode);
      if (!room) throw new GameError('ROOM_NOT_FOUND', 'Salle introuvable', { fatal: true });
      room.attach(user, call);
      attached = true;
      return;
    }

    // msg.event = nom du champ défini dans le "oneof" du .proto
    switch (msg.event) {
      case 'startGame':    return room.startGame(user.id);
      case 'submitAnswer': return room.submitAnswer(user.id, msg.submitAnswer);
      case 'nextQuestion': return room.nextQuestion(user.id);
      case 'leave':        return cleanup(true);
      case 'join':         throw new GameError('ALREADY_JOINED', 'Déjà rattaché à une salle');
      default:             throw new GameError('UNKNOWN_EVENT', 'Événement inconnu');
    }
  };

  let cleaned = false;
  function cleanup(closeStream = false) {
    if (!cleaned) {
      cleaned = true;
      if (attached) room.detach(user);
    }
    if (closeStream) { try { call.end(); } catch (e) { /* déjà fermé */ } }
  }

  call.on('data', (msg) => {
    try { handleMessage(msg); } catch (err) { fail(err); }
  });
  call.on('end', () => cleanup(true));   // le client a fermé son côté du flux
  call.on('cancelled', () => cleanup()); // le client a coupé (fermeture de la fenêtre, perte réseau...)
  call.on('close', () => cleanup());
  call.on('error', () => cleanup());
}

module.exports = { createRoom, joinRoom, play };
