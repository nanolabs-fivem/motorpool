# Motorpool: design

This file is the reference for values and rules.

## Direction

A quiet tool that sits beside an editor all day: neutral near-black, off-white text, one inset panel for the work and a plain list beside it. The console gets the space.

**The one idea: one row when it needs you.** A healthy server shows a title, a row of actions and its console. A coloured row appears under the actions only when there is something to act on.

- **Green, amber, red and blue mean state. They are never decoration.**
- The main button is off-white, never coloured. One per view at most.
- No gradients, glows, metrics or decorative icons. The panel and dialogs are the only boxes, apart from page notices and the worktree picker.
- Only dialogs, menus, tooltips, toasts and "Jump to latest" float, so only they have a shadow.

## Logo

"Two bays": two parking bays seen from above, one open and one half full, reading as a lowercase m.
**It is one colour and never uses a state colour.**

| File | What it is |
|---|---|
| `resources/icon/<size>.svg` | App icon on its tile, drawn for 16, 20, 24, 32, 40, 48, 64 and 256 |
| `resources/tray/<size>.svg` | Bare mark, `#000` on transparent, for 16, 20, 24 and 32 |
| `resources/icon.ico`, `icon.png` | Generated: the window, taskbar and installer icon |
| `resources/tray-on-dark.ico`, `tray-on-light.ico` | Generated: the mark in `#FFFFFF` and `#1A1A1A` |

Each size is drawn separately so its edges land on whole pixels; never scale one to make another.
Regenerate the four generated files with `pnpm exec electron scripts/make-icon.cjs`.

The tray follows the Windows system theme, which sets the taskbar's colour, not the app's theme.
In the title strip the 16px mark is inline SVG in `currentColor`, 16px from the left and 10px before "Motorpool", so the name lines up with "New server" below. It is hidden from screen readers.

## Tokens

The values live at the top of `src/renderer/src/styles.css`:

```css
:root {
  color-scheme: dark;

  /* Surfaces */
  --chrome: #0E0F10;
  --panel: #151617;
  --raise: #1D1F21;
  --row-hover: #1A1C1E;
  --select: #212326;
  --fill: #222426;
  --fill-2: #2A2D30;
  --fill-3: #363A3E;
  --scrim: #08090AB3;

  /* Lines */
  --line: #25272A;
  --edge: #696D74;
  --ring: #FFFFFF24;
  --rim: #FFFFFF12;
  --rim-raise: #FFFFFF1F;

  /* Text */
  --text: #ECEDEE;
  --text-2: #B2B5BB;
  --text-3: #8E9197;
  --off: #777B82;
  --icon-off: #5C6066;
  --ink: #111213;

  /* State */
  --run: #4CC38A;
  --wait: #E5A83B;
  --fault: #F4786D;
  --ext: #74ACF2;
  --fault-hover: #FF8F85;
  --primary-hover: #FFFFFF;

  /* Tinted rows */
  --crash: #2B1817;
  --crash-hover: #351D1B;
  --crash-select: #40221F;
  --crash-ring: #FFFFFF3D;
  --wait-row: #2A2112;
  --ext-row: #16202C;

  /* Console ANSI */
  --ansi-black: #8E9197;
  --ansi-red: #F4786D;
  --ansi-green: #4CC38A;
  --ansi-yellow: #E5A83B;
  --ansi-blue: #74ACF2;
  --ansi-magenta: #C9A0DC;
  --ansi-cyan: #7CC0C4;
  --ansi-white: #ECEDEE;

  /* Type */
  --font: 'Geist Variable', 'Segoe UI Variable Text', 'Segoe UI', sans-serif;
  --mono: 'Geist Mono Variable', Consolas, monospace;

  /* Space */
  --s1: 4px; --s2: 8px; --s3: 12px; --s4: 16px; --s5: 20px; --s6: 24px;

  /* Shape */
  --r-control: 6px;
  --r-block: 8px;
  --r-panel: 10px;
  --r-dialog: 12px;
  --shadow-button: 0 1px 2px #0005;
  --shadow-tip: 0 6px 16px #0008;
  --shadow-menu: 0 12px 28px #0009;
  --shadow-dialog: 0 24px 64px #000A;

  /* Fixed sizes */
  --titlebar: 40px;
  --window-buttons: 140px;
  --sidebar: 272px;
  --bar: 48px;
  --control: 30px;
  --console-line: 200ch;
  --notice-width: 1000px;
}
```

