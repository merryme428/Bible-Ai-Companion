"""End-to-end security checks against the real database.

Requires the configured MariaDB/MySQL database to be reachable and the
external Bible API to be available. It creates two throw-away guest
sessions, verifies tenant isolation, and deletes both sessions (and all
cascade-linked rows) at the end.

Run from the project root:

    python -m backend.tests.integration_security
"""

from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy import text

from backend import settings
from backend.main import app
from database.db_connection import engine


COOKIE = settings.COOKIE_NAME


def _session(client: TestClient) -> tuple[int, str]:
    # Start from a clean jar so the API creates a new session instead of
    # returning the existing one.
    client.cookies.clear()
    response = client.post("/api/guest/session")
    assert response.status_code == 200, response.text

    session_id = response.json()["guest_session_id"]
    token = client.cookies.get(COOKIE)
    assert token, "No session cookie was set"

    return session_id, token


def _switch(client: TestClient, token: str) -> None:
    client.cookies.clear()
    client.cookies.set(COOKIE, token)


def _cleanup(session_ids: list[int]) -> None:
    if not session_ids:
        return

    with engine.begin() as connection:
        for session_id in session_ids:
            # ON DELETE CASCADE removes bookmarks, highlights, notes,
            # reading history and preferences for the session.
            connection.execute(
                text("DELETE FROM guest_sessions WHERE id = :id"),
                {"id": session_id},
            )


def main() -> None:
    client = TestClient(app)
    session_ids: list[int] = []

    try:
        with client:
            # --- Session creation / cookie flags -------------------------
            response = client.post("/api/guest/session")
            assert response.status_code == 200
            set_cookie = response.headers.get("set-cookie", "").lower()
            assert "httponly" in set_cookie
            assert "samesite=lax" in set_cookie
            assert "path=/" in set_cookie
            print("PASS session cookie has HttpOnly + SameSite=Lax + Path=/")

            session_a = response.json()["guest_session_id"]
            session_ids.append(session_a)
            token_a = client.cookies.get(COOKIE)

            # --- Forged token is rejected --------------------------------
            _switch(client, "forged-token")
            assert client.get("/api/bookmarks/").status_code == 401
            print("PASS forged session token is rejected")

            # --- Guest B (isolation) -------------------------------------
            session_b, token_b = _session(client)
            session_ids.append(session_b)

            # Continue as guest A.
            _switch(client, token_a)

            # --- Preferences --------------------------------------------
            response = client.get("/api/guest/preferences/")
            assert response.status_code == 200
            assert response.json()["preferences"]["theme"] in {"light", "dark"}

            response = client.patch(
                "/api/guest/preferences/",
                json={"theme": "dark", "font_size": "large"},
            )
            assert response.status_code == 200, response.text
            assert response.json()["preferences"]["theme"] == "dark"
            print("PASS preferences are readable and updatable by owner")

            # --- Bookmark: create, list, cross-tenant delete -------------
            bookmark_payload = {
                "translation_code": "eng_kjv",
                "book_id": "JHN",
                "chapter_number": 3,
                "verse_number": 16,
            }
            response = client.post("/api/bookmarks/", json=bookmark_payload)
            assert response.status_code == 200, response.text
            bookmark_id = response.json()["bookmark_id"]

            response = client.get("/api/bookmarks/?limit=10&offset=0")
            assert response.status_code == 200
            assert response.json()["total"] == 1

            _switch(client, token_b)
            response = client.delete(f"/api/bookmarks/{bookmark_id}")
            assert response.status_code == 404, response.text
            assert client.get("/api/bookmarks/").json()["total"] == 0
            print("PASS bookmark cannot be read or deleted by another guest")

            _switch(client, token_a)
            assert client.delete(f"/api/bookmarks/{bookmark_id}").status_code == 200

            # --- Notes ---------------------------------------------------
            response = client.post(
                "/api/notes/",
                json={
                    "title": "Security test note",
                    "content": "temporary integration-test content",
                },
            )
            assert response.status_code == 200, response.text
            note_id = response.json()["note_id"]

            response = client.put(
                f"/api/notes/{note_id}",
                json={
                    "title": "Security test note (updated)",
                    "content": "temporary integration-test content",
                },
            )
            assert response.status_code == 200, response.text

            _switch(client, token_b)
            assert client.get(f"/api/notes/{note_id}").status_code == 404
            assert client.delete(f"/api/notes/{note_id}").status_code == 404

            _switch(client, token_a)
            assert client.delete(f"/api/notes/{note_id}").status_code == 200
            print("PASS notes are isolated between guest sessions")

            # --- Highlights ---------------------------------------------
            response = client.post(
                "/api/highlights/",
                json={
                    "translation_code": "eng_kjv",
                    "book_id": "JHN",
                    "chapter_number": 3,
                    "verse_number": 16,
                    "highlight_color": "green",
                },
            )
            assert response.status_code == 200, response.text
            highlight_id = response.json()["highlight_id"]

            _switch(client, token_b)
            assert client.delete(f"/api/highlights/{highlight_id}").status_code == 404

            _switch(client, token_a)
            assert client.delete(f"/api/highlights/{highlight_id}").status_code == 200
            print("PASS highlights are isolated between guest sessions")

            # --- Reading history ----------------------------------------
            response = client.post(
                "/api/reading-history/",
                json={
                    "translation_code": "eng_kjv",
                    "book_id": "JHN",
                    "chapter_number": 3,
                    "last_verse_number": 16,
                },
            )
            assert response.status_code == 200, response.text
            history_id = response.json()["history_id"]

            assert client.get("/api/reading-history/").status_code == 200
            assert client.get(f"/api/reading-history/{history_id}").status_code == 200

            _switch(client, token_b)
            assert client.get(f"/api/reading-history/{history_id}").status_code == 404
            assert client.delete(f"/api/reading-history/{history_id}").status_code == 404

            _switch(client, token_a)
            assert client.delete(f"/api/reading-history/{history_id}").status_code == 200
            print("PASS reading history is isolated between guest sessions")

            # --- Input validation / injection attempts ------------------
            response = client.post(
                "/api/bookmarks/",
                json={
                    "translation_code": "eng_kjv",
                    "book_id": "1!!",
                    "chapter_number": 3,
                    "verse_number": 16,
                },
            )
            assert response.status_code == 422

            response = client.get("/api/bookmarks/?limit=1%20OR%201=1")
            assert response.status_code == 422

            response = client.get("/api/bible/ABCD/1")
            assert response.status_code == 400
            print("PASS invalid/injection-style input is rejected")

            # --- Revocation ---------------------------------------------
            assert client.delete("/api/guest/session").status_code == 200
            assert client.get("/api/bookmarks/").status_code == 401
            print("PASS revoked session can no longer access protected data")

            # --- DB health ----------------------------------------------
            response = client.get("/api/health/database")
            assert response.status_code == 200
            assert response.json()["status"] == "connected"
            print("PASS database health endpoint is reachable")

            print("\nAll end-to-end security checks passed.")

    finally:
        _cleanup(session_ids)
        print("Cleaned up test guest sessions.")


if __name__ == "__main__":
    main()
