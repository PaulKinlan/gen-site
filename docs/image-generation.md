# Image generation

Generated sites can contain AI-generated images. The HTML system prompt tells
the model to describe every image it wants with a special tag:

```html
<img
  data-gen-image="true"
  data-context="A serene mountain landscape at sunset"
  data-style="watercolor"
  width="800"
  height="600"
  alt="Mountain landscape at sunset in watercolor style"
  src="/mountain-sunset.jpg"
/>
```

| Attribute | Meaning |
| --- | --- |
| `data-gen-image="true"` | Marks the image for generation (required) |
| `data-context` | Description of the image to generate |
| `data-style` | Optional style (photo, illustration, watercolor, …) |
| `width` / `height` | Optional; mapped to the nearest supported aspect ratio (1:1, 3:4, 4:3, 9:16, 16:9) |
| `alt` | Alt text |
| `src` | Site-relative path ending in `.jpg`, `.jpeg`, `.png` or `.webp` |

## Flow

1. While the HTML streams to the browser, the Worker spots these tags and stores
   their context in D1 (`site_images`, keyed by site + path).
2. The browser then requests `src` (for example `/mountain-sunset.jpg`). The
   Worker looks up the stored context and calls the image provider.
3. The image is returned to the browser and stored in R2 under the site's
   current version, so later requests are served from R2. Paths without stored
   context return `404`.

External `src` URLs, SVG, GIF and ICO files are never generated.

## Providers

Selected with `IMAGE_GEN_PROVIDER` in `wrangler.jsonc`:

| `IMAGE_GEN_PROVIDER` | Model | Secret |
| --- | --- | --- |
| `replicate` (default) | `google/imagen-4-fast` via the Replicate HTTP API | `REPLICATE_API_KEY` |
| `imagen` | `imagen-4.0-generate-001` via the Gemini API | `GEMINI_API_KEY` |

If the key for the selected provider is missing, image requests return `503`.
