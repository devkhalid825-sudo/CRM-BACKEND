import { Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { env } from '../config/bootstrap.js';
import { setupLogsSocket } from './logs.js';
import { setupNotificationsSocket } from './notifications.js';
import { setupChatSocket } from './chat.js';
import { isAllowedOrigin } from '../config/origins.js';
import { setupCallsSocket } from './calls.js';

export function setupSockets(httpServer: HttpServer): SocketIOServer {
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
      credentials: true,
      methods: ['GET', 'POST'],
    },
  });

  const logsNs = io.of('/logs');
  setupLogsSocket(logsNs);

  const notifNs = io.of('/notifications');
  setupNotificationsSocket(notifNs);

  const chatNs = io.of('/chat');
  setupChatSocket(chatNs);

  const callsNs = io.of('/calls');
  setupCallsSocket(callsNs);

  // Future phase placeholder
  io.of('/jobs');

  return io;
}
