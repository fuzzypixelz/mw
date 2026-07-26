# Fork of mark-when/mw@fc1accb

See [upstream README](https://github.com/mark-when/mw/blob/fc1accbd8bc8cbd483de3100bb74adb8a470b24e/README.md).

This fork exists because I needed an `--auto-center` flag for timeline output.

## Installation

Clone and build the fork, then install it globally:

```sh
git clone https://github.com/fuzzypixelz/mw.git
cd mw
pnpm install
pnpm build
pnpm add --global .
```

This installs the `mw` executable and may replace another globally installed
version of `@markwhen/mw`.

## Usage

Generate a self-contained timeline that centers its full event range when the
page loads:

```sh
mw project.mw project-timeline.html --auto-center
```

The flag also works when serving a timeline with live updates:

```sh
mw serve project.mw --outputType timeline --auto-center
# Open http://localhost:3000
```

`--auto-center` only applies to timeline output. Using it with `json`,
`calendar`, or `resume` output returns an error. It centers once on initial page
load; subsequent live updates do not reset the viewport.
