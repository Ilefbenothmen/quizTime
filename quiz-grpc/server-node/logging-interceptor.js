'use strict';
// Intercepteur de journalisation : une ligne par appel gRPC terminé (méthode, statut, durée).
// Pour un flux comme Play, la durée est celle de toute la connexion.
const grpc = require('@grpc/grpc-js');

function loggingInterceptor(methodDescriptor, call) {
  const startedAt = process.hrtime.bigint();
  return new grpc.ServerInterceptingCall(call, {
    sendStatus: (status, next) => {
      const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
      console.log(`[gRPC] ${methodDescriptor.path}  ${grpc.status[status.code]}  ${ms.toFixed(1)} ms`);
      next(status);
    },
  });
}

module.exports = { loggingInterceptor };
