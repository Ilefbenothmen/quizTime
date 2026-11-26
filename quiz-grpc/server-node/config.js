'use strict';
const path = require('path');

const configuredDatabasePath = process.env.DATABASE_PATH || path.join(__dirname, 'data', 'quizlive.sqlite');

module.exports = {
  HOST: process.env.HOST || '0.0.0.0',
  PORT: Number(process.env.PORT) || 50051,
  DATABASE_PATH: configuredDatabasePath === ':memory:' ? ':memory:' : path.resolve(configuredDatabasePath),

  // ⚠️ À changer en production : variable d'environnement JWT_SECRET
  JWT_SECRET: process.env.JWT_SECRET || 'dev-secret-a-changer',
  JWT_EXPIRES_IN: '2h',

  // Le contrat .proto est partagé avec les clients C# et Python
  PROTO_PATH: path.join(__dirname, '..', 'proto', 'quiz.proto'),

  // Une salle terminée reste consultable (classement) pendant ce délai
  ROOM_CLEANUP_MS: 10 * 60 * 1000,
};
