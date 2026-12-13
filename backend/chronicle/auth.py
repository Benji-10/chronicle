"""Authentication for the Chronicle API (spec v1.1 §3.2, §8).

Single-user, cookie-session authentication with no external services or
subscriptions (spec §2.1):

- A password is verified at login. Production stores only a salted scrypt
  hash (CHRONICLE_PASSWORD_HASH); CHRONICLE_PASSWORD (plaintext) exists for
  local development convenience.
- A successful login issues an HMAC-SHA256-signed, expiring session cookie
  (CHRONICLE_SESSION_SECRET). Stateless: there is no server-side store.
- Until a password variable is set, authentication is disabled and every
  request passes — the localhost-development default (spec §8).

Environment variables (all optional; chronicle-setup.sh sets them on the VM):

  CHRONICLE_PASSWORD          plaintext password (development only)
  CHRONICLE_PASSWORD_HASH      scrypt hash; generate with
                               echo 'password' | python -m chronicle.auth
  CHRONICLE_SESSION_SECRET     hex secret for signing sessions; required when
                               auth is enabled (openssl rand -hex 32)
  CHRONICLE_SESSION_DAYS       session lifetime in days (default 30)
  CHRONICLE_COOKIE_SECURE      "1" (default) marks the cookie Secure; set "0"
                               only when testing auth over plain http locally
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
import sys
import threading
import time

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import JSONResponse

SESSION_COOKIE = "chronicle_session"
TOKEN_VERSION = "v1"
_TOKEN_CONTEXT = "chronicle-session-v1"
_TOKEN_LEEWAY_SECONDS = 60

SCRYPT_N = 2**15
SCRYPT_R = 8
SCRYPT_P = 1
SCRYPT_MAXMEM = 64 * 1024 * 1024
SCRYPT_DKLEN = 32

# Paths that stay reachable without a session: the health probe and the auth
# endpoints themselves (login must obviously be open; the session probe is
# what lets the frontend decide whether to show the sign-in gate).
PUBLIC_PATHS = frozenset(
    {"/api/health", "/api/auth/login", "/api/auth/session", "/api/auth/logout"}
)


# ---------------------------------------------------------------------------
# Password verification


def _env(name: str) -> str:
    return os.environ.get(name, "").strip()


def password_hash() -> str:
    return _env("CHRONICLE_PASSWORD_HASH")


def auth_enabled() -> bool:
    return bool(password_hash() or _env("CHRONICLE_PASSWORD"))


def session_secret() -> str | None:
    secret = _env("CHRONICLE_SESSION_SECRET")
    return secret or None


def session_days() -> int:
    try:
        days = int(_env("CHRONICLE_SESSION_DAYS") or "30")
    except ValueError:
        days = 30
    return max(days, 1)


def cookie_secure() -> bool:
    return _env("CHRONICLE_COOKIE_SECURE") != "0"


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


def hash_password(password: str) -> str:
    """Salted scrypt hash, encoded as scrypt:N:r:p:salt_b64url:digest_b64url."""
    salt = os.urandom(16)
    digest = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        maxmem=SCRYPT_MAXMEM,
        dklen=SCRYPT_DKLEN,
    )
    return (
        f"scrypt:{SCRYPT_N}:{SCRYPT_R}:{SCRYPT_P}:"
        f"{_b64url_encode(salt)}:{_b64url_encode(digest)}"
    )


def check_password_hash(password: str, encoded: str) -> bool:
    try:
        scheme, n, r, p, salt_b64, digest_b64 = encoded.split(":")
        if scheme != "scrypt":
            return False
        digest = hashlib.scrypt(
            password.encode("utf-8"),
            salt=_b64url_decode(salt_b64),
            n=int(n),
            r=int(r),
            p=int(p),
            maxmem=SCRYPT_MAXMEM,
            dklen=SCRYPT_DKLEN,
        )
        return hmac.compare_digest(digest, _b64url_decode(digest_b64))
    except (ValueError, TypeError):
        return False


def verify_password(candidate: str) -> bool:
    encoded = password_hash()
    if encoded:
        return check_password_hash(candidate, encoded)
    plaintext = _env("CHRONICLE_PASSWORD")
    if plaintext:
        return hmac.compare_digest(
            candidate.encode("utf-8"), plaintext.encode("utf-8")
        )
    return False


# ---------------------------------------------------------------------------
# Session tokens


def issue_token(secret: str, days: int, now: float | None = None) -> str:
    issued_at = time.time() if now is None else now
    exp = int(issued_at + days * 86400)
    signature = hmac.new(
        secret.encode("utf-8"),
        f"{_TOKEN_CONTEXT}|{exp}".encode("ascii"),
        hashlib.sha256,
    ).digest()
    return f"{TOKEN_VERSION}.{exp}.{_b64url_encode(signature)}"


def verify_token(token: str, secret: str, now: float | None = None) -> bool:
    if not token or not secret:
        return False
    parts = token.split(".")
    if len(parts) != 3 or parts[0] != TOKEN_VERSION:
        return False
    try:
        exp = int(parts[1])
        signature = _b64url_decode(parts[2])
    except ValueError:
        return False
    current = time.time() if now is None else now
    if exp < current - _TOKEN_LEEWAY_SECONDS:
        return False
    expected = hmac.new(
        secret.encode("utf-8"),
        f"{_TOKEN_CONTEXT}|{exp}".encode("ascii"),
        hashlib.sha256,
    ).digest()
    return hmac.compare_digest(expected, signature)


def session_cookie_kwargs() -> dict:
    return {
        "max_age": session_days() * 86400,
        "path": "/api",
        "httponly": True,
        "secure": cookie_secure(),
        # None (not Lax/Strict): in production the frontend is served from the
        # Netlify origin while the API lives on its own origin, so the cookie
        # must be sent cross-site. SameSite=None requires Secure, which holds
        # in production (TLS via Caddy); see CHRONICLE_COOKIE_SECURE for
        # local plain-http testing.
        "samesite": "none",
    }


# ---------------------------------------------------------------------------
# Login throttling


class LoginThrottle:
    """Small in-memory failed-login limiter (per client, single process)."""

    WINDOW_SECONDS = 900.0
    MAX_FAILURES = 10

    def __init__(self) -> None:
        self._failures: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def allowed(self, key: str) -> bool:
        now = time.time()
        with self._lock:
            recent = [
                stamp
                for stamp in self._failures.get(key, [])
                if now - stamp < self.WINDOW_SECONDS
            ]
            self._failures[key] = recent
            return len(recent) < self.MAX_FAILURES

    def register_failure(self, key: str) -> None:
        with self._lock:
            self._failures.setdefault(key, []).append(time.time())

    def reset(self) -> None:
        """Test hook: forget all recorded failures."""
        with self._lock:
            self._failures.clear()


LOGIN_THROTTLE = LoginThrottle()


# ---------------------------------------------------------------------------
# Middleware


class AuthMiddleware(BaseHTTPMiddleware):
    """Require a valid session cookie for /api requests when auth is on.

    No-op when no password is configured (localhost default). CORS preflights
    are answered by CORSMiddleware, which sits outside this middleware;
    OPTIONS is passed through regardless as a belt-and-braces measure.
    """

    async def dispatch(self, request, call_next):  # type: ignore[override]
        if not auth_enabled() or request.method == "OPTIONS":
            return await call_next(request)
        path = request.url.path
        if not path.startswith("/api/") or path in PUBLIC_PATHS:
            return await call_next(request)
        token = request.cookies.get(SESSION_COOKIE, "")
        secret = session_secret()
        if not secret or not verify_token(token, secret):
            return JSONResponse(
                {"detail": "authentication required"}, status_code=401
            )
        return await call_next(request)


def _cli(_argv: list[str]) -> int:
    """`echo 'password' | python -m chronicle.auth` prints a CHRONICLE_PASSWORD_HASH line."""
    password = sys.stdin.readline().rstrip("\n")
    if not password:
        print("usage: echo 'password' | python -m chronicle.auth", file=sys.stderr)
        return 2
    print(f"CHRONICLE_PASSWORD_HASH={hash_password(password)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(_cli(sys.argv[1:]))
