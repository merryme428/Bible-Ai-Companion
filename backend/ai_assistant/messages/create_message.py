
import asyncio
import logging
from weakref import WeakKeyDictionary, WeakValueDictionary

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from backend import settings
from database.db_connection import db_session_scope
from backend.guest_sessions.guest_service import get_current_guest

from backend.ai_service import AIServiceError, create_ai_chat_reply
from backend.ai_assistant.schemas import UserMessageCreate, UserMessageRetry
from backend.bible_api import require_translation
from backend.bible_ids import DEFAULT_TRANSLATION

from backend.scripture.context import (
    build_chat_scripture_context,
    build_citations,
)
from backend.scripture.validation import (
    append_validation_note,
    validate_answer_references,
)

from backend.ai_assistant.conversations.conversation_service import (
    get_owned_conversation
)
from backend.ai_assistant.messages.message_service import (
    decode_citations,
    get_conversation_history,
    get_following_message,
    get_last_scripture_citations,
    get_message,
    save_assistant_message
)
from backend.security.rate_limit_config import (
    ai_question_limit,
    user_message_creation_limit
)


logger = logging.getLogger("sheeps.ai")

router = APIRouter()

# Per-(conversation_id, user_message_id) locks prevent concurrent retry
# requests from generating or inserting duplicate assistant messages.
_generation_locks: WeakValueDictionary[tuple[int, int], asyncio.Lock] = WeakValueDictionary()

# Bounded concurrency semaphore per event loop so bursts of slow external AI
# calls cannot exhaust worker memory or file descriptors.
_ai_semaphores: WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = WeakKeyDictionary()
_AI_SEMAPHORE_ACQUIRE_TIMEOUT_SECONDS = 2.0


def _ai_concurrency_semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    sem = _ai_semaphores.get(loop)
    if sem is None:
        sem = asyncio.Semaphore(settings.AI_MAX_CONCURRENT_REQUESTS)
        _ai_semaphores[loop] = sem
    return sem


def _lock_for_message(conversation_id: int, user_message_id: int) -> asyncio.Lock:
    key = (conversation_id, user_message_id)
    lock = _generation_locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _generation_locks[key] = lock
    return lock


def _format_assistant_record(row) -> dict:
    record = dict(row)
    record["citations"] = decode_citations(record.get("citations"))
    return record


def _build_generation_http_error(
    error: Exception,
    *,
    conversation_id: int,
    user_message_id: int,
) -> HTTPException:
    if isinstance(error, AIServiceError):
        return HTTPException(
            status_code=error.status_code,
            detail={
                "code": error.code,
                "message": error.message,
                "retryable": error.retryable,
                "conversation_id": conversation_id,
                "user_message_id": user_message_id,
            },
            headers=error.headers,
        )

    if isinstance(error, HTTPException):
        detail = error.detail
        if isinstance(detail, dict):
            message = str(detail.get("message") or "The AI service is unavailable right now.")
            code = str(detail.get("code") or "ai_temporarily_unavailable")
            retryable = bool(detail.get("retryable", error.status_code in {502, 503, 504}))
        else:
            message = str(detail or "The AI service is unavailable right now.")
            code = "ai_temporarily_unavailable"
            retryable = error.status_code in {502, 503, 504}

        return HTTPException(
            status_code=error.status_code,
            detail={
                "code": code,
                "message": message,
                "retryable": retryable,
                "conversation_id": conversation_id,
                "user_message_id": user_message_id,
            },
            headers=error.headers,
        )

    return HTTPException(
        status_code=503,
        detail={
            "code": "ai_temporarily_unavailable",
            "message": (
                "Sheep's AI is temporarily unavailable right now. "
                "Your message was saved — please try retrying in a moment."
            ),
            "retryable": True,
            "conversation_id": conversation_id,
            "user_message_id": user_message_id,
        },
        headers={"Retry-After": "5"},
    )


