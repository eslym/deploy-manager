## 1. Design principles

- **Function first** — prioritize operational information and frequently used actions.
- **Calm interface** — avoid unnecessary visual noise, gradients and decorative elements.
- **Progressive disclosure** — show essential information upfront and reveal advanced controls when needed.
- **Semantic colors** — use color to communicate state and available actions.
- **Consistent hierarchy** — maintain predictable navigation, spacing and component behavior across screens.

## 2. Color palette

A neutral foundation with forest green as the primary accent.

| Color | Hex | Usage |
|---|---|---|
| Forest green | `#12664F` | Primary actions, active navigation |
| Charcoal | `#19211F` | Primary text |
| Slate gray | `#66716F` | Secondary text |
| Cloud white | `#F7F8F9` | Page background |
| White | `#FFFFFF` | Cards and dialogs |
| Soft gray | `#E0E5E4` | Borders and dividers |
| Emerald | `#127454` | Successful deployments |
| Amber | `#986016` | Paused states and warnings |
| Red | `#BB3B38` | Failures and destructive actions |

Dark mode uses slightly green-tinted charcoal surfaces, preserving the same visual hierarchy.

## 3. Typography

**Inter** for interface elements, with monospace typography for technical information.

| Element | Size | Weight |
|---|---:|---:|
| Page heading | 32px | 700 |
| Section heading | 19px | 700 |
| Project title | 18px | 700 |
| Body text | 16px | 400 |
| Buttons and labels | 14px | 500 |
| Metadata | 13px | 400 |
| Commit hashes and paths | 13px | Monospace |

Headings use slightly tighter letter spacing for a compact, contemporary appearance.

## 4. Component styling

| Component | Treatment |
|---|---|
| Cards | 14px radius, subtle border, minimal shadow |
| Dialogs | 16px radius, blurred backdrop |
| Buttons | 9px radius, 40px height |
| Inputs | 9px radius, subtle border |
| Status badges | Rounded pills with tinted backgrounds |
| Icons | Lucide, 16–20px, thin consistent strokes |
| Project avatars | Pastel backgrounds with geometric symbols |
| Code elements | Monospace with subtle neutral backgrounds |

**Borders provide most of the visual separation.** Shadows are reserved for subtle elevation and floating elements.

## 5. Layout and spacing

- Horizontal top navigation.
- Centered content with a maximum width of 1184px.
- Responsive three-column, two-column and single-column grids.
- 20px between cards.
- 18–24px internal padding.
- Primary actions aligned to the right of page headings.
- Secondary actions grouped into contextual menus.

## 6. Interaction language

- Immediate visual feedback on hover.
- Short, subtle transitions.
- Confirmation dialogs for consequential operations.
- Toast notifications for completed actions.
- Consistent status badges throughout the application.
- Technical details and logs available on demand.
- Both light and dark themes.

## 7. What to avoid

- Glassmorphism and excessive transparency.
- Bright gradients and neon accents.
- Oversized headings and excessive whitespace.
- Deeply nested cards.
- Decorative charts without operational value.
- Excessive rounded containers.
- Unnecessary instructional text.
- Animations that delay user interaction.
