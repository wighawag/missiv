export type Env = {
	/** the bearer token of /api/admin; the admin routes refuse every request when it is unset */
	ADMIN_TOKEN?: string;
	/**
	 * the HMAC-SHA256 key of session tokens (a long random secret); every route that
	 * authenticates its caller is refused while it is unset
	 */
	SESSION_SECRET?: string;
	/**
	 * the previous SESSION_SECRET during a rotation: tokens signed with it are
	 * accepted until they expire (an hour), new ones are signed with SESSION_SECRET
	 */
	SESSION_SECRET_PREVIOUS?: string;
	/** `true` to return an internal error's cause and stack to the caller (never in production) */
	EXPOSE_ERRORS?: string;
	/**
	 * the server's own origin as clients address it (`https://missiv.example`), which
	 * every request signature names; defaults to the origin of the request's URL, so
	 * set it behind a proxy that rewrites the host or the scheme
	 */
	SERVER_ORIGIN?: string;
	/** push-notification-server's URL: a new direct message is pushed to its recipients when set */
	PUSH_SERVER_URL?: string;
	/** the token push-notification-server issued for each domain: `<domain>=<token>,...` (secrets) */
	PUSH_TOKENS?: string;
	/**
	 * the token bucket of each account's sends (per domain): how many messages at
	 * once (default 20) and how many a second it refills (default 1). Beyond it a
	 * send is refused `rate_limited` with the wait (`retryAfterMs`, `Retry-After`)
	 */
	RATE_LIMIT_SEND_BURST?: string;
	RATE_LIMIT_SEND_REFILL_PER_SECOND?: string;
	/**
	 * the token bucket of each client IP on `/session` and `register` together
	 * (default 30 at once, 0.5 a second); not applied where the platform does not
	 * know the IP
	 */
	RATE_LIMIT_IP_BURST?: string;
	RATE_LIMIT_IP_REFILL_PER_SECOND?: string;
	/**
	 * `true` to send no Web Push to a recipient who has the live channel open
	 * (`/api/inbox/ws`) in the message's domain, where the message is pushed on
	 * the socket already; unset, every recipient is pushed, online or not
	 */
	PUSH_SKIP_WHEN_ONLINE?: string;
	/**
	 * how the live inbox may be delivered, comma-separated: `socket` (`GET
	 * /api/inbox/ws`) and `poll` (`POST /api/inbox/changes`); default (unset or
	 * empty) both. A transport left out answers 404, and a client in `auto`
	 * uses the other; `poll` alone is the setting for several Node.js or Bun
	 * instances behind one load balancer, which have no bus between their sockets
	 */
	INBOX_TRANSPORTS?: string;
	/** how many messages each room keeps (ADR-0009; default 10000, `0` keeps every one), pruned on write */
	ROOM_HISTORY_LIMIT?: string;
	/**
	 * how long, in seconds, a contract-gated room's admission of a session holds
	 * before it is checked again (ADR-0009; default 60): before a send once
	 * older, and by the room's sweep
	 */
	ROOM_ADMISSION_TTL_SECONDS?: string;
	/** the longest room message, in characters (ADR-0009; default 1024, at most 16384) */
	ROOM_MESSAGE_MAX_LENGTH?: string;
	/**
	 * the identity chain of each app domain (ADR-0007), where an ownership proof
	 * whose account is a contract (a Safe, a post-quantum account) is checked by
	 * ERC-1271: `<domain>=<chainId>@<rpcUrl>` entries, comma or newline separated,
	 * at most one per domain, the domain as its app origin is written
	 * (`game.example`, `https://game.example`, `localhost:5173`); `<domain>=<chainId>`
	 * takes the RPC from `CHAIN_<chainId>`. The chain id is checked against the
	 * RPC (`eth_chainId`). A domain not listed accepts wallet (EOA) proofs only, as
	 * before; for a listed one (every origin of the domain), an RPC failure answers 503 `unavailable` to every
	 * account there, wallets included (whether an account has code is read on the chain)
	 */
	IDENTITY_CHAINS?: string;
	/** `ecdsa-accepted` (default), or `ecdsa-rejected` once the protocol deactivates ECDSA: then only accounts with code prove themselves */
	IDENTITY_POLICY?: string;
	/** the gas limit of each ERC-1271 check's `eth_call` (default 30,000,000: post-quantum verifiers are expensive); the RPC must allow it */
	IDENTITY_CALL_GAS?: string;
	/**
	 * SECURITY PARAMETER: how long a contract account's accepted ownership proof is
	 * reused (default 600 s). It is the off-chain revocation latency of contract
	 * accounts: after a Safe removes the owner who signed, that key set keeps
	 * opening sessions for up to this long (plus a session's hour)
	 */
	IDENTITY_PROOF_TTL_SECONDS?: string;
	/**
	 * SECURITY PARAMETER: how long whether an address has code is reused (default
	 * 300 s): how late an account's move to code (a 7702 delegation) is noticed,
	 * during which its old wallet key is still accepted
	 */
	IDENTITY_CODE_TTL_SECONDS?: string;
	/** how long a refused proof is reused (default 5 s), short so a newly approved account is not locked out */
	IDENTITY_REFUSAL_TTL_SECONDS?: string;
	/** the JSON-RPC endpoint of a chain, for contract-gated rooms (and for an identity chain named without its RPC) */
	[chainId: `CHAIN_${string}`]: string | undefined;
};
