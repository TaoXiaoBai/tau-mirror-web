# 主题

[English](./theming.md)

界面的颜色和字体来自 CSS 自定义属性（下面叫"样式变量"）。所有变量集中在一个文件里：[`public/themes.css`](../public/themes.css)。

- **共享块**（`:root`）：不随主题变化的部分，包括字体、对话字号、圆角、动效、布局宽度；
- **每个主题一个完整的块**（`:root[data-theme="…"]`）：包含全部颜色变量。

`public/theme-boot.js` 会在首次绘制之前把选中的主题应用到 `<html>` 上，并设置两个属性：`data-theme`（当前生效的内置主题）和 `data-scheme`（`light` 或 `dark`）。

## 自定义主题

**设置 → 外观 → 新建主题** 会以某个内置主题为基础创建新主题。你只需要设置几个基础颜色、字号和字体，Tau 会推导出相关的变量（悬停底色、边框、可读的强调色文字、你的消息气泡上的文字颜色），并且在编辑时实时预览到整个页面。主题保存在当前浏览器里（`localStorage`，键名 `tau-custom-themes`），可以导出、导入 JSON 文件。

自定义主题 = 基础主题 + 设置在 `<html>` 上的覆盖值，所以没有提到的部分都沿用基础主题。

### 主题文件

```json
{
  "tau-theme": 1,
  "name": "海盐",
  "base": "terracotta",
  "seeds": { "background": "#f3f7f8", "accent": "#1f7a8c", "userBubble": "#ffd166" },
  "options": { "fontSize": 17, "fontMono": "\"Cascadia Code\", Consolas, monospace" },
  "overrides": { "--border": "rgba(0, 0, 0, 0.12)", "--radius": "12px" }
}
```

| 字段 | 含义 |
|---|---|
| `base` | `night`、`dawn`、`midnight`、`clean`、`terracotta` 或 `sage`，决定明暗。 |
| `seeds` | 十六进制颜色：`background`、`sidebar`、`text`、`accent`、`userBubble`、`tool`、`thinking`，都可以省略。 |
| `options` | `fontSize`（13–20，对话文字的像素大小）、`fontSans`、`fontMono`（CSS 字体列表）。 |
| `overrides` | 手动设置下面表格里的任意变量。最后应用，优先于推导出来的值。 |

变量值通过 `style.setProperty` 赋值，不会拼接进 CSS。导入时，包含 `url(`、`;`、花括号、`@` 或 `<` 的值会被丢弃。

## 变量一览

### 共享

| 变量 | 用途 |
|---|---|
| `--font-sans`、`--font-mono` | 界面字体、代码字体 |
| `--chat-font-size`、`--chat-line-height` | 对话文字；标题按字号等比缩放 |
| `--radius-xs` … `--radius-lg`、`--radius-pill` | 圆角 |
| `--ease`、`--spring`、`--duration`、`--tau-motion-*` | 过渡动效 |
| `--tau-reading-width`、`--tau-composer-width`、`--sidebar-width` 等 | 布局宽度 |

### 每个主题

| 变量 | 用途 |
|---|---|
| `--bg-solid`、`--tau-chat` | 页面和对话区背景 |
| `--tau-sidebar`、`--sidebar-bg-mobile` | 侧边栏 |
| `--header-bg`、`--bg-frosted`、`--bg-glass`、`--bg-glass-strong` | 顶栏和半透明面板 |
| `--bg-glass-hover`、`--bg-glass-active`、`--tau-surface`、`--tau-surface-hover`、`--tau-surface-strong` | 悬停和选中底色、卡片、设置面板 |
| `--text-primary`、`--text-secondary`、`--text-dim`、`--text-ghost`、`--header-pill-text` | 文字，从最深到最浅 |
| `--accent`、`--accent-text`、`--accent-subtle`、`--accent-glow`、`--on-accent` | 强调色填充、强调色文字、浅色底、强调色填充上的文字 |
| `--user-bubble`、`--user-bubble-text`、`--user-bubble-border` | 你的消息 |
| `--tool-accent`、`--tool-accent-text`、`--tool-bg` | 工具调用卡片 |
| `--thinking-accent`、`--thinking-accent-text`、`--thinking-bg` | 思考过程 |
| `--success`、`--warning`、`--error` | 状态 |
| `--border`、`--border-hover`、`--border-bright`、`--tau-divider` | 分隔线，从最浅到最深 |
| `--shadow-sm`、`--shadow-md`、`--shadow-lg`、`--shadow-inset`、`--tau-soft-shadow` | 阴影层次 |
| `--hl-keyword`、`--hl-string`、`--hl-number`、`--hl-comment`、`--hl-function`、`--hl-type`、`--hl-attr`、`--hl-meta`、`--hl-add-bg`、`--hl-del-bg` | 代码高亮和 diff |

## 组件样式的规则

- 颜色和字体一律使用变量。凡是应该由主题控制的地方，不写十六进制或 `rgba()` 字面值。
- 选择器里不出现主题名。明暗需要区分时，用 `:root[data-scheme="light"]` 或 `:root[data-scheme="dark"]`。
- 强调色填充上的文字用 `--on-accent`，不要写 `#fff`。

`npm test` 会检查每个主题定义的变量是否一致，以及样式表里有没有出现主题名。

## 新增内置主题

1. 在 `public/themes.css` 里加一个完整的 `:root[data-theme="名字"]` 块（复制最接近的主题再改值）。
2. 在 `public/themes.js` 的 `themes` 里加一项（名称、`dark`、四个预览色）。
3. 在 `public/theme-boot.js` 的 `DARK` 或 `LIGHT` 里加上这个 id。

## 还没有变量化的部分

- 大约一半的 `border-radius` 仍然是写死的像素值，所以修改 `--radius-*` 只会影响一部分界面。
- 间距和对话区以外的字号还是字面值。
- 组件样式表里还剩大约 66 处颜色字面值，主要是各主题通用的阴影和深色遮罩。
