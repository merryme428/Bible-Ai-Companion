
from pydantic import BaseModel, ConfigDict, Field


class ConversationCreate(BaseModel):

    model_config = ConfigDict(
        str_strip_whitespace=True,
        extra="forbid"
    )

    title: str = Field(
        default="New conversation",
        min_length=1,
        max_length=255
    )


class UserMessageCreate(BaseModel):

    model_config = ConfigDict(
        str_strip_whitespace=True,
        extra="forbid"
    )

    content: str = Field(
        min_length=1,
        max_length=20000
    )
