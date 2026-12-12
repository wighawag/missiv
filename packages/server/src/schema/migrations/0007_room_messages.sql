-- Room history (ADR-0009): each room's messages, signed by their senders, under
-- a seq per room (from 1) and the server's time, kept to ROOM_HISTORY_LIMIT per
-- room (pruned on write). The room is its full name (`@<domain>[!<authorization>]`).
-- On Node.js and Bun only: a Cloudflare room keeps its history in its own
-- Durable Object's SQLite, in the same shape.
CREATE TABLE RoomMessages (
  room TEXT NOT NULL,
  seq INTEGER NOT NULL,
  messageID TEXT NOT NULL,
  sender TEXT NOT NULL,
  senderHandle TEXT NOT NULL,
  senderKeyRef TEXT NOT NULL,
  content TEXT NOT NULL,
  signature TEXT NOT NULL,
  serverTimestamp INTEGER NOT NULL,
  PRIMARY KEY (room, seq),
  UNIQUE (room, messageID)
);
