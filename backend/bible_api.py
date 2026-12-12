
import re

from fastapi import APIRouter, Depends, HTTPException
import httpx

from backend.security.rate_limit_config import bible_request_limit

# Create Bible API router. The rate limit is applied to both routes so the
# proxy cannot be used to flood the upstream Bible API.
router = APIRouter(
    prefix="/api/bible",
    tags=["Bible"],
    dependencies=[Depends(bible_request_limit)],
)

# Bible API configuration
BIBLE_API_BASE_URL = "https://bible.helloao.org/api"
KJV_TRANSLATION = "eng_kjv"

# Three-letter codes, optionally prefixed with 1-3 (GEN, JHN, 1SA, 3JN).
_BOOK_CODE_PATTERN = re.compile(r"(?:[A-Z]{3}|[1-3][A-Z]{2})")


# Fetch data from the external Bible API
async def fetch_bible_data(endpoint: str):
    url = f"{BIBLE_API_BASE_URL}/{endpoint}"

    try:
        # trust_env=False keeps proxy environment variables from silently
        # routing this request somewhere unexpected.
        async with httpx.AsyncClient(
            timeout=20.0,
            trust_env=False,
            follow_redirects=False,
        ) as client:
            response = await client.get(url)
            response.raise_for_status()
            return response.json()

    except httpx.TimeoutException:
        raise HTTPException(
            status_code=504,
            detail="Bible API request timed out."
        )

    except httpx.HTTPStatusError as error:
        if error.response.status_code == 404:
            raise HTTPException(
                status_code=404,
                detail="Bible book or chapter not found."
            )

        raise HTTPException(
            status_code=502,
            detail="Bible API returned an error."
        )

    except httpx.RequestError:
        raise HTTPException(
            status_code=503,
            detail="Unable to connect to Bible API."
        )

    except ValueError:
        raise HTTPException(
            status_code=502,
            detail="Invalid JSON response from Bible API."
        )


# Retrieve all KJV Bible books
@router.get("/books")
async def get_bible_books():
    return await fetch_bible_data(
        f"{KJV_TRANSLATION}/books.json"
    )


# Retrieve a specific Bible chapter
@router.get("/{book}/{chapter}")
async def get_bible_chapter(book: str, chapter: int):

    book_code = book.upper().strip()

    if not _BOOK_CODE_PATTERN.fullmatch(book_code):
        raise HTTPException(
            status_code=400,
            detail="Invalid Bible book code."
        )

    if not 1 <= chapter <= 150:
        raise HTTPException(
            status_code=400,
            detail="Chapter must be between 1 and 150."
        )

    endpoint = (
        f"{KJV_TRANSLATION}/{book_code}/{chapter}.simple.json"
    )

    return await fetch_bible_data(endpoint)
