
from sqlalchemy import text
from sqlalchemy.orm import Session


def get_or_create_preferences(
    db: Session,
    guest_id: int
):
    """
    Retrieve guest preferences.
    Create default preferences when no record exists.
    """

    # Create default preferences if they don't exist. An upsert is used
    # instead of INSERT IGNORE: concurrent first reads of the same guest
    # could otherwise deadlock while holding competing insert locks.
    db.execute(
        text("""
            INSERT INTO guest_preferences (
                guest_session_id
            )
            VALUES (:guest_id)
            ON DUPLICATE KEY UPDATE
                guest_session_id = guest_session_id
        """),
        {
            "guest_id": guest_id
        }
    )

    # Retrieve the guest preferences.
    result = db.execute(
        text("""
            SELECT
                id,
                guest_session_id,
                theme,
                font_size,
                default_translation,
                updated_at
            FROM guest_preferences
            WHERE guest_session_id = :guest_id
            LIMIT 1
        """),
        {
            "guest_id": guest_id
        }
    )

    preferences = result.mappings().first()

    if not preferences:
        raise RuntimeError(
            "Unable to retrieve guest preferences."
        )

    return dict(preferences)
