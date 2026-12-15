"""Deterministic Bible reference detection and multi-translation retrieval.

The modules here are intentionally independent from the AI provider layer:

- ``books``      static 66-book table and alias index
- ``references`` regex-based reference detection and relative references
- ``retrieval``  cached translation-aware chapter fetching and context building
- ``context``    turns a chat message into Scripture context for the AI layer
- ``validation`` checks references the model cites in its answer
"""