async def _generate_and_persist_reply(
    *,
    http_request: Request,
    conversation_id: int,
    guest_id: int,
    user_message: dict,
    success_message: str,
    translation_id: str = DEFAULT_TRANSLATION,
) -> dict:
    user_message_id = int(user_message["id"])

    async with _lock_for_message(conversation_id, user_message_id):
        # Short-lived session 1: check for an existing reply and load prompt
        # context. This session is closed completely BEFORE any external HTTP
        # or AI await so pooled DB connections are never held idle.
        try:
            with db_session_scope(http_request) as db:
                existing = get_following_message(db, conversation_id, user_message_id)
                if existing is not None:
                    if existing["role"] == "assistant":
                        return {
                            "status": "success",
                            "message": success_message,
                            "data": dict(user_message),
                            "assistant_message": _format_assistant_record(existing),
                            "scripture": [],
                        }

                    raise HTTPException(
                        status_code=409,
                        detail={
                            "code": "message_superseded",
                            "message": "Only the latest unanswered message can be retried.",
                            "retryable": False,
                            "conversation_id": conversation_id,
                            "user_message_id": user_message_id,
                        },
                    )

                history = get_conversation_history(db, conversation_id)
                previous = get_last_scripture_citations(db, conversation_id)
        except HTTPException:
            raise
        except SQLAlchemyError as error:
            logger.error(
                "AI context load failed (%s)",
                type(error).__name__,
            )
            raise HTTPException(
                status_code=503,
                detail={
                    "code": "database_error",
                    "message": "Your message was saved, but conversation context could not be loaded. Please retry.",
                    "retryable": True,
                    "conversation_id": conversation_id,
                    "user_message_id": user_message_id,
                },
            ) from error

        previous_passages = (
            previous.get("passages", [])
            if isinstance(previous, dict)
            else []
        )

        # External async I/O phase: zero DB sessions or pooled connections are
        # held open while calling Bible or AI providers.
        semaphore = _ai_concurrency_semaphore()
        try:
            await asyncio.wait_for(
                semaphore.acquire(),
                timeout=_AI_SEMAPHORE_ACQUIRE_TIMEOUT_SECONDS,
            )
        except asyncio.TimeoutError as error:
            raise HTTPException(
                status_code=503,
                detail={
                    "code": "ai_busy",
                    "message": (
                        "Sheep's AI is handling many requests right now. "
                        "Your message was saved — please retry in a moment."
                    ),
                    "retryable": True,
                    "conversation_id": conversation_id,
                    "user_message_id": user_message_id,
                },
                headers={"Retry-After": "5"},
            ) from error

        try:
            scripture_contexts = await build_chat_scripture_context(
                user_message["content"],
                previous_passages,
                translation=translation_id,
            )

            reply_text = await create_ai_chat_reply(
                history,
                scripture_contexts,
            )

            validation = validate_answer_references(
                reply_text,
                translation_id,
            )
            translation_label = (
                scripture_contexts[0].get("translation")
                if scripture_contexts
                else ("KJV" if translation_id == DEFAULT_TRANSLATION else None)
            )
            reply_text = append_validation_note(
                reply_text,
                validation,
                translation_label,
            )
            citations = build_citations(scripture_contexts, validation)

        except Exception as error:
            # Keep the committed user message intact without writing a fake
            # assistant reply; return a structured error so the client can retry.
            logger.error(
                "AI reply generation failed (%s)",
                type(error).__name__,
            )

            # Provider exceptions can echo request metadata; keep their raw
            # tracebacks out of application logs. Non-provider errors still
            # get full debug detail.
            if not isinstance(error, AIServiceError):
                logger.debug(
                    "AI reply generation failure detail",
                    exc_info=True,
                )

            raise _build_generation_http_error(
                error,
                conversation_id=conversation_id,
                user_message_id=user_message_id,
            ) from error
        finally:
            semaphore.release()

        # Short-lived session 2: re-check for duplicates and persist the reply.
        try:
            with db_session_scope(http_request) as db:
                existing_after = get_following_message(db, conversation_id, user_message_id)
                if existing_after is not None and existing_after["role"] == "assistant":
                    return {
                        "status": "success",
                        "message": success_message,
                        "data": dict(user_message),
                        "assistant_message": _format_assistant_record(existing_after),
                        "scripture": scripture_contexts,
                    }

                try:
                    assistant_id = save_assistant_message(
                        db,
                        conversation_id,
                        guest_id,
                        reply_text,
                        citations,
                    )

                    assistant_message = _format_assistant_record(
                        get_message(db, conversation_id, assistant_id)
                    )

                    db.commit()
                except HTTPException:
                    db.rollback()
                    raise
                except SQLAlchemyError:
                    db.rollback()
                    raise

        except HTTPException:
            raise

        except SQLAlchemyError:
            raise HTTPException(
                status_code=503,
                detail={
                    "code": "database_error",
                    "message": "Your message was saved, but the reply could not be stored. Please retry.",
                    "retryable": True,
                    "conversation_id": conversation_id,
                    "user_message_id": user_message_id,
                },
            )

        return {
            "status": "success",
            "message": success_message,
            "data": dict(user_message),
            "assistant_message": assistant_message,
            "scripture": scripture_contexts,
        }


