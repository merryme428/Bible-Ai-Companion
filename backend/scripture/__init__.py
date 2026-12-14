"""Deterministic Bible reference detection and KJV retrieval.

The modules here are intentionally independent from the Gemini layer:

- ``books``      static 66-book table and alias index
- ``references`` regex-based reference detection and relative references
- ``retrieval``  cached KJV chapter fetching and context building
- ``context``    turns a chat message into Scripture context for Gemini
- ``validation`` checks references the model cites in its answer
"""
