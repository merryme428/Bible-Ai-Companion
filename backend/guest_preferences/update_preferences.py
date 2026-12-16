
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.db_connection import db_session_scope

from backend.guest_sessions.guest_service import get_current_guest
from backend.security.rate_limit_config import preferences_update_limit

from backend.bible_api import require_translation
from backend.guest_preferences.schemas import PreferencesUpdate


router = APIRouter()


@router.patch("/")
async def update_preferences(
    request: PreferencesUpdate,
    http_request: Request,
    _: None = Depends(preferences_update_limit),
    guest_id: int = Depends(get_current_guest),
):

    if request.default_translation is not None:
        # Only translations that exist in the catalog and permit Sheep's
        # intended use can be saved as the default.
        await require_translation(request.default_translation)

    with db_session_scope(http_request) as db:
        try:
            # Create the row if needed and update only the submitted fields in a
            # single statement. Doing INSERT IGNORE then UPDATE in the same
            # transaction deadlocks when two tabs (or a fast double toggle) save
            # preferences at the same moment.
            db.execute(
                text("""
                    INSERT INTO guest_preferences (
                        guest_session_id,
                        theme,
                        font_size,
                        default_translation
                    )
                    VALUES (
                        :guest_id,
                        COALESCE(:theme, 'light'),
                        COALESCE(:font_size, 'medium'),
                        COALESCE(:default_translation, 'eng_kjv')
                    )
                    ON DUPLICATE KEY UPDATE
                        theme = COALESCE(:theme, theme),
                        font_size = COALESCE(:font_size, font_size),
                        default_translation = COALESCE(
                            :default_translation,
                            default_translation
                        )
                """),
                {
                    "guest_id": guest_id,
                    "theme": request.theme,
                    "font_size": request.font_size,
                    "default_translation": request.default_translation
                }
            )

            # Retrieve updated preferences.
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

            if preferences is None:
                raise RuntimeError("Unable to retrieve guest preferences.")

            db.commit()

            return {
                "status": "success",
                "message": "Guest preferences updated successfully.",
                "preferences": dict(preferences)
            }

        except SQLAlchemyError:
            db.rollback()

            raise HTTPException(
                status_code=503,
                detail="Unable to update guest preferences."
            )

        except RuntimeError:
            db.rollback()

            raise HTTPException(
                status_code=503,
                detail="Unable to update guest preferences."
            )
