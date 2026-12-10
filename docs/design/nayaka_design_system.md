---
name: "Nayaka Design System"
description: "Calm, high-precision desktop Agent Development Environment combining quiet chrome, git worktree hierarchy, and live agent telemetry."
---

## Overview

Nayaka is an Agent Development Environment for running multiple AI coding agents (Claude Code, Codex, Antigravity CLI, OpenCode, and custom ACP agents) side by side in a single Electron window. The visual language blends dense, inbox-style sidebar navigation with calm, centered reading prose and sharp, low-contrast structural dividers.

- **Brand Personality:** Calm, precise, craftsman-grade, quiet.
- **Target Audience:** Software engineers orchestrating parallel coding agents across git worktrees.
- **Design Style:** Minimalist developer tool. Zero gradients, zero glow effects, zero glassmorphism, zero emoji. Hierarchy comes from tonal surface steps, 1px hairline borders, and disciplined typographic scale.

## Colors

Dark mode is the primary surface polarity, paired with a matching warm-stone light theme. Accent brick (`#C24A2E`) is reserved exclusively for primary actions, focus rings, active working indicators, and the diagonal band of the Nayaka tumpal mark.

- **Brick Accent (`#C24A2E`):** Primary buttons, send action, focus rings, active working pulse dot, and logo diagonal.
- **Status Semantics:** Status hues carry live agent state only—working (`#C24A2E`), done (`#6FBF8E`), blocked / needs you (`#D4AD62`), error (`#E5736B`), and idle (`#7D8391`).
- **Tonal Surfaces:** Deep navy-slate tiers (`#12151E` → `#161A24` → `#1C2233` → `#242B3F`) in dark mode; warm stone and crisp white (`#EFEAE7` → `#F7F4F2` → `#FFFFFF`) in light mode.

```yaml
colors:
  primary: "#C24A2E"
  on-primary: "#F9F6F4"
  brick: "#C24A2E"
  status-done: "#6FBF8E"
  status-blocked: "#D4AD62"
  status-error: "#E5736B"
  status-idle: "#7D8391"
  dark:
    surface: "#161A24"
    on-surface: "#F4EEEC"
    sidebar: "#12151E"
    on-sidebar: "#F4EEEC"
    panel: "#1C2233"
    on-panel: "#F4EEEC"
    raised: "#242B3F"
    on-raised: "#F4EEEC"
    secondary-text: "#A8ADB8"
    muted-text: "#7D8391"
    border: "#282E3D"
    border-strong: "#353D50"
    done-tint: "#1B2E28"
    blocked-tint: "#2C271E"
    error-tint: "#312024"
    brick-tint: "#2B1F23"
  light:
    surface: "#F7F4F2"
    on-surface: "#1F2A44"
    sidebar: "#EFEAE7"
    on-sidebar: "#1F2A44"
    panel: "#FFFFFF"
    on-panel: "#1F2A44"
    raised: "#E8E2DE"
    on-raised: "#1F2A44"
    secondary-text: "#4A5468"
    muted-text: "#687080"
    border: "#DFD9D5"
    border-strong: "#CCC4BE"
    done-tint: "#E8F4ED"
    blocked-tint: "#F7EFE0"
    error-tint: "#F9E7E5"
    brick-tint: "#F8E8E4"
```

## Typography

Three Google Fonts establish clear separation between brand voice, interface prose, and machine output: **Space Grotesk** is restricted strictly to the lowercase `nayaka` wordmark and top-level page titles; **Inter** drives all UI controls, navigation, and conversation prose; **JetBrains Mono** renders file paths, git branches, diffs, code blocks, shortcuts, and raw agent logs with `tabular-nums`.

Icons: Inline SVG

```yaml
typography:
  brand:
    fontFamily: "Space Grotesk"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: -0.4px
  headline-lg:
    fontFamily: "Space Grotesk"
    fontSize: 22px
    fontWeight: 600
    lineHeight: 28px
    letterSpacing: -0.4px
  title-sm:
    fontFamily: "Inter"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: -0.1px
  body-md:
    fontFamily: "Inter"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 22px
    letterSpacing: 0px
  body-sm:
    fontFamily: "Inter"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 19px
    letterSpacing: 0px
  label-md:
    fontFamily: "Inter"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0px
  label-sm:
    fontFamily: "Inter"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0px
  meta-xs:
    fontFamily: "Inter"
    fontSize: 11px
    fontWeight: 500
    lineHeight: 14px
    letterSpacing: 0.2px
  mono-sm:
    fontFamily: "JetBrains Mono"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 18px
    letterSpacing: 0px
  mono-xs:
    fontFamily: "JetBrains Mono"
    fontSize: 11px
    fontWeight: 400
    lineHeight: 16px
    letterSpacing: 0px
```

## Layout & Spacing

The Electron window (`1440×900`) uses a strict 4px spacing grid across three resizable columns separated by 1px hairline vertical dividers with drag handles:

1. **Left Sidebar (`264px`):** Brand mark, search (`⌘K`), language toggle (`EN`), `+ New session` (`Ctrl N`), pinned amber `Needs you` group, project → worktree → agent session tree, and bottom utility bar.
2. **Center Workspace (fluid):** Slim `48px` session header, centered conversation column (`760px` max width), and a floating card composer pinned to the bottom.
3. **Right Inspector Panel (`360px`, expandable to full screen):** Tabbed `Work`, `Changes`, and `Log` views.

```yaml
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 20px
  2xl: 24px
  3xl: 32px
```

## Elevation & Depth

Hierarchy is expressed entirely through **tonal surface layering** and **1px hairline borders** (`rgba(244, 238, 236, 0.08)` in dark mode, `#DFD9D5` in light mode). Drop shadows, neon glows, and backdrop-blur glassmorphism are explicitly forbidden. The floating composer card and inline permission cards sit one tonal step above the conversation ground (`panel` over `surface`) with a crisp 1px border.

## Shapes

Controls use an `8px` radius; inspector cards, permission cards, and code blocks use `12px`; the floating composer card uses `18px` corners; status indicators, send buttons, and context rings are full circles (`9999px`).

```yaml
rounded:
  sm: 4px
  DEFAULT: 8px
  md: 12px
  lg: 16px
  composer: 18px
  full: 9999px
```

## Motion & Micro-interaction

Interactions are crisp and immediate. Hover and focus transitions resolve in `100ms`; panel toggles and collapsible thinking blocks settle in `180ms`. Only the active `working` brick status dot pulses gently (`opacity` cycle); nothing else loops or animates layout geometry.

```yaml
motion:
  state-change:
    duration: 100ms
    delay: 0ms
    timingFunction: ease-out
  panel-slide:
    duration: 180ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
```

## Voice & Content Strategy

- **Tone:** Direct, calm, technical, free of marketing fluff or conversational filler.
- **Capitalisation:** Sentence case across all buttons, headers, tabs, and menu items.
- **Terminology:** Always use *session*, *worktree*, *agent*, *permission*, and *changes* consistently.
- **Action Labels:** Specific verb phrases (`Allow once`, `Always allow`, `Deny`, `Merge into main`, `Discard`, `Revert to before this message`).
- **Numbers & Timestamps:** Monospace `tabular-nums` for line diffs (`+42 −11`), relative times (`now`, `5m`, `2h`), and daily cost (`$1.42 today`).

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Card** → `@components/card.html` — `card-elevated`, `card-action`, `card-interactive`, `card-interactive-2`
- **Chip** → `@components/chip.html` — `chip-action`, `chip-input`, `chip-with-icon`
- **Tabs** → `@components/tabs.html` — `tabs-horizontal`, `tabs-with-icon`
