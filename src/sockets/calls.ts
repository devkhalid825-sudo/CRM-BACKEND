import { Namespace, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import { env } from '../config/bootstrap.js';

/**
 * Own-server WebRTC signalling (no Jitsi / Google Meet).
 * Media flows peer-to-peer (mesh, up to MAX_PEERS people); this server only relays
 * offers / answers / ICE candidates between members of the same room.
 * Logged-in users authenticate with their JWT; external clients can join with a guest name
 * through the (unguessable) room link.
 */

const MAX_PEERS = 8;

interface Peer {
  socketId: string;
  name: string;
  userId?: string;
  guest: boolean;
}

const rooms = new Map<string, Map<string, Peer>>();

function iceServers() {
  const servers: any[] = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  const turnUrl = process.env.TURN_URL;
  if (turnUrl) {
    servers.push({
      urls: turnUrl.split(',').map((u) => u.trim()),
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || '',
    });
  }
  return servers;
}

function validRoomId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(id);
}

export function setupCallsSocket(ns: Namespace) {
  ns.use((socket: Socket, next) => {
    const token = socket.handshake.auth?.token;
    if (token) {
      try {
        const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET) as { id: string; name: string };
        socket.data.user = { id: decoded.id, name: decoded.name, guest: false };
        return next();
      } catch {
        // fall through to guest if a valid guest name is supplied
      }
    }
    const guestName = String(socket.handshake.auth?.guestName || '').trim().slice(0, 40);
    if (!guestName) return next(new Error('Sign in or provide a guest name'));
    socket.data.user = { id: undefined, name: guestName, guest: true };
    next();
  });

  ns.on('connection', (socket: Socket) => {
    const user = socket.data.user as { id?: string; name: string; guest: boolean };
    let currentRoom: string | null = null;

    const leave = () => {
      if (!currentRoom) return;
      const room = rooms.get(currentRoom);
      if (room) {
        room.delete(socket.id);
        socket.to(`room:${currentRoom}`).emit('peer-left', { socketId: socket.id });
        if (room.size === 0) rooms.delete(currentRoom);
      }
      socket.leave(`room:${currentRoom}`);
      currentRoom = null;
    };

    socket.on('join', (payload: { roomId: string }, ack?: (res: any) => void) => {
      const roomId = payload?.roomId;
      if (!validRoomId(roomId)) return ack?.({ ok: false, error: 'Invalid room' });
      leave();

      const room = rooms.get(roomId) || new Map<string, Peer>();
      if (room.size >= MAX_PEERS) return ack?.({ ok: false, error: `Room is full (max ${MAX_PEERS})` });

      const existing = Array.from(room.values());
      room.set(socket.id, { socketId: socket.id, name: user.name, userId: user.id, guest: user.guest });
      rooms.set(roomId, room);
      currentRoom = roomId;
      socket.join(`room:${roomId}`);

      socket.to(`room:${roomId}`).emit('peer-joined', { socketId: socket.id, name: user.name, guest: user.guest });
      ack?.({ ok: true, selfId: socket.id, peers: existing, iceServers: iceServers() });
    });

    // Relay SDP offers/answers and ICE candidates to one specific peer in the same room
    socket.on('signal', (payload: { to: string; data: unknown }) => {
      if (!currentRoom || !payload?.to) return;
      const room = rooms.get(currentRoom);
      if (!room?.has(payload.to)) return;
      ns.to(payload.to).emit('signal', { from: socket.id, data: payload.data });
    });

    socket.on('room-chat', (payload: { text: string }) => {
      if (!currentRoom) return;
      const text = String(payload?.text || '').slice(0, 1000);
      if (!text) return;
      ns.to(`room:${currentRoom}`).emit('room-chat', {
        from: socket.id,
        name: user.name,
        text,
        at: new Date().toISOString(),
      });
    });

    socket.on('leave', leave);
    socket.on('disconnect', leave);
  });
}
