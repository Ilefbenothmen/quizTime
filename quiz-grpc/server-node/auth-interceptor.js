'use strict';
// Authentification par JWT, en deux morceaux :
//
//  1. authInterceptor : un VRAI intercepteur gRPC (serveur). Il s'exécute avant tous les handlers :
//       - lit  authorization: Bearer <token>  dans les metadata de l'appel,
//       - refuse l'appel (UNAUTHENTICATED) si le token est absent / invalide / périmé,
//       - sinon, écrit l'identité vérifiée dans une metadata interne (x-user-id).
//     Les appels du service AuthService (Register / Login) passent sans token : c'est lui qui le délivre.
//
//  2. withUser : petit wrapper de handler qui lit cette metadata interne et expose call.user.
const grpc = require('@grpc/grpc-js');
const jwt = require('jsonwebtoken');
const config = require('./config');
const store = require('./store');

const PUBLIC_PREFIX = '/quiz.v1.AuthService/';
const USER_ID_HEADER = 'x-user-id'; // écrite UNIQUEMENT par l'intercepteur (jamais fiable si elle vient du client)

function signToken(user) {
  return jwt.sign({ sub: user.id, username: user.username }, config.JWT_SECRET, {
    expiresIn: config.JWT_EXPIRES_IN,
  });
}

// Renvoie l'utilisateur correspondant au token des metadata, ou null
function userFromMetadata(metadata) {
  const [header] = metadata.get('authorization');
  if (typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  try {
    const payload = jwt.verify(match[1], config.JWT_SECRET);
    return store.getUserById(payload.sub) || null; // token valide mais compte inconnu (serveur redémarré) => refusé
  } catch (err) {
    return null;
  }
}

function authInterceptor(methodDescriptor, call) {
  if (methodDescriptor.path.startsWith(PUBLIC_PREFIX)) return new grpc.ServerInterceptingCall(call);

  let rejected = false;
  return new grpc.ServerInterceptingCall(call, {
    start: (next) => {
      next({
        onReceiveMetadata: (metadata, forward) => {
          const user = userFromMetadata(metadata);
          if (!user) {
            rejected = true;
            call.sendStatus({ code: grpc.status.UNAUTHENTICATED, details: 'Token manquant ou invalide' });
            return; // on ne transmet RIEN au handler
          }
          metadata.set(USER_ID_HEADER, user.id); // set() écrase une éventuelle valeur forgée par le client
          forward(metadata);
        },
        onReceiveMessage: (message, forward) => { if (!rejected) forward(message); },
        onReceiveHalfClose: (forward) => { if (!rejected) forward(); },
      });
    },
  });
}

// Dans un handler : call.user = utilisateur authentifié par l'intercepteur
function withUser(handler) {
  return (call, callback) => {
    const [id] = call.metadata.get(USER_ID_HEADER);
    const user = typeof id === 'string' ? store.getUserById(id) : null;
    if (!user) {
      const error = { code: grpc.status.UNAUTHENTICATED, message: 'Utilisateur inconnu' };
      return callback ? callback(error) : call.emit('error', error);
    }
    call.user = { id: user.id, username: user.username };
    return handler(call, callback);
  };
}

module.exports = { signToken, authInterceptor, withUser };
