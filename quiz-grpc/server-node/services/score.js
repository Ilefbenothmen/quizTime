'use strict';
// ScoreService
//   GetLeaderboard   -> unary
//   WatchLeaderboard -> SERVER streaming : le client envoie 1 requête, le serveur pousse N réponses
const rooms = require('../game/rooms');
const { rpcError, status } = require('../errors');

function getLeaderboard(call, callback) {
  const room = rooms.getRoom(call.request.roomCode);
  if (!room) return callback(rpcError(status.NOT_FOUND, 'Salle introuvable'));
  callback(null, room.leaderboard());
}

function watchLeaderboard(call) {
  const room = rooms.getRoom(call.request.roomCode);
  if (!room) return call.emit('error', rpcError(status.NOT_FOUND, 'Salle introuvable'));

  const push = () => call.write(room.leaderboard());
  const onFinished = () => call.end();

  push(); // état actuel dès l'abonnement
  if (room.state === 'FINISHED') return call.end();

  room.on('leaderboard', push);
  room.once('finished', onFinished);

  // Très important : se désabonner quand le client part, sinon fuite mémoire
  const unsubscribe = () => {
    room.off('leaderboard', push);
    room.off('finished', onFinished);
  };
  call.on('cancelled', unsubscribe);
  call.on('close', unsubscribe);
  call.on('error', unsubscribe);
}

module.exports = { getLeaderboard, watchLeaderboard };
