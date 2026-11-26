'use strict';
// Point d'entrée : charge le .proto, branche les handlers, démarre le serveur gRPC.
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');
const config = require('./config');
const { authInterceptor, withUser } = require('./auth-interceptor');
const { loggingInterceptor } = require('./logging-interceptor');

const authService = require('./services/auth');
const quizService = require('./services/quiz');
const gameService = require('./services/game');
const scoreService = require('./services/score');

// Options de chargement : noms en camelCase (room_code -> roomCode), enums en texte ('LOBBY'),
// valeurs par défaut renseignées, et "oneofs: true" ajoute msg.event = nom du champ du oneof.
const LOADER_OPTIONS = { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true };

function loadProto() {
  const definition = protoLoader.loadSync(config.PROTO_PATH, LOADER_OPTIONS);
  return grpc.loadPackageDefinition(definition).quiz.v1;
}

function createServer() {
  const proto = loadProto();
  // Intercepteurs : ils s'appliquent à CHAQUE appel, avant les handlers (journalisation, puis authentification)
  const server = new grpc.Server({ interceptors: [loggingInterceptor, authInterceptor] });

  // AuthService : seule à ne PAS exiger de token (c'est elle qui le délivre ; authInterceptor la laisse passer)
  server.addService(proto.AuthService.service, {
    Register: authService.register,
    Login: authService.login,
  });

  // Les autres services : le token est déjà vérifié par authInterceptor, withUser() expose call.user
  server.addService(proto.QuizService.service, {
    CreateQuiz: withUser(quizService.createQuiz),
    ListQuizzes: withUser(quizService.listQuizzes),
    ImportQuestions: withUser(quizService.importQuestions),
  });
  server.addService(proto.GameService.service, {
    CreateRoom: withUser(gameService.createRoom),
    JoinRoom: withUser(gameService.joinRoom),
    Play: withUser(gameService.play),
  });
  server.addService(proto.ScoreService.service, {
    GetLeaderboard: withUser(scoreService.getLeaderboard),
    WatchLeaderboard: withUser(scoreService.watchLeaderboard),
  });

  return server;
}

function startServer(host = config.HOST, port = config.PORT) {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.bindAsync(`${host}:${port}`, grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
      if (err) return reject(err);
      resolve({ server, port: boundPort });
    });
  });
}

if (require.main === module) {
  startServer()
    .then(({ server, port }) => {
      console.log(`🎯 QuizLive : serveur gRPC en écoute sur le port ${port}`);
      process.on('SIGINT', () => {
        console.log('\nArrêt du serveur...');
        const force = setTimeout(() => { server.forceShutdown(); process.exit(0); }, 3000);
        server.tryShutdown(() => { clearTimeout(force); process.exit(0); });
      });
    })
    .catch((err) => { console.error('Impossible de démarrer le serveur :', err); process.exit(1); });
}

module.exports = { startServer };