Fonts are Geist and Geist Mono, both OFL-1.1, bundled from npm (`@fontsource-variable/geist`, `@fontsource-variable/geist-mono`) so the app works offline.
In Geist, l and I look nearly the same, so **ports, builds, PIDs, paths, branches, file names, key endings and commands always use the mono font**. A native `<select>` can't mix fonts inside one option, so its options stay in the sans font.

Icons: Lucide (`lucide-react`, ISC), 16px, stroke 1.75, `currentColor`. 14px inside tools and fields.

### Contrast

Lowest WCAG 2 ratio on the surfaces where each colour may be used:

| Token | Lowest | On | Needs |
|---|---|---|---|
| `--text` (also the focus ring) | 11.8 | `--fill-2` | 4.5 |
| `--text-2` | 6.7 | `--fill-2` | 4.5 |
| `--text-3` | 4.53 | `--crash-select` | 4.5 |
| `--run` / `--wait` | 6.2 / 6.6 | `--fill-2` | 4.5 |
| `--fault` / `--ext` | 5.1 / 5.9 | `--fill-2` | 4.5 |
| `--edge` | 3.18 | `--raise` | 3 |
| `--off` | 3.7 | `--select` | 3 |
| `--ink` on off-white, run, wait, fault, ext | 16.0, 8.5, 8.9, 6.9, 8.0 | | 4.5 |

- `--text-3` on `--fill-2` is 4.38 and fails. Use `--text-2` there.
- Don't put an input on `--fill-2` or a crash row, where `--edge` is too faint.
- `--line`, `--ring` and `--rim` are below 3:1 and are never the only signal. Selection also changes the fill and the weight, and sets `aria-current`.

## Type scale

| Use | Size / line | Weight |
|---|---|---|
| First-run title | 20/28 | 600 |
| Dialog title | 16/24 | 600 |
| Server or page name, and the state word, in the title strip | 15/20 | 600 |
| Section heading | 14/20 | 600 |
| First-run paragraph | 14/22 | 400 |
| Body, inputs, labels, detail in the title strip | 13/20 | 400 |
| Buttons, selected tab | 13/20 | 500, destructive 600 |
| Name in the list | 13/18 | 500, selected 600 |
| Second line in the list, hints, group headings, facts, tooltips | 12/16 | 400 |
| Console, command line | 12.5/21 mono | 400, typed commands 600 |
| Ports, paths, builds, branches | 12/18 mono | 400 |

Nothing is smaller than 12px. Sentence case everywhere. Titles use -0.01em tracking.

## Layout

- **Title strip**, 40px, on `--chrome`. The left 272px holds "Motorpool". Then the mark at 20px, the name, the state word in its colour and the detail; or the page name. It holds no controls, so all of it drags. The last 140px stay empty for the native window buttons.
- **Sidebar**, 272px: New server, Add existing folder, the list, then an update prompt, a running job, Artifacts and Settings at the bottom. The list scrolls between them, with a divider above Artifacts when it overflows. It stays on every page.
- **Panel**: `--panel`, 1px `--line`, radius 10px, 8px from the window's right and bottom edges.
- **Selected server, top to bottom**: bar 48px (tabs left, actions right), notice rows if needed, console, command line and console tools 44px, facts 32px. A worktree server has a second facts line with Branch and Worktree of.
- **Forms**: a centred column, 600px (settings 640px), labels 128px or 148px, rows 12 to 14px apart, a hairline between groups. A fixed 52px footer: consequence left, buttons right, main button last.
- **Narrow**: the minimum window is 960x600. Every labelled action still fits, so nothing collapses. Below 1120px, Used by in the Artifacts table moves to a second line under its build.
- **Wide**: header actions and console tools stay at the panel's right edge, and the command field fills the space. Console backgrounds use the full width, but text wraps at 200 characters. Forms stay centred. Notice text and its buttons share 1000px from the left. The Artifacts tables stop at 1200px from the left, so a build and its button read as one row.
- **Long text**: names and state lines end in an ellipsis with the full text in a title. In the title strip the name shrinks first, never the state word. Folder paths shorten in the middle. Notices and console lines wrap and are never cut.