@router.post("/{conversation_id}/messages", status_code=201)
async def create_message(
    conversation_id: int,
    request: UserMessageCreate,
    http_request: Request,
    _: None = Depends(user_message_creation_limit),
    _ai: None = Depends(ai_question_limit),
    guest_id: int = Depends(get_current_guest),
):

    if request.translation is not None:
        meta = await require_translation(request.translation)
        translation_id = meta["id"]
    else:
        translation_id = DEFAULT_TRANSLATION

    # Short-lived session: persist the user's message before calling the AI.
    # If Gemini or the Bible API fails, the message is preserved in the DB.
    try:
        with db_session_scope(http_request) as db:
            try:
                get_owned_conversation(
                    db,
                    conversation_id,
                    guest_id
                )

                result = db.execute(
                    text("""
                        INSERT INTO ai_messages (
                            conversation_id,
                            role,
                            content
                        )
                        VALUES (
                            :conversation_id,
                            'user',
                            :content
                        )
                    """),
                    {
                        "conversation_id": conversation_id,
                        "content": request.content
                    }
                )

                message_id = result.lastrowid

                db.execute(
                    text("""
                        UPDATE ai_conversations
                        SET updated_at = CURRENT_TIMESTAMP
                        WHERE id = :conversation_id
                          AND guest_session_id = :guest_id
                    """),
                    {
                        "conversation_id": conversation_id,
                        "guest_id": guest_id
                    }
                )

                db.commit()

                user_message = dict(
                    get_message(
                        db,
                        conversation_id,
                        message_id
                    )
                )
            except HTTPException:
                db.rollback()
                raise
            except SQLAlchemyError:
                db.rollback()
                raise

    except HTTPException:
        raise

    except SQLAlchemyError:
        raise HTTPException(
            status_code=503,
            detail="Unable to save message."
        )

    return await _generate_and_persist_reply(
        http_request=http_request,
        conversation_id=conversation_id,
        guest_id=guest_id,
        user_message=user_message,
        success_message="Message sent and AI reply generated.",
        translation_id=translation_id,
    )


@router.post("/{conversation_id}/messages/{message_id}/retry")
async def retry_message(
    conversation_id: int,
    message_id: int,
    http_request: Request,
    _: None = Depends(ai_question_limit),
    guest_id: int = Depends(get_current_guest),
    request: UserMessageRetry | None = None,
):
    """Retry AI generation for a saved user message without duplicating either side."""

    translation_id = DEFAULT_TRANSLATION

    if request is not None and request.translation is not None:
        meta = await require_translation(request.translation)
        translation_id = meta["id"]

    try:
        with db_session_scope(http_request) as db:
            get_owned_conversation(db, conversation_id, guest_id)
            user_message = get_message(db, conversation_id, message_id)

            if user_message is None:
                raise HTTPException(status_code=404, detail="Message not found.")

            if user_message["role"] != "user":
                raise HTTPException(
                    status_code=400,
                    detail="Only user messages can be retried.",
                )

            user_message_dict = dict(user_message)
    except HTTPException:
        raise
    except SQLAlchemyError:
        raise HTTPException(
            status_code=503,
            detail="Unable to load message for retry.",
        )

    return await _generate_and_persist_reply(
        http_request=http_request,
        conversation_id=conversation_id,
        guest_id=guest_id,
        user_message=user_message_dict,
        success_message="AI reply generated.",
        translation_id=translation_id,
    )
