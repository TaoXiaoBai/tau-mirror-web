# Theming

[简体中文](./theming.zh-CN.md)

The colors and fonts of the UI come from CSS custom properties (*tokens*). All tokens live in one file, [`public/themes.css`](../public/themes.css):

- a **shared block** (`:root`) for what does not change between themes: fonts, chat text size, radii, motion, layout widths;
- one **complete block per theme** (`:root[data-theme="…"]`) with every color token.

`public/theme-boot.js` puts the chosen theme on `<html>` before the first paint and sets two attributes: `data-theme` (the built-in theme in effect) and `data-scheme` (`light` or `dark`).

## Custom themes

**Settings → Appearance → New theme** creates a theme from a built-in one. You set a few seed colors, the text size and fonts; Tau derives the related tokens (hover fills, borders, readable accent text, text color on your bubbles) and previews the result on the whole page while you edit. Themes are stored in this browser (`localStorage`, key `tau-custom-themes`) and can be exported and imported as JSON.

A custom theme is its base theme plus overrides set on `<html>`, so anything it does not mention keeps the base theme's value.

### Theme file

```json
{
  "tau-theme": 1,
  "name": "Sea salt",
  "base": "terracotta",
  "seeds": { "background": "#f3f7f8", "accent": "#1f7a8c", "userBubble": "#ffd166" },
  "options": { "fontSize": 17, "fontMono": "\"Cascadia Code\", Consolas, monospace" },
  "overrides": { "--border": "rgba(0, 0, 0, 0.12)", "--radius": "12px" }
}
```

| Field | Meaning |
|---|---|
| `base` | `night`, `dawn`, `midnight`, `clean`, `terracotta` or `sage`. Decides light/dark. |
| `seeds` | Hex colors: `background`, `sidebar`, `text`, `accent`, `userBubble`, `tool`, `thinking`. All optional. |
| `options` | `fontSize` (13–20, chat text in px), `fontSans`, `fontMono` (CSS font lists). |
| `overrides` | Any token from the tables below, set by hand. Applied last, so it wins over derived values. |

Values are assigned with `style.setProperty` and never concatenated into CSS. Values containing `url(`, `;`, braces, `@` or `<` are dropped on import.

## Token reference

### Shared

| Token | Used for |
|---|---|
| `--font-sans`, `--font-mono` | Interface font, code font |
| `--chat-font-size`, `--chat-line-height` | Conversation text; headings scale from the size |
| `--radius-xs` … `--radius-lg`, `--radius-pill` | Corner radii |
| `--ease`, `--spring`, `--duration`, `--tau-motion-*` | Transitions |
| `--tau-reading-width`, `--tau-composer-width`, `--sidebar-width`, … | Layout widths |

### Per theme

| Token | Used for |
|---|---|
| `--bg-solid`, `--tau-chat` | Page and conversation background |
| `--tau-sidebar`, `--sidebar-bg-mobile` | Sidebar |
| `--header-bg`, `--bg-frosted`, `--bg-glass`, `--bg-glass-strong` | Bars and translucent panels |
| `--bg-glass-hover`, `--bg-glass-active`, `--tau-surface`, `--tau-surface-hover`, `--tau-surface-strong` | Hover and selected fills, cards, the settings panel |
| `--text-primary`, `--text-secondary`, `--text-dim`, `--text-ghost`, `--header-pill-text` | Text, from strongest to faintest |
| `--accent`, `--accent-text`, `--accent-subtle`, `--accent-glow`, `--on-accent` | Accent fill, accent-colored text, tints, and text on an accent fill |
| `--user-bubble`, `--user-bubble-text`, `--user-bubble-border` | Your messages |
| `--tool-accent`, `--tool-accent-text`, `--tool-bg` | Tool call cards |
| `--thinking-accent`, `--thinking-accent-text`, `--thinking-bg` | Thinking blocks |
| `--success`, `--warning`, `--error` | Status |
| `--border`, `--border-hover`, `--border-bright`, `--tau-divider` | Hairlines, from faintest to strongest |
| `--shadow-sm`, `--shadow-md`, `--shadow-lg`, `--shadow-inset`, `--tau-soft-shadow` | Elevation |
| `--hl-keyword`, `--hl-string`, `--hl-number`, `--hl-comment`, `--hl-function`, `--hl-type`, `--hl-attr`, `--hl-meta`, `--hl-add-bg`, `--hl-del-bg` | Code highlighting and diffs |

## Rules for component styles

- Use tokens for color and font. No hex or `rgba()` literals for anything a theme should control.
- Never name a theme in a selector. When light and dark must differ, use `:root[data-scheme="light"]` or `:root[data-scheme="dark"]`.
- Text on an accent fill uses `--on-accent`, not `#fff`.

`npm test` checks that every theme defines the same tokens and that no stylesheet names a theme.

## Adding a built-in theme

1. Add a complete `:root[data-theme="name"]` block to `public/themes.css` (copy the closest theme and change values).
2. Add the entry to `themes` in `public/themes.js` (name, `dark`, four preview colors).
3. Add the id to `DARK` or `LIGHT` in `public/theme-boot.js`.

## Not tokenized yet

- About half of the `border-radius` declarations still use literal pixel values, so changing `--radius-*` restyles only part of the UI.
- Spacing and font sizes outside the conversation are literals.
- Around 66 color literals remain in the component stylesheets, mostly shadows and dark overlay scrims that are the same in every theme.
