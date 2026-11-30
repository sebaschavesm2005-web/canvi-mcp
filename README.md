# Canvi

A design editor that Claude can drive. You ask for a poster, an infographic, an Instagram post, a slide or an A4 document; Claude builds it, looks at its own result, fixes it, and exports a PNG, JPEG, SVG or PDF (vector, with selectable text). At any point you can open the design in a visual editor (drag, restyle, add things) and Claude will see your changes.

Canvi es un editor de diseño que Claude puede manejar. Le pides un afiche, una infografía, una publicación, una diapositiva o un documento A4; Claude lo arma, revisa su propio resultado, lo corrige y lo exporta a PNG, JPEG, SVG o PDF (vectorial, con texto seleccionable). Cuando quieras, abres el diseño en el editor visual para tocarlo a mano y Claude ve tus cambios.

Everything runs on your computer. No account, no API key, no dependencies to install.

## Requirements

- Node.js 22 or newer
- Google Chrome, Microsoft Edge or Chromium (used invisibly to render the designs; set `CHROME_PATH` if it is not found)
- Internet access for the fonts (Google Fonts)

## Install

### Claude Code (two commands)

```bash
claude plugin marketplace add sebaschavesm2005-web/canvi-mcp
claude plugin install canvi@canvi
```

Start a new session and type `/canvi`, for example:

```
/canvi infographic comparing two bus systems, 1080x1350, blue palette
```

### Claude Desktop, Cursor and other MCP clients

Download this repository and add the server to the client's MCP configuration:

```json
{
  "mcpServers": {
    "canvi": { "command": "node", "args": ["/full/path/to/canvi-mcp/server.mjs"] }
  }
}
```

On Windows write the path with double backslashes, for example `C:\\Users\\you\\canvi-mcp\\server.mjs`.

## What Claude can do with it

| Tool | What it does |
| --- | --- |
| `get_schema` | Element types, fonts, presets, shapes, icons, effects and templates |
| `create_design` | New design from pages and elements, a preset size or a template; returns a preview |
| `read_design` | Outline of a design (ids, positions, texts) plus a preview, including your manual changes |
| `edit_design` | Replace text, move or restyle elements, add or delete elements and pages, resize the canvas |
| `suggest_visuals` | Draws the same ideas as up to four kinds of diagram on one sheet so Claude (or you) can pick the clearest before adding it |
| `add_visual` | Napkin-style: turns a list of ideas into an editable diagram (process, list, cards, compare, timeline, cycle, hierarchy, pyramid, funnel, 2x2 matrix, key figures, Venn) in one of five sober themes |
| `search_assets` | Free assets with no API key: icons from Iconify (more than 200,000, Spanish words are translated) and about 2,100 fonts from Google Fonts and Fontsource. Icons go into a design as `{type: "graphic", icon: "lucide:microscope"}` and their SVG is stored in the design file |
| `audit_design` | Reviews a design: small text, too many words, overlaps, low contrast, placeholder text, titles that are labels, missing sources, chart colours that people with colour blindness cannot tell apart (protanopia, deuteranopia, tritanopia, simulated with Machado et al. 2009; suggests the Okabe-Ito palette), repeated layouts, gradients, decorative bars, stock phrases. Returns a score and the findings |
| `resize_design` | Magic resize: a copy in another format (story, post, A4, poster...). From landscape to portrait the page is laid out again top to bottom (columns stacked, header on top, footer at the bottom, diagrams redrawn for their new width); otherwise each block keeps its place and is scaled without distortion. Returns the review of the copy |
| `export_design` | PNG, JPEG, SVG or PDF. SVG and PDF are vector: shapes, charts, tables and icons stay vectors and text stays text (selectable and searchable in the PDF); photos are embedded. `vector: false` gives the old image-only PDF. Each PDF page has exactly the canvas size |
| `open_editor` | Opens the design in the visual editor in your browser |
| `list_designs`, `duplicate_design`, `delete_design` | Housekeeping (delete moves to a trash folder) |

Elements: shapes (16 kinds), text with effects, lines, images (an https URL, a data URL or the path of a local file), icons, tables, charts and free drawing. Text height is automatic and reported back, so Claude can detect overlaps.

Tables wrap long text, size their columns to the content (or to `colW`), right-align numeric columns and come in three styles: `grid`, `clean` and `booktabs`. Charts (column, bar, line, area, pie, donut) round their axes, print numbers with the locale's decimal separator, can `highlight` one mark while the rest turn gray, and show a label inside a donut.

The editor's Elements tab searches Iconify icons and its font picker searches the whole Google Fonts and Fontsource catalogue. The editor has a Visuals tab (type one idea per line, pick one of the suggested diagrams) and a design review, and the template gallery includes three formal 11-slide decks (`formal-inst`, `formal-tinta`, `formal-pizarra`). The plugin ships the `canvi-presentaciones` skill, a method for formal decks that do not look machine-made.

## Use it as a desktop app (no Claude needed)

`node server.mjs --app` opens the editor in its own Chrome/Edge app window, with the same designs folder, and quits when you close the window. Opening it again while it runs only adds a window.

On Windows, `powershell -ExecutionPolicy Bypass -File app/instalar-app.ps1` adds a **Canvi** shortcut with its icon to the desktop and the Start menu (it runs `app/Canvi.vbs`, so no console window shows).

## Where things live

By default in `~/Canvi`: `designs/` (one `.canvi.json` per design), `exports/`, `trash/`. Change it with the `CANVI_DIR` environment variable. The visual editor is served only on `127.0.0.1` (port 8787, or the next free one; `CANVI_PORT` changes it) and exists while the MCP server is running, that is, while Claude is open. A design file can also be opened directly in `editor/canvi.html` with the open button.

## Limits

- It is a local connector. It does not work in the claude.ai web chat, which cannot reach your computer.
- In SVG and PDF, photos (with their filters and crops) are embedded as images; everything else is vector. Text effects with blur (shadow, lift, neon) may be stored in the PDF as small images around the text; the text itself stays selectable.
- A standalone SVG links its fonts from Fontsource/Google Fonts, so it needs internet to show them; Inkscape and Illustrator use an installed font with the same name if there is one.
- `resize_design` is a starting point: check the review it returns (small text, overflow) and adjust by hand or with `edit_design`.
- Fonts come from Google Fonts and Fontsource, and icon search uses Iconify, so both need internet; offline, the editor falls back to a system font, and icons already in a design still show.

## Development

The editor is a single HTML file (`editor/canvi.html`); the server is a single file with no dependencies (`server.mjs`). Run `node server.mjs --version` to check the install, `node test/assets.test.mjs` for a smoke test of icons and fonts (needs Chrome or Edge and internet), and `node test/export.test.mjs` for SVG, vector PDF (checked with `pdftotext` when it is installed), `resize_design`, `suggest_visuals` and the colour-blind check.

The vector export works by giving the same drawing code a stand-in 2D context (`svgContext` in the editor) that writes SVG instead of pixels, so the vector output matches the screen; the PDF is that SVG printed by Chrome.

## License

MIT