## State rules

Every state has a shape, a word and a colour. The marks are in `Mark` (`ui.tsx`); the words come from `describe` (`format.ts`).

| State | Mark | Title strip | Notice row | Buttons |
|---|---|---|---|---|
| `stopped` | grey ring | Stopped, last run | none | Start (main) |
| `stopped`, port taken | grey ring | same | amber, see "Port conflict" | in the notice: Stop it and start this |
| `stopped` + `problems` | grey ring | same | amber, the first problem in full | Start, unavailable |
| `starting` | amber arc with a dot, turns | Starting, 4 s | none; after 60 s amber, "It is not answering yet. The console may say why." | Stop |
| `running`, `game` true or null | green disc, play | Running, time, "Game server is up" when known | none | Restart, Stop |
| `running`, `game` false | green ring, lower half filled | Game server is down | plain, says to use its panel | Open panel (main), Restart, Force stop |
| `stopping` | amber ring, square | Stopping, when it will be forced | none | none |
| `external` | blue square, arrow | Running outside Motorpool | none | Restart here, Force stop |
| `external`, `game` false | blue square ring, lower half filled | Game server is down | plain | Open panel (main), Restart here, Force stop |
| `unknown` | dashed blue ring, ? | Might be running | blue, names the PIDs and says what to do | none |
| `crashed` | red octagon, ! | Crashed at 09:52 | red, the reason | Start again (main) |

- "Stopped" is `--text-2`. "Game server is down" is `--text`, because green would say the opposite.
- Programs, and anything started outside, always say **Force stop**, because they can't be asked to stop.
- Open panel appears for any running server that has a panel. It is the main button only when the game is down.
- With no known reason, a crash says "It stopped without giving a reason."
- Other errors for a server use a red row with Dismiss, under the state's own row.
- Times count up once a second for the first minute, then once a minute. Announce state changes, not ticks, through `role="status"`.

### Port conflict

The amber notice says which server will be stopped, by its full name: "Can't start yet. X is using its port, 30120. X will be stopped if you go on." The button beside it reads "Stop it and start this" and is described by that text. Start leaves the bar. A crashed server shows this under the crash notice, in place of Start again.

### First start of a cloned server

When `trusted` is false, pressing Start anywhere selects the server and shows an amber notice with Open in editor and Trust and start (main, focused). "Trust and start" calls `servers.trust`, then `servers.start`. Start leaves the bar while the notice is open. Leaving it alone changes nothing, and it never comes back for that server.

## Components

**List row.** 46px, or 64px for a worktree (third line: branch or "detached", then "of" and the parent). Mark, name and second line, port, action. Groups follow `client`, A to Z, with "No client" last. Rows never move when their state changes, and are 2px apart.

Crashed and selected use separate signals, so both can show: crashed is a red fill, selected is a ring and a 600-weight name. Keyboard focus is a 2px inset `--text` outline on either.

**Row action.** Start or Stop, always visible in its own slot at the right edge, never over the port. Its name includes the server ("Stop Harbour Heist"). Blocked, it is `aria-disabled` and its tooltip gives the reason. Right arrow moves from the row to it, Left goes back.

**Buttons.** 30px, `--fill` with a faint rim.
- Main: off-white with `--ink`. One per view at most.
- Tool: no fill, for console tools and icon buttons.
- Link: text only, in tables and lists.
- Destructive: `--fault`, only as the last button of a dialog that lists what will be deleted.
- Unavailable: no fill, `--line` edge, `aria-disabled` so it can still be focused, with the reason in a tooltip and nearby.

