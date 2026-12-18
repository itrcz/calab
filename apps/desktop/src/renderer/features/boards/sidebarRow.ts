/**
 * Row geometry of the boards column (ADR-0180), one for every row kind (my tasks, saved search,
 * folder, favourite, board, hidden, group headers): 36 px, 12 px left inset + 18 px icon + 8 px
 * gap, and the same 12 px right inset — the trailing cell (count badge, plain count, ⋯) ends 12 px
 * from the row's edge whatever its width, so a «99+» pill on the highlighted plate leaves the
 * same air on the right as the icon on the left. The phone keeps its own 56 px rows with an
 * always-visible 44 px ⋯.
 *
 * Hierarchy (CBF-335): a section label (GroupHeader) and the items of its section share the rows'
 * inset, as in the chat sidebar; an item inside a folder of the section is indented by one step,
 * `--space-4` (16 px) on the desktop and the phone alike — the only nesting level the column has.
 */
export const BOARD_ROW = 'h-9 pl-3 pr-3 mobile:h-14 mobile:pl-3 mobile:pr-1.5';
export const NESTED_ROW = 'h-9 pl-[calc(var(--space-3)+var(--space-4))] pr-3 mobile:h-14 mobile:pl-[calc(var(--space-3)+var(--space-4))] mobile:pr-1.5';
/** The icon slot of an item row (a board's emoji, a project's status, a folder): 18 px; a 40 px disc on the phone. */
export const ICON_SLOT = 'grid w-[18px] shrink-0 place-items-center mobile:size-10 mobile:rounded-full mobile:bg-[var(--color-fill)]';
/**
 * The trailing area of a board row, sized by what it shows at rest (CBF-335): the 24 px resting star
 * with the count cell after it (the star then rests in the toggle's slot), or the count cell alone,
 * or nothing — then the name runs to the row's inset. Nothing moves on hover: the hover controls
 * are absolute and the name's end fades under them (HOVER_FADE).
 */
export const ROW_TRAIL = 'flex shrink-0 items-center justify-end';
/**
 * The name's end under the hover controls of a board row (CBF-335): while the row is hovered,
 * keyboard-focused or has its menu open, the row's button (it ends at the 12 px inset) fades out
 * its last 52 px — the star toggle (40–64 px from the row's edge) and the ⋯ (6–30 px) stand there —
 * with a 16 px ramp, so a long name never runs under them and no width changes. Desktop only.
 */
export const HOVER_FADE =
  'group-hover/board:[mask-image:linear-gradient(to_left,transparent_52px,#000_68px)] group-has-[:focus-visible]/board:[mask-image:linear-gradient(to_left,transparent_52px,#000_68px)] group-has-[[data-state=open]]/board:[mask-image:linear-gradient(to_left,transparent_52px,#000_68px)] mobile:[mask-image:none]!';
/**
 * The star cell of a board row (CBF-256, CBF-307): 24 px, right before the count cell (12 + 28 =
 * 40 px from the row's edge). In the flow: a wide count pushes it left instead of running under
 * the resting star (CBF-307). The resting star of a favourite and the hover toggle both sit in it.
 * The phone keeps a 16 px star before the count (no hover there, CBF-265).
 */
export const STAR_CELL = 'grid w-6 shrink-0 place-items-center mobile:size-4 mobile:mr-1.5';
/**
 * The star toggle of a board row (CBF-256): shown on hover or keyboard focus only, never at rest, also
 * for a favourite (favourites are listed in «Избранное»). 24 px, in the star cell (40 px from the
 * row's edge) — the slot the resting mark occupies (CBF-265), so the star does not move between rest
 * and hover; it replaces the count like the ⋯ does. Opacity only, no layout.
 */
export const STAR_TOGGLE = 'absolute right-10 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-[var(--radius-icon)] transition-opacity motion-reduce:transition-none mobile:hidden';
/**
 * The trailing cell of every row of the column: at least 28 px, its content right-aligned on the
 * row's 12 px inset (the ⋯ buttons are squares with an even 6 px inset on top, bottom and right). The phone keeps a 44 px
 * centred cell.
 */
export const TRAIL_CELL = 'inline-flex h-6 min-w-7 shrink-0 items-center justify-end mobile:h-auto mobile:min-w-11 mobile:justify-center';
/** A plain "how many" in the trailing cell (docs/08: a total is grey text, never a badge). */
export const TRAIL_COUNT = 'text-caption font-medium tabular-nums text-muted';
/** Hover actions of a row hide its resting marks (visibility, so nothing reflows). */
export const REST = 'group-hover/board:invisible group-has-[:focus-visible]/board:invisible group-has-[[data-state=open]]/board:invisible';
export const ACT =
  'opacity-0 hover:bg-hover focus-visible:bg-hover focus-visible:opacity-100 group-hover/board:opacity-100 group-has-[:focus-visible]/board:opacity-100 group-has-[[data-state=open]]/board:opacity-100';
/**
 * Keyboard focus in the column (CBF-255) is the hover plate, not the app's outer ring: the ring
 * sat 2 px outside the rounded row, and a mouse click followed by any key (dictation, a shortcut)
 * lit it on the clicked row. `NO_RING` on the column drops the ring for everything in it; a row
 * takes its hover plate while something in it has keyboard focus (`ROW_FOCUS`, not on the
 * highlighted row — it keeps its own plate), a small button its own hover plate (`focus-visible:bg-hover`).
 * A group header has no plate on hover, so none on focus either: its label brightens, as on hover
 * (a plate there took the header's top padding and the ⋯'s own plate sat inside it).
 * Neither changes a size: nothing moves.
 */
export const NO_RING = '[&_:focus-visible]:outline-none';
export const ROW_FOCUS = 'has-[:focus-visible]:bg-row-hover';
/** The ⋯ of a row: 24 px, 6 px from the top, bottom and right of the row (even inset around the hover plate). */
export const ROW_MORE =
  'absolute right-1.5 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-[var(--radius-icon)] text-muted hover:text-fg data-[state=open]:opacity-100 mobile:static mobile:size-11 mobile:translate-y-0 mobile:opacity-100';
/** A drop into a folder or onto «Избранное»: the accent tint of drop targets. */
export const DROP_INTO = 'bg-[color-mix(in_srgb,var(--color-accent)_16%,transparent)] shadow-[inset_0_0_0_1px_var(--color-accent)]';
