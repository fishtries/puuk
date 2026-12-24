import test_db_path  # noqa: F401

import io
from unittest.mock import patch

import pytest
from colorthief import ColorThief as OriginalColorThief
from PIL import Image

from services.cover_colors import ColorThief


def _legacy_pixel_data(image):
    """Supply the original algorithm's RGBA sequence without deprecated APIs."""
    data = image.tobytes()
    return [tuple(data[offset:offset + 4]) for offset in range(0, len(data), 4)]


def _cover_bytes(mode):
    colors = [
        (19, 43, 191, 255),
        (203, 29, 57, 255),
        (23, 179, 87, 255),
        (128, 37, 221, 125),
        (245, 167, 31, 124),
        (72, 119, 231, 0),
        (251, 251, 251, 255),
        (250, 251, 251, 255),
        (251, 250, 251, 255),
        (251, 251, 250, 255),
        (255, 255, 255, 255),
        (0, 0, 0, 255),
    ]
    image = Image.new("RGBA", (17, 11))
    image.putdata([colors[index % len(colors)] for index in range(17 * 11)])
    output = io.BytesIO()
    image.convert(mode).save(output, format="PNG")
    return output.getvalue()


@pytest.mark.parametrize("mode", ["RGB", "RGBA", "L", "P"])
@pytest.mark.parametrize("quality", [1, 3, 10])
@pytest.mark.parametrize("color_count", [2, 5, 10])
def test_palette_and_dominant_color_match_original(mode, quality, color_count):
    data = _cover_bytes(mode)
    original = OriginalColorThief(io.BytesIO(data))
    # Keep the upstream algorithm as the reference, including on Pillow versions
    # that have removed getdata. Derive its pixel sequence independently.
    with patch.object(Image.Image, "getdata", _legacy_pixel_data, create=True):
        expected_palette = original.get_palette(color_count, quality)
        expected_color = original.get_color(quality)

    with patch.object(Image.Image, "getdata", side_effect=AssertionError("deprecated pixel API"), create=True):
        actual = ColorThief(io.BytesIO(data))
        assert actual.get_palette(color_count, quality) == expected_palette
        assert actual.get_color(quality) == expected_color


@pytest.mark.parametrize("color", [(255, 255, 255, 255), (20, 40, 60, 124)])
def test_empty_palette_preserves_original_failure(color):
    output = io.BytesIO()
    Image.new("RGBA", (3, 2), color).save(output, format="PNG")
    data = output.getvalue()
    with patch.object(Image.Image, "getdata", _legacy_pixel_data, create=True):
        with pytest.raises(Exception) as original_error:
            OriginalColorThief(io.BytesIO(data)).get_color(quality=1)

    with patch.object(Image.Image, "getdata", side_effect=AssertionError("deprecated pixel API"), create=True):
        with pytest.raises(type(original_error.value)) as actual_error:
            ColorThief(io.BytesIO(data)).get_color(quality=1)
    assert str(actual_error.value) == str(original_error.value)