**Icon buttons.** Open folder, Open in editor, Connect in game and "…" in the bar. Each has an accessible name and a tooltip.

**"…" menu.** Open folder, Open in editor, Connect in game, a divider, Tear down. An unavailable item stays, with its reason under it, and can be focused. Arrows, Home and End move, Enter runs, Escape closes and returns focus.

**Tooltips.** After 400ms on pointer over, at once on keyboard focus, with the shortcut after the name. Escape hides them.

**Console.** Times in `--text-3`. The gutter carries the kind: `!` for errors, on `--crash`; `>` for typed lines; Motorpool's own lines are `--text-2` and start with "Motorpool:". Follows new output until you scroll up, then shows "Jump to latest"; a notice row changing its height doesn't stop that. Lines wrap. Virtualise it and cap the buffer. Don't announce every line to screen readers.

**Command line row.** The field, then Find, Errors only and Copy all. Find opens in place as a 280px field with the count and a close button. For `program` launches the field is replaced by "fxManager doesn't read commands typed here. Use the console in its panel.", with the program's name; it wraps to two lines and is never cut. When stopped the field says "Start it to type commands".

**Inputs.** 32px, `--chrome`, `--edge`. Focus is a `--text` edge and ring. Errors go under the field with an icon and offer the fix when there is one; a warning keeps the normal edge. Check when leaving a field and on submit, not on each key. Labels are always visible.

**Notices in a page.** Icon in the state colour, title, text, one action. In forms and dialogs, a warning is a `--wait-row` block with a triangle.

**New server.** Source is a radio group in one row, with a sentence under it for the picked source; only the fields under it change.
- Copy: a note under "Copy from" says what is copied. For a `program` source: "Only the server data is copied, not fxManager. The copy runs FXServer directly." Copying needs a stopped source; if it isn't, say so there and disable Create.
- Database: None / New empty database / Copy of X's database. The third appears only for Copy.
- The Folder field shows the parent path dimmed before the name. The path shortens in the middle and gives up its space to the name, down to nothing for a very long one.
- Folder follows Name until it is edited. Port starts at `servers.suggestPort`.
- With an existing worktree the Folder field is labelled "Database name", with the hint "The worktree's folder stays where it is."

**Git worktree.** A fifth source. "Worktree of" lists servers with a known data folder that aren't worktrees; Copy a server lists the same ones.
- "Use an existing worktree" is the default when one can be used. Each shows its branch and full path; unusable ones are disabled with the reason in amber.
- "Make a new one": a new branch (name and where it starts) or an existing one that isn't checked out.
- Name and Folder follow the last part of the branch. Build follows the parent. The key stays the parent's unless one is picked. Database starts on the copy. Anything the user changed stays.
- "Bring over" lists git-ignored resource folders, none ticked, and says which hold links to files outside the worktree.

**Worktree servers.** Long branch names truncate and keep the full name in a title. In Settings, Server data and Config are read-only, and Game port is editable while stopped.

**Jobs.** Creating and tearing down use a step list, with the amber mark, the word and "Step N of M, T so far" in the title strip. Step marks: tick done, turning arc running, empty box pending, ! failed, arrow back undone. Each also has a word. With no `progress`, show no bar. While a job runs, a two-line row above Artifacts names it and its step; it has no row action.

**Artifacts.** Recommended is a filled tag, Latest an outlined one. Support ending within 30 days is amber and also says how long is left. A far-future date is shown as "No date set". Installing turns the row into a progress row. Reported issues go on a line under the build, with "Reported issue:" in amber. They never block installing. In the New server build list they add "reported issue" to the option, and the reason shows under the field once it is picked.

**Tear down.** Changing an option asks for a new plan; keep the old one dimmed and the button disabled until it arrives. Show `actions` exactly as returned. Blockers replace the confirmation field and disable the button. The name field shows only when `confirmByName`. When a server Motorpool made has unsaved work (`losesWork`), the folder starts unticked and a line under it says why. With every option off the button reads "Remove from Motorpool". Start with focus on Cancel.

