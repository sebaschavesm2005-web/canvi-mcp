---
description: Design anything with Canvi (poster, infographic, social post, slide, A4 document)
argument-hint: <what to design, or the id of a design to edit>
---

Use the Canvi connector (the `canvi` MCP server, tools `get_schema`, `create_design`, `suggest_visuals`, `add_visual`, `audit_design`, `read_design`, `edit_design`, `resize_design`, `export_design`, `open_editor`, `list_designs`, `search_assets`, `brand_kit`) to do this: $ARGUMENTS

If no request was given, call `list_designs` and ask what to design or which existing design to continue.

Workflow:
1. New design: call `get_schema` once, then `create_design` with real content. Use the exact texts the person gave you, never paraphrase numbers or names. Give elements readable ids such as "title" or "chart" so later edits are precise. For slides, start from the templates `formal-inst`, `formal-tinta` or `formal-pizarra` and follow the `canvi-presentaciones` skill (one conclusion per slide, a different layout on neighbouring slides, a source under every chart or table).
2. Schemes, processes, cycles, timelines, comparisons, key figures, pyramids, 2x2 matrices and Venn diagrams: use `add_visual` with the ideas as "Title: detail" instead of placing boxes by hand. When the right kind is not obvious, call `suggest_visuals` first, look at the sheet and pick the clearest.
3. Look at the preview image that comes back. Check for overlapping boxes (the reply lists the measured height of every text box), text that is too small to read, and unbalanced spacing. Fix problems with `edit_design`.
4. Before delivering, loop: call `audit_design`, note the score, fix the errors and warnings, run it again, up to three rounds. Report the score before and after.
5. Existing design: call `read_design` first, because the person may have changed it by hand in the editor. Then edit.
6. When it looks right, offer `open_editor` so they can adjust it by hand, and `export_design` when they want a file: pdf (vector, selectable text) for documents and slides, pptx when a teacher asks for PowerPoint (texts stay editable), svg to keep editing in Inkscape, Illustrator or Figma, png or jpeg for social networks.
7. Same design in another format (slide to story, post or A4): `resize_design`, then fix what its review lists.

Images: `src` accepts an https URL, a data: URL or the path of a local png/jpg/webp/gif/svg file (all are embedded in the design). Openly licensed photos: `search_assets` kind=photos, keep their `credit` and show it in the design. Equations: `{type:"math", tex}`. Brand kits: `brand_kit`, applied by `create_design`.

Answer in the language the person writes in.
