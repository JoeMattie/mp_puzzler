// packages/server/src/socket/index.ts
import { Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import type { ServerToClientEvents, ClientToServerEvents } from '@mp-puzzler/shared';
import { registerSocketHandlers } from './handlers.js';

let ioInstance: Server<ClientToServerEvents, ServerToClientEvents> | null = null;

export function getIO() {
  return ioInstance!;
}

export function createSocketServer(httpServer: HttpServer) {
  const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
    cors: {
      origin: process.env.CLIENT_URL || 'http://localhost:5173',
      methods: ['GET', 'POST'],
    },
  });

  ioInstance = io;
  registerSocketHandlers(io);

  return io;
}
