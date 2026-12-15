
from typing import Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    field_validator,
    model_validator
)

from backend.bible_ids import normalize_translation_code


class PreferencesUpdate(BaseModel):

    model_config = ConfigDict(
        str_strip_whitespace=True,
        extra="forbid"
    )

    theme: Literal["light", "dark"] | None = None

    font_size: Literal[
        "small",
        "medium",
        "large"
    ] | None = None

    default_translation: str | None = Field(
        default=None,
        min_length=1,
        max_length=30
    )

    @field_validator("default_translation")
    @classmethod
    def validate_translation(cls, value):
        if value is None:
            return None

        return normalize_translation_code(value)

    @model_validator(mode="after")
    def validate_update(self):

        if not self.model_fields_set:
            raise ValueError(
                "At least one preference must be provided."
            )

        for field in self.model_fields_set:
            if getattr(self, field) is None:
                raise ValueError(
                    f"{field} cannot be null."
                )

        return self
