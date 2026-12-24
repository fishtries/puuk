"""ColorThief palette extraction using Pillow's supported pixel access API."""

from colorthief import ColorThief as _ColorThief, MMCQ


class ColorThief(_ColorThief):
    """Preserve ColorThief's sampling and quantization across Pillow versions."""

    def get_palette(self, color_count=10, quality=10):
        image = self.image.convert("RGBA")
        width, height = image.size
        pixels = image.load()
        valid_pixels = []
        for index in range(0, width * height, quality):
            r, g, b, alpha = pixels[index % width, index // width]
            if alpha >= 125 and not (r > 250 and g > 250 and b > 250):
                valid_pixels.append((r, g, b))
        return MMCQ.quantize(valid_pixels, color_count).palette
