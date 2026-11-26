'use strict';
const grpc = require('@grpc/grpc-js');

// Fabrique une erreur gRPC : { code, message }
// Les codes (grpc.status.*) sont ceux du standard gRPC : NOT_FOUND, UNAUTHENTICATED, ...
const rpcError = (code, message) => ({ code, message });

module.exports = { rpcError, status: grpc.status };
