'use strict';
// AuthService : RPC unary (1 requête -> 1 réponse)
const bcrypt = require('bcryptjs');
const store = require('../store');
const { signToken } = require('../auth-interceptor');
const { rpcError, status } = require('../errors');

function register(call, callback) {
  const username = (call.request.username || '').trim();
  const password = call.request.password || '';

  if (username.length < 3 || password.length < 4) {
    return callback(rpcError(status.INVALID_ARGUMENT, 'Pseudo : 3 caractères min. Mot de passe : 4 min.'));
  }
  if (store.findUserByUsername(username)) {
    return callback(rpcError(status.ALREADY_EXISTS, 'Ce pseudo est déjà utilisé'));
  }

  const user = store.createUser(username, bcrypt.hashSync(password, 10));
  callback(null, { token: signToken(user), userId: user.id, username: user.username });
}

function login(call, callback) {
  const user = store.findUserByUsername(call.request.username || '');
  if (!user || !bcrypt.compareSync(call.request.password || '', user.passwordHash)) {
    return callback(rpcError(status.UNAUTHENTICATED, 'Pseudo ou mot de passe incorrect'));
  }
  callback(null, { token: signToken(user), userId: user.id, username: user.username });
}

module.exports = { register, login };