**Dialogs.** Tear down is the only one, 600px on `--raise`. The body scrolls; title and footer stay. The scrim starts below the title strip, so the window can still be moved. Focus stays inside, Escape closes, focus returns to where it was.

**Agents (Settings).** Three radios, saved as soon as one is picked: Off, Look only, Look, start and stop. A line under them says agents can never delete anything. Unless it is Off, each client has its name, a Copy button that reads "Copied" for two seconds, and its command in mono on `--chrome`. Commands wrap; they are never cut off.

**Editor (Settings).** One select, "Open in editor uses", saved as soon as something is picked: Automatic (naming the editor it uses), each editor found, and a picked program by its file name with its full path underneath. Browse beside the select is the only thing that opens the file picker, because arrowing through a closed select on Windows picks every option on the way. A picked program stays an option while the page is open. A saved choice that is gone stays selected, marked "(not found)", with a warning.

**Toasts.** 360px, 16px from the right edge, 8px above the page's bottom bar (form footer or console tools), or 16px from the window bottom with no bar. At 1165px and narrower they sit above "Jump to latest" while it shows. For things that finish or crash while you are looking elsewhere. Success goes after 6 seconds, unless hovered or focused. Crashes stay until dismissed. Never the only place an error appears.

**Update prompt (sidebar).** A sidebar row above running jobs, on every page, only when there is a newer version. No box, no floating, and it never takes focus. It says what is happening, with a normal button (Update, Install or Try again) and Later (X), which hides that version until the app restarts. While downloading it shows the percent and a progress bar, while installing that Motorpool will close and reopen; neither has buttons and Later never hides them. Updating again from Settings brings a hidden version back. While servers are running, a line says updating stops them. State changes are announced through `role="status"`, percentages are not.

**Updates (Settings).** The last section: the current version, "Check for updates", and the result: "You have the latest version.", the same words and button as the sidebar, or the error. Later doesn't apply here. A new result scrolls the section into view while any of it is on screen. While typed text would be lost by closing (server settings, a new-server draft, Settings fields, licence key, MariaDB login, names in Add existing folder), the update asks first.

**Motion.** 120ms on hover, selection and things appearing. The starting mark turns. Nothing slides or bounces.

## Keyboard

| Key | Does |
|---|---|
| Ctrl+1 / 2 / 3 | Servers / Artifacts / Settings |
| Ctrl+N | New server |
| Ctrl+O | Add existing folder |
| Up / Down, Home / End | Move through the list; the list is one tab stop |
| Right / Left | From a list row to its Start or Stop button, and back |
| F5 | Start the selected server |
| Shift+F5 | Stop it |
| Ctrl+Shift+F5 | Restart it |
| Ctrl+` | Go to the command line |
| Up / Down in the command line | Earlier commands for this server |
| Enter in the command line | Send |
| Ctrl+F | Find in console; Enter and Shift+Enter move, Escape closes |
| End in the console | Jump to latest |
| Escape | Close the dialog, menu, tooltip or find, or leave the form. A new-server form with something typed stays |

The F5 keys match Visual Studio's debugger. Electron's own reload shortcuts must be off. No shortcut tears a server down. Tab order is sidebar, bar, notice rows, console, command line row.

## Wording

Say what happens, in plain words. "Artifact" and "build" are the user's own words; "artifact" is the page, "build" is the number. Don't show internal words: adopt, provision, job, plan, trusted, origin, program launch.

## Known gaps between the design and the app

1. Nothing says whether a program reads typed commands or stops when asked. The UI treats every `program` launch as fxManager.
2. "Back to the form" after a failed create only works while the UI still holds what was typed.
3. Geist at 12px has been checked in screenshots at 100%, 125% and 150%, not on a physical display. If `--text-3` text looks thin, use weight 450 for it before changing any colour.
