# Security & Threat Model — halyard

Owner: Alex · Updated: 2026-12-25

## Trust boundaries
- **Release-gate & approval boundary:** Human-only launch actions (`halyard flip`, `halyard approve`, `halyard first-launch record`) and `HALYARD_APPROVAL_WEBHOOK` notifications. No model decides ship, promote, flip, or post.
- **Publicity & opt-in live toggles:** `makePublisher` (`src/halyard/publicity/select.ts`) requires `HALYARD_PUBLISH_ARMED=1` for `HttpPublisher` (or both `AUDIENCE_INGEST_URL` + `AUDIENCE_INGEST_TOKEN` for review-only `AudiencePublisher`). `makeFlagClient` requires `HALYARD_LIVE_FLAGS`. Third-party channels only stage proposals.
- **Secrets & config boundary:** Config files hold `SECRET:NAME` references only (`SecretRefSchema`); raw values are rejected at load and resolved in memory via `src/halyard/secrets/resolve.ts`.
- **Cryptography & licensing boundary:** Offline Ed25519 Pro verification (`src/halyard/licensing/license.ts`), ASC ES256 / Play RS256 JWT signing, outbound hybrid `X25519MLKEM768` TLS on Node 24+ (`src/halyard/tls-probe.ts`, `docs/PQC.md`).
- **Git state commit boundary:** `scripts/commit-state.sh` copies only this run's changed files under `state/` into an isolated temp worktree on `origin/main`.
- **Web console HTTP boundary:** Loopback-only without `HALYARD_CONSOLE_TOKEN` (`web/server.js` `bindGuard`, `web/src/hooks.server.ts` 403 on `x-forwarded-*`); token mode enforces SHA-256 `timingSafeEqualStr`, rate-limited Bearer/login throttling, opaque 256-bit `httpOnly; sameSite: "lax"` session cookies (`web/src/lib/server/auth.ts`), and SvelteKit `csrf.checkOrigin` Origin checks.

## Assets
- Store, deploy, flag, Sentry, webhook, and Audience credentials (secret store / env only).
- Vendor Ed25519 license private key (offline, never in repo) and `HALYARD_CONSOLE_TOKEN`.
- Git-backed coordinator state (`state/releases`, `launches`, `proposals`, `flags`, `rollouts`, `first-launch`, `publicity`) and `canon/voice/`.
- Public repository boundary: private app configs, catalogue names, and secrets must never enter tracked files.

## In-scope threats
- Secret leaked into config, records, or error logs -> `SecretRefSchema` rejects literals; `AudiencePublisher` and `LivePlayClient` suppress credential/body echoes; `smoke:lap` refuses live env vars -> `tests/secret-serialization.test.ts`, `tests/audience-publisher.test.ts`, `npm run smoke:lap`, Atlas `publicity-safety.G1`
- Accidental live publish or third-party auto-post -> `HALYARD_PUBLISH_ARMED=1` opt-in gate; `channelAction` restricts `auto_publish` to `owned` + `auto` + `http`; `reconcile.yml` keeps live toggles opt-in repo vars -> `tests/publicity-boundary.test.ts`, `tests/publicity-select.test.ts`, Atlas `publicity-safety.G1`
- Untracked crypto use or silent TLS downgrade -> `docs/PQC.md` inventory guard; CI Node 24 OpenSSL >= 3.5 + `DEFAULT_ECDH_CURVE === "auto"` assertion; `probeTlsEndpoint` -> `tests/crypto-inventory.test.ts`, `tests/tls-probe.test.ts`, Atlas `crypto-pqc.G1`
- Forged/expired license or silent Pro escalation -> Ed25519 signature + expiry fail closed to FREE; `HALYARD_SELF_HOST` requires explicit affirmative and logs warning -> `tests/licensing.test.ts`, `tests/self-host-entitlement.test.ts`, Atlas `crypto-pqc.G2`
- Illegal/duplicate release transition or bypassed release/health gate -> `LEGAL_TRANSITIONS`, attempt-qualified `dedup_key`, pure boolean `buildGate`/`testGate`/`evaluateHealth`, `first-launch` gate -> `tests/state-machine.test.ts`, `tests/gate-fail-closed.test.ts`, `tests/reentrancy-deep.test.ts`, Atlas `state-determinism.G1`
- Unauthenticated remote web console access, brute-force, or CSRF -> `bindGuard` exits non-zero on non-loopback without token; `hooks.server.ts` blocks `x-forwarded-*` and throttles Bearer/login; `auth.ts` sets `httpOnly; sameSite: "lax"` cookies paired with SvelteKit `csrf.checkOrigin` Origin checks -> `npm run web:test`

## Non-goals
- Defending against a compromised local operator shell or host with write access to `state/` or env secrets.
- Post-quantum signatures for vendor-controlled store APIs (Apple ASC ES256, Google Play RS256, Steam `steamcmd`) before vendors support them (`docs/PQC.md` Step H).
- Automated third-party posting or AI-decided release/flag/rollback actions (human-owned by invariant).

## Accepted risks
- Ed25519-only `v1` perpetual licenses until hybrid ML-DSA-65 key ceremony (Owner: Alex; tracked in `docs/PQC.md` Step F).
- `engines.node >=20` allows classical TLS for library embedders on Node 20/22 while CI enforces Node 24 hybrid TLS (Owner: Alex; Step E pending).
- Loopback-only web console runs unauthenticated when `HALYARD_CONSOLE_TOKEN` is unset (Owner: Alex; intentional local-dev mode, remote/proxied exposure hard-blocked).

## Security seams & Atlas Forms
- `docs/atlas/forms/publicity-safety.md` — opt-in live-publish arming, third-party staging, Audience review bridge, and `SecretRef` boundary.
- `docs/atlas/forms/crypto-pqc.md` — `docs/PQC.md` crypto inventory parity, offline Ed25519 licensing, and PQC TLS group probing.
- `docs/atlas/forms/state-determinism.md` — release state machine legality, attempt-qualified dedup keys, and pure boolean release/health gates.
