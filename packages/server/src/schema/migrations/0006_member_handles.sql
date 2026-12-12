-- Member handles (ADR-0008): a member of a conversation is an account and a
-- handle (the app's label inside the account, '' for none), and the 1:1
-- conversationID names the two members (`<greater>,<lesser>`). missiv had no
-- users, so the direct-messaging tables are dropped and made again rather than
-- migrated (the conversationIDs of 0.6 name no handle, and its rows are keyed
-- by account alone). The key directory is kept.
DROP INDEX IF EXISTS idx_inbox_by_status;
DROP INDEX IF EXISTS idx_inbox_all;
DROP INDEX IF EXISTS idx_inbox_version;
DROP TABLE IF EXISTS Messages;
DROP TABLE IF EXISTS Inbox;
DROP TABLE IF EXISTS Blocks;

-- The ConversationStore: a conversation's messages, keyed by
-- (domain, namespace, conversationID, seq); seq is assigned by the store (the
-- conversation's previous one plus one, from 1), messageID is the client's
-- ULID, unique within the conversation. sender and senderHandle are the member
-- who sent it; signature is the sender's Ed25519 signature over the message
-- (verified before it is stored, and by every reader). hiddenFrom is the
-- account that blocked the sender (as its account or as this member) in the
-- domain when it was sent: the sender sees it, that account never does.
CREATE TABLE Messages (
  domain TEXT NOT NULL,
  namespace TEXT NOT NULL,
  conversationID TEXT NOT NULL,
  seq INTEGER NOT NULL,
  messageID TEXT NOT NULL,
  sender TEXT NOT NULL,
  senderHandle TEXT NOT NULL,
  senderKeyRef TEXT NOT NULL,
  scheme TEXT NOT NULL,
  keyID TEXT,
  content TEXT NOT NULL,
  signature TEXT NOT NULL,
  serverTimestamp INTEGER NOT NULL,
  hiddenFrom TEXT,
  PRIMARY KEY (domain, namespace, conversationID, seq),
  UNIQUE (domain, namespace, conversationID, messageID)
);

-- The Inbox: each member's view of a conversation, keyed by the member (user,
-- handle): an account has one row per handle it is a member as, two in a
-- conversation between two of its own handles. status: 0 unaccepted,
-- 1 rejected, 2 accepted. lastSeq is the newest message the member can see,
-- lastReadSeq the newest it marked read (unread while lastReadSeq < lastSeq),
-- otherReadSeq the other member's read point (their read receipt),
-- lastMessageAt the newest message's serverTimestamp, which orders the lists.
-- version is the user's inbox version at which the row last changed: a user's
-- version in a domain is their highest row's (idx_inbox_version), every
-- handle's together.
CREATE TABLE Inbox (
  user TEXT NOT NULL,
  handle TEXT NOT NULL,
  domain TEXT NOT NULL,
  namespace TEXT NOT NULL,
  conversationID TEXT NOT NULL,
  status INTEGER NOT NULL,
  lastSeq INTEGER NOT NULL,
  lastReadSeq INTEGER NOT NULL,
  otherReadSeq INTEGER NOT NULL DEFAULT 0,
  lastMessageAt INTEGER NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY (user, handle, domain, namespace, conversationID)
);
-- the lists of every handle (by status, and of every status), and of one handle
CREATE INDEX idx_inbox_by_status ON Inbox (user, domain, namespace, status, lastMessageAt DESC, conversationID DESC, handle DESC);
CREATE INDEX idx_inbox_all ON Inbox (user, domain, namespace, lastMessageAt DESC, conversationID DESC, handle DESC);
CREATE INDEX idx_inbox_handle_by_status ON Inbox (user, domain, namespace, handle, status, lastMessageAt DESC, conversationID DESC);
CREATE INDEX idx_inbox_handle_all ON Inbox (user, domain, namespace, handle, lastMessageAt DESC, conversationID DESC);
CREATE INDEX idx_inbox_version ON Inbox (user, domain, version);

-- `user` blocked `blocked` in a domain, from every handle of `user`: as the
-- member `blocked` as `blockedHandle`, or, with blockedHandle '*' (never a
-- handle), the whole account. Nothing from what it names reaches `user` there.
CREATE TABLE Blocks (
  domain TEXT NOT NULL,
  user TEXT NOT NULL,
  blocked TEXT NOT NULL,
  blockedHandle TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  PRIMARY KEY (domain, user, blocked, blockedHandle)
);
