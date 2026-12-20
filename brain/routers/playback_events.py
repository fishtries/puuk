"""Shared wire types for the start and outcome of a playback episode."""
from typing import Literal

PlaybackContext = Literal["wave", "manual", "genre", "unknown"]
