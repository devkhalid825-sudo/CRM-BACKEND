import { Namespace, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import { env } from '../config/bootstrap.js';
import { prisma } from '../db/prisma.js';

let chatNs: Namespace | null = null;
// userId -> { name, connections }
const online = new Map<string, { name: string; count: number }>();

export function setupChatSocket(ns: Namespace) {
  chatNs = ns;

  ns.use((socket: Socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.replace('Bearer ', '');
    if (!token) return next(new Error('Authentication required'));

    try {
      const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET) as { id: string; name: string; email: string };
      socket.data.user = decoded;
      next();
    } catch {
      next(new Error('Invalid token'));
    }
  });

  ns.on('connection', (socket: Socket) => {
    const user = socket.data.user;

    // Join personal user room and broadcast presence
    socket.join(`user:${user.id}`);
    const entry = online.get(user.id) || { name: user.name, count: 0 };
    entry.count += 1;
    online.set(user.id, entry);
    socket.emit(
      'presence_list',
      Array.from(online.entries()).map(([userId, v]) => ({ userId, name: v.name }))
    );
    ns.emit('presence', { userId: user.id, name: user.name, status: 'online' });

    // Join conversation room
    socket.on('join_conversation', (conversationId: string) => {
      socket.join(`conv:${conversationId}`);
    });

    socket.on('typing', (data: { conversationId: string; isTyping: boolean }) => {
      socket.to(`conv:${data.conversationId}`).emit('typing', {
        userId: user.id,
        userName: user.name,
        isTyping: data.isTyping,
      });
    });

    // ---- Ring / accept / decline for in-app calls ----
    // Caller emits call_invite; every other member of the conversation gets "incoming_call"
    // on their personal room (so it rings on any page). The callee answers with call_response.
    socket.on('call_invite', async (data: { conversationId: string; roomCode: string; mode: 'voice' | 'video'; title?: string }) => {
      try {
        if (!data?.conversationId || !/^[A-Za-z0-9_-]{6,64}$/.test(String(data.roomCode || ''))) return;
        const conv = await prisma.conversation.findUnique({ where: { id: data.conversationId } });
        const members = Array.isArray(conv?.memberIds) ? (conv!.memberIds as string[]) : [];
        if (!members.includes(user.id)) return; // only members may ring the thread
        for (const uid of members) {
          if (uid === user.id) continue;
          ns.to(`user:${uid}`).emit('incoming_call', {
            roomCode: data.roomCode,
            mode: data.mode === 'voice' ? 'voice' : 'video',
            title: String(data.title || 'Incoming call').slice(0, 120),
            conversationId: data.conversationId,
            fromId: user.id,
            fromName: user.name,
          });
        }
      } catch {
        /* ringing is best-effort */
      }
    });

    socket.on('call_response', (data: { toUserId: string; roomCode: string; accepted: boolean }) => {
      if (!data?.toUserId) return;
      ns.to(`user:${data.toUserId}`).emit('call_response', {
        roomCode: data.roomCode,
        accepted: !!data.accepted,
        byId: user.id,
        byName: user.name,
      });
    });

    socket.on('disconnect', () => {
      const e = online.get(user.id);
      if (e) {
        e.count -= 1;
        if (e.count <= 0) {
          online.delete(user.id);
          ns.emit('presence', { userId: user.id, name: user.name, status: 'offline' });
        }
      }
    });
  });
}

export function broadcastChatMessage(conversationId: string, message: any) {
  if (chatNs) {
    chatNs.to(`conv:${conversationId}`).emit('new_message', message);
  }
}

export function broadcastMessageUpdated(conversationId: string, message: any) {
  if (chatNs) {
    chatNs.to(`conv:${conversationId}`).emit('message_updated', message);
  }
}

export function broadcastMessageDeleted(conversationId: string, messageId: string) {
  if (chatNs) {
    chatNs.to(`conv:${conversationId}`).emit('message_deleted', { messageId });
  }
}

export function broadcastConversationDeleted(conversationId: string) {
  if (chatNs) {
    chatNs.emit('conversation_deleted', { conversationId });
  }
}
