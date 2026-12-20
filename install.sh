#!/bin/bash

# Get the directory where this script is located
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Agent-only mode installs just what coding agents read: ~/.claude,
# ~/.agents, the slice pipeline and the tools their hooks call. It leaves the
# machine's shell, git, ssh and ~/.config alone, for a shared workstation
# whose own dotfiles are not this repo's. Set by main (see resolve_mode).
AGENT_ONLY=false

install_gnu_stow() {
	# Install GNU Stow using whatever package manager is available

	# Check if stow is already installed
	if command -v stow >/dev/null 2>&1; then
		echo "GNU Stow is already installed."
		return
	fi

	if command -v brew >/dev/null 2>&1; then
		echo "Installing Stow using Homebrew..."
		brew install stow
	elif command -v apt >/dev/null 2>&1; then
		echo "Installing Stow using apt..."
		sudo apt update
		sudo apt install -y stow
	elif command -v dnf >/dev/null 2>&1; then
		echo "Installing Stow using dnf..."
		sudo dnf install -y stow
	elif command -v pacman >/dev/null 2>&1; then
		echo "Installing Stow using pacman..."
		sudo pacman -Syu --noconfirm stow
	elif command -v yum >/dev/null 2>&1; then
		echo "Installing Stow using yum..."
		sudo yum install -y stow
	else
		echo "No supported package manager found."
		echo "Please install GNU Stow manually."
		echo "Supported package managers: brew, apt, dnf, pacman, yum"
		exit 1
	fi

	echo "GNU Stow installation attempt complete."
}

init_submodules() {
	# Initialize and update git submodules with shallow cloning
	if [ -f "$SCRIPT_DIR/.gitmodules" ]; then
		echo "Initializing git submodules with shallow cloning..."
		git -C "$SCRIPT_DIR" submodule update --init --recursive --depth 1
		echo "Submodules initialized."
	fi
}

update_vendored_skills() {
	# Refresh subtree-vendored content (e.g. third-party Claude skills).
	# vendor/update is idempotent — no-op when subtrees are already current.
	if [ -x "$SCRIPT_DIR/vendor/update" ]; then
		echo "Updating vendored subtrees..."
		if "$SCRIPT_DIR/vendor/update"; then
			echo "Vendored subtrees up to date."
		else
			# Non-fatal: a dirty tree is the common cause, and the rest of the
			# install does not depend on fresh vendored content.
			echo "install.sh: vendored subtrees NOT updated (see above); continuing." >&2
		fi
	fi
}

install_pinned_npm_tools() {
	# Pinned global npm tools invoked by Claude Code hooks. Pinned (not `npx -y`)
	# so a later malicious publish is not auto-adopted, and the hook calls the
	# local binary offline instead of hitting the registry on every session.
	#
	# Installed through mise's npm backend, not `npm install -g`: mise scopes
	# global npm packages to the active node version, so a subagent, sandbox, or
	# repo resolving a different node loses the binary entirely ("No version is
	# set for shim: lavish-axi"). The npm: tool is pinned in dot-config/mise/
	# config.toml and resolves under any node.
	local want="0.1.50"
	if lavish-axi --version 2>/dev/null | grep -q "$want"; then
		echo "lavish-axi@$want already installed."
		return
	fi
	if command -v mise >/dev/null 2>&1; then
		echo "Installing lavish-axi@$want via mise..."
		mise install "npm:lavish-axi@$want"
	elif command -v npm >/dev/null 2>&1 && [ "$AGENT_ONLY" = true ]; then
		# Into ~/.local/bin, the one PATH entry agent-only mode relies on.
		echo "mise not found; installing lavish-axi@$want with npm into ~/.local..."
		npm install -g --prefix "$HOME/.local" "lavish-axi@$want"
	elif command -v npm >/dev/null 2>&1; then
		echo "mise not found; installing lavish-axi@$want with npm -g (node-version scoped)..."
		npm install -g "lavish-axi@$want"
	else
		echo "neither mise nor npm found; skipping pinned npm tools (lavish-axi)."
	fi
}

install_no_mistakes() {
	# no-mistakes: Go CLI backing the /no-mistakes skill. The skill is not
	# vendored: `no-mistakes init` writes the version matching the installed
	# binary into ~/.claude/skills/no-mistakes (gitignored here). Installs to
	# ~/.no-mistakes/bin and symlinks into ~/.local/bin. Upstream install.sh has
	# no version-pin env var, so this is install-if-missing (idempotent); re-run
	# manually to upgrade.
	if command -v no-mistakes >/dev/null 2>&1; then
		echo "no-mistakes already installed ($(no-mistakes --version 2>/dev/null))."
		return
	fi
	if ! command -v curl >/dev/null 2>&1; then
		echo "curl not found; skipping no-mistakes install."
		return
	fi
	echo "Installing no-mistakes..."
	curl -fsSL https://raw.githubusercontent.com/kunchenguid/no-mistakes/main/docs/install.sh | sh
}

install_rtk() {
	# rtk: the token-saving CLI proxy several Claude Code hooks call. A full
	# install leaves it to Homebrew; agent-only mode runs upstream's installer,
	# which writes ~/.local/bin/rtk. Install-if-missing (idempotent).
	if command -v rtk >/dev/null 2>&1; then
		echo "rtk already installed ($(rtk --version 2>/dev/null))."
		return
	fi
	if ! command -v curl >/dev/null 2>&1; then
		echo "curl not found; skipping rtk install."
		return
	fi
	echo "Installing rtk into ~/.local/bin..."
	curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh | sh
}

install_tuicr() {
	# tuicr: Rust code-review TUI backing the vendored /tuicr skill (see
	# vendor/tuicr). Install-if-missing (idempotent); upgrade with `tuicr update`.
	if command -v tuicr >/dev/null 2>&1; then
		echo "tuicr already installed ($(tuicr --version 2>/dev/null))."
		return
	fi
	if command -v brew >/dev/null 2>&1; then
		echo "Installing tuicr using Homebrew..."
		brew install agavra/tap/tuicr
	elif command -v curl >/dev/null 2>&1; then
		echo "Installing tuicr..."
		curl -fsSL https://tuicr.dev/install.sh | sh
	else
		echo "Neither brew nor curl found; skipping tuicr install."
	fi
}

unlink_brew_gh() {
	# Take the name `gh` away from the real binary, so dot-local/bin/gh is the
	# only gh on any PATH and cannot lose the race that used to decide which one
	# ran. Claude Code pins a PATH snapshot per session
	# (~/.claude/shell-snapshots/snapshot-zsh-*.sh) captured from whatever
	# launched it, and the hoist_shim_path calls in .zprofile/.zshrc never run in
	# that shell, so brew came first in most agent sessions. Unlinking leaves the
	# keg installed and reachable at $(brew --prefix)/opt/gh/bin/gh, which is
	# where the shim looks when PATH holds no other gh. See dotfiles-asc.
	#
	# Rerunnable, and needed on every run: `brew upgrade gh` links the new
	# version back.
	command -v brew >/dev/null 2>&1 || return 0
	brew list --formula gh >/dev/null 2>&1 || return 0

	local prefix
	prefix="$(brew --prefix)"
	if [ -e "$prefix/bin/gh" ]; then
		echo "Unlinking Homebrew's gh so the shim owns the name..."
		brew unlink gh
	fi

	if [ ! -x "$prefix/opt/gh/bin/gh" ]; then
		echo "install.sh: $prefix/opt/gh/bin/gh missing; the gh shim has no real binary to call." >&2
	fi

	# Unlinking removes the keg's completions and man pages along with the
	# binary. The completion is the one worth keeping: it fires on the shim, and
	# losing it is a daily regression. `man gh` stays gone; `gh help` covers it.
	if [ -f "$prefix/opt/gh/share/zsh/site-functions/_gh" ]; then
		mkdir -p "$prefix/share/zsh/site-functions"
		ln -sfn "$prefix/opt/gh/share/zsh/site-functions/_gh" \
			"$prefix/share/zsh/site-functions/_gh"
	fi
}

# Files that live-writers replace instead of updating in place. Each is stowed
# like everything else, but a writer that saves atomically (temp file + rename)
# swaps our symlink for a regular file, and stow then refuses to place anything
# at all:
#
#   dot-claude/settings.json     `claude doctor` and Claude Code's own writes
#                                (plugin toggles, effortLevel, marketplace
#                                entries)
#   dot-config/gh/hosts.yml      `gh auth switch` / `gh auth login`
#   dot-config/1Password/telemetry-enabled   the 1Password desktop app
LIVE_WRITER_FILES=(
	dot-claude/settings.json
	dot-config/gh/hosts.yml
	dot-config/1Password/telemetry-enabled
)

live_target() {
	# The $HOME path stow places a dot- prefixed repo path at.
	printf '%s\n' "$HOME/.${1#dot-}"
}

relative_link() {
	# Stow only recognises links spelled relative to the package. Fails
	# without python3, so callers decide what to do then.
	command -v python3 >/dev/null 2>&1 || return 1
	python3 -c \
		'import os,sys; print(os.path.relpath(sys.argv[1], os.path.dirname(sys.argv[2])))' \
		"$1" "$2"
}

respell_absolute_self_links() {
	# A hand-made `ln -s /abs/path/to/repo/file` points at the right file, but
	# stow owns only the relative links it writes, so it reports "not owned by
	# stow" and aborts the entire install. Ask stow which targets it would
	# reject, and respell each one that is a symlink to its own source. The
	# link resolves to the same file before and after, so there is no window
	# where the target is missing.
	local target rel src link
	local -a stow_opts
	set_stow_opts
	stow -n "${stow_opts[@]}" . 2>&1 |
		sed -n 's/^  \* existing target is not owned by stow: //p' |
		while IFS= read -r target; do
			rel=$(printf '%s\n' "$target" | sed -E 's#(^|/)\.#\1dot-#g')
			src="$SCRIPT_DIR/$rel"
			[ -L "$HOME/$target" ] && [ "$HOME/$target" -ef "$src" ] || continue
			link=$(relative_link "$src" "$HOME/$target") || continue
			ln -sfn "$link" "$HOME/$target"
		done
}

# ~/.ssh and ~/.config must be real directories before a full install's stow,
# so stow links into them rather than folding them into the repo.
setup_config_dirs() {
	# ~/.ssh holds far more runtime state than config (known_hosts, agent
	# sockets, keys), so it must never fold into a link to dot-ssh/. 700 because
	# ssh refuses keys and config under a group- or world-writable directory.
	mkdir -p "$HOME/.ssh"
	chmod 700 "$HOME/.ssh"

	# ~/.config for the same reason, and this one has teeth: a machine-local
	# corporate-ca-bundle writes the trust bundle to $XDG_CONFIG_HOME/corporate-ca.crt.
	# Folded, that write lands in dot-config/ — the machine's corporate CAs
	# committed into a public repo. .gitignore covers the same case at the other end.
	mkdir -p "$HOME/.config"

	# Two ~/.config subdirectories are written by the tool that reads them, so
	# folding either one routes that churn into this repo:
	#   - gh rewrites hosts.yml on every `gh auth login`/`gh auth switch`, and
	#     this repo's workflow switches account per directory. Folded, that made
	#     a TRACKED file change under the user's feet; commits in this history
	#     are nothing but "gh: switch default user". config.yml is real config
	#     and stays linked. hosts.yml is per-machine account state, and the
	#     tokens live in the login keychain, so a copied one names accounts a
	#     fresh machine cannot authenticate as anyway.
	#   - 1Password writes an empty telemetry-enabled marker next to its config.
	#   - glow writes glow.yml on `glow config`, alongside the beads.json style
	#     this repo owns.
	# Each runtime name is in .stow-local-ignore, and a nested ignore pattern
	# is only consulted once its parent exists as a real directory: absent, stow
	# links the parent wholesale and never descends. These mkdirs are what make
	# those patterns do anything at all. See dotfiles-2ft.
	mkdir -p "$HOME/.config/gh" "$HOME/.config/1Password" "$HOME/.config/glow"
}

# Sets the caller's stow_opts to the arguments every stow call shares.
# Agent-only mode adds an allowlist that ignores every dot- entry but
# dot-claude and dot-agents. Unlike .stow-local-ignore's ^/ patterns, a
# command-line --ignore matches the end of a path, so this one matches any
# path component spelled dot-*; nothing below those two is.
set_stow_opts() {
	stow_opts=(--dotfiles -d "$SCRIPT_DIR" -t "$HOME")
	[ "$AGENT_ONLY" != true ] || stow_opts+=('--ignore=(?<![^/])dot-(?!claude$|agents$)[^/]*')
}

setup_dotfiles() {
	local -a stow_opts
	set_stow_opts

	# ~/.claude exists as a real directory in agent-only mode: Claude Code
	# writes its sessions and projects there, and a folded ~/.claude would
	# route them into this repo. A full install has always let it fold.
	[ "$AGENT_ONLY" != true ] || mkdir -p "$HOME/.claude"

	# ~/.warp must exist as a real directory before stow runs: Warp writes
	# runtime data into it (worktrees/, typescript-language-server/, generated
	# tab configs). If ~/.warp didn't exist, stow would fold ~/.warp ->
	# dot-warp/ and route those runtime writes into this repo. Pre-creating
	# the writeable subdirs forces per-file linking; themes/ is left absent
	# so stow folds it (it's a read-only submodule).
	[ "$AGENT_ONLY" = true ] || mkdir -p "$HOME/.warp/tab_configs" "$HOME/.warp/default_tab_configs"

	# ~/.agents must likewise exist as a real directory. Left absent, stow folds
	# ~/.agents -> dot-agents/, and stow 2.4.1 --dotfiles then re-appends the
	# translated name when it later needs to unfold, looking for a nonexistent
	# dot-agents/.agents and aborting the entire install.
	mkdir -p "$HOME/.agents"

	# ~/.local/bin too. Folded, ~/.local links to dot-local/, and
	# link_slice_pipeline's slice-wave link lands inside this checkout.
	mkdir -p "$HOME/.local/bin"

	# The rest of this block is the machine's own config, which agent-only mode
	# never stows.
	[ "$AGENT_ONLY" = true ] || setup_config_dirs

	respell_absolute_self_links

	# Reconcile the live-writer files (see LIVE_WRITER_FILES) before stow: drop
	# the live copy when it's already a link to our file, or a regular file
	# byte-identical to it. Anything with real drift is left alone so stow
	# reports the conflict and a human decides. Agent-only mode stows only
	# dot-claude's.
	reconciled=()
	for rel in "${LIVE_WRITER_FILES[@]}"; do
		[ "$AGENT_ONLY" != true ] || [ "${rel#dot-claude/}" != "$rel" ] || continue
		src="$SCRIPT_DIR/$rel"
		target=$(live_target "$rel")
		[ -e "$src" ] || continue
		# Stow folds an absent ~/.claude into one symlink to dot-claude/, so on
		# the next run $target reaches $src itself through that folded parent.
		# It then reads as a regular file, byte-identical to itself, and the rm
		# below would delete the repo's own copy. -ef compares device and inode.
		[ "$target" -ef "$src" ] && continue
		if [ -L "$target" ]; then
			[ "$(readlink -f "$target")" = "$(readlink -f "$src")" ] || continue
		elif [ -f "$target" ]; then
			cmp -s "$target" "$src" || continue
		else
			continue
		fi
		rm -f "$target"
		reconciled+=("$rel")
	done

	# An aborted stow places nothing, so every target dropped just above stays
	# gone and its writer recreates a fresh stub — e.g. Claude Code writes
	# settings.json anew and the SessionStart relink hook adopts that stub over
	# the tracked copy. Put the links back and stop, rather than leaving the
	# window open. Content was identical, so a link is the same file either way.
	if ! stow "${stow_opts[@]}" .; then
		for rel in "${reconciled[@]}"; do
			src="$SCRIPT_DIR/$rel"
			target=$(live_target "$rel")
			restore_link=$(relative_link "$src" "$target") || restore_link="$src"
			ln -sfn "$restore_link" "$target" ||
				echo "install.sh: could not restore $target -> $restore_link; recreate it by hand before the writer does." >&2
		done
		echo "install.sh: stow aborted; resolve the conflicts above and re-run." >&2
		exit 1
	fi

	# The one entry stow can't place (see .stow-local-ignore): it's a symlink to
	# a directory, which stow 2.4.1 --dotfiles tries to descend into.
	ln -sfn "$SCRIPT_DIR/dot-claude/skills" "$HOME/.agents/skills"
}

# slice-pipeline/ is a self-contained subproject, stow-ignored, whose two
# consumers both look in machine-wide locations rather than in whatever repo is
# the current directory:
#
#   ~/.local/bin/              every script in bin/: slice-wave, which the
#                              workflow shells out to by bare name,
#                              wave-status, run by hand, and any validator
#                              adapter slice-wave finds on PATH
#   ~/.archon/workflows/...    Archon's global discovery scope
#
# The global scope is the point. Archon also reads .archon/workflows/ from the
# current repo, but a workflow parked there is invisible from every other repo,
# and this pipeline is meant to run against any of them.
#
# Verified on Archon 0.10.1. The extra `slice-pipeline/` pack level is
# required: a workflow directory placed directly under workflows/ makes archon
# read the fixtures/ dir beside it as a second packaged workflow, which then
# fails to load for holding two .yaml files.
link_slice_pipeline() {
	src="$SCRIPT_DIR/slice-pipeline"
	[ -d "$src" ] || return 0

	mkdir -p "$HOME/.local/bin" "$HOME/.archon/workflows/slice-pipeline"
	for bin in "$src"/bin/*; do
		[ -f "$bin" ] || continue
		ln -sfn "$bin" "$HOME/.local/bin/${bin##*/}"
	done
	# Directory symlinks go here rather than through stow: stow 2.4.1 --dotfiles
	# descends into one and aborts the whole install (the same trap documented
	# for dot-agents/skills in .stow-local-ignore).
	#
	# Running the workflow works through this link. `archon workflow test` does
	# not, because fixture discovery alone refuses to follow a symlink; the
	# suite in slice-pipeline/tests copies the tree instead.
	# seam-gate is included by implement-in-waves and implement-slice, and
	# implement-slice's apply-seams runs implement-in-waves's, so they all go
	# in together.
	for workflow in seam-gate implement-slice implement-in-waves start-slice plan-epic; do
		ln -sfn "$src/workflows/$workflow" \
			"$HOME/.archon/workflows/slice-pipeline/$workflow"
	done
}

# bd reads .beads/PRIME.md and prints it INSTEAD of its generated prime output,
# which is how this machine keeps bd's memory list out of every session. A
# DANGLING link is the dangerous state: bd reports no error, silently falls back
# to the generated output, and the memories reappear. So point straight at the
# repo file rather than at the stowed ~/.config/beads/PRIME.md copy, keeping
# stow (which aborts wholesale on any conflict) out of the chain, and shout if
# the target is missing. Worktrees get theirs from link-claude-settings.
link_beads_prime() {
	[ -d "$SCRIPT_DIR/.beads" ] || return 0

	prime_src="$SCRIPT_DIR/dot-config/beads/PRIME.md"
	if [ ! -f "$prime_src" ]; then
		echo "install.sh: $prime_src missing; bd will inject its memory list." >&2
		return 0
	fi
	ln -sfn "$prime_src" "$SCRIPT_DIR/.beads/PRIME.md"

	# Machine-local, so .git/info/exclude rather than the tracked .gitignore:
	# the link is an absolute path into this checkout. Leading slash matches
	# the form link-claude-settings writes, so the two never double up.
	exclude="$(git -C "$SCRIPT_DIR" rev-parse --path-format=absolute --git-common-dir)/info/exclude"
	mkdir -p "$(dirname "$exclude")"
	if ! grep -qxF '/.beads/PRIME.md' "$exclude" 2>/dev/null; then
		printf '\n# Machine-local beads prime override\n/.beads/PRIME.md\n' >>"$exclude"
	fi
}

# Git talks to GitHub over HTTPS alone now, with the gh shim's token, so the
# old ssh-push include is gone. Drop the link an earlier install made, but leave
# a hand-written file alone: that one is the machine's own choice.
remove_ssh_push_link() {
	local link="$HOME/.gitconfig.ssh-push"
	if [ -L "$link" ]; then
		rm -f "$link"
	fi
}

# The hourly token sync (extras/gh-token-sync) on a Linux machine with a systemd
# user manager. The units are linked one by one into a real
# ~/.config/systemd/user, so `systemctl --user enable` writes its wants link
# there and never into this repo. The timer is enabled only once the service
# account credential exists, because every run would fail without it; until then
# install says what to do.
link_gh_token_sync() {
	[ "$(uname)" = Linux ] || return 0
	command -v systemctl >/dev/null 2>&1 || return 0
	local units="$HOME/.config/systemd/user" unit
	mkdir -p "$units"
	for unit in gh-token-sync.service gh-token-sync.timer; do
		ln -sfn "$SCRIPT_DIR/extras/gh-token-sync/$unit" "$units/$unit"
	done
	systemctl --user daemon-reload 2>/dev/null || return 0
	if [ -f "$HOME/.config/gh-token-sync/op-service-account.cred" ] \
		&& [ -f "$HOME/.config/gh-token-sync/tokens" ]; then
		systemctl --user enable --now gh-token-sync.timer
	else
		echo "gh-token-sync: timer not enabled; see extras/gh-token-sync/README.md to set it up."
	fi
}

# Sets AGENT_ONLY from the flag $1, and records the choice so a plain rerun
# keeps it: --agent-only writes the mode file, --full removes it, and no flag
# reads it. Returns 2 on any other argument.
resolve_mode() {
	local file="$HOME/.config/dotfiles/mode"
	case "${1:-}" in
		--agent-only)
			mkdir -p "$(dirname "$file")"
			printf 'agent-only\n' >"$file"
			;;
		--full) rm -f "$file" ;;
		"") ;;
		*)
			echo "usage: install.sh [--agent-only | --full]" >&2
			return 2
			;;
	esac
	AGENT_ONLY=false
	[ "$(cat "$file" 2>/dev/null)" != agent-only ] || AGENT_ONLY=true
}

# Says which commands the agent setup calls that are still missing after
# agent-only mode's installs, and returns 1 when any is. ~/.local/bin is the
# PATH entry everything here lands in; Ubuntu's stock ~/.profile adds it.
check_agent_deps() {
	local missing=() tool
	for tool in claude archon jq bd rtk mise lavish-axi no-mistakes; do
		command -v "$tool" >/dev/null 2>&1 || missing+=("$tool")
	done
	[ -d "$HOME/dev/personal/mattpocock-skills" ] ||
		echo "install.sh: the mattpocock-skills plugin reads ~/dev/personal/mattpocock-skills; clone https://github.com/tvrmsmith/skills there." >&2
	[ "${#missing[@]}" -eq 0 ] && return 0
	echo "install.sh: agent setup is missing: ${missing[*]}. Install them, with ~/.local/bin on PATH." >&2
	return 1
}

main_agent_only() {
	install_gnu_stow
	install_pinned_npm_tools
	install_no_mistakes
	install_rtk
	setup_dotfiles
	link_slice_pipeline
	check_agent_deps
	echo "Agent dot files installed."
}

main() {
	resolve_mode "$@" || exit 2
	if [ "$AGENT_ONLY" = true ]; then
		main_agent_only
		return
	fi
	install_gnu_stow
	init_submodules
	update_vendored_skills
	install_pinned_npm_tools
	install_no_mistakes
	install_tuicr
	setup_dotfiles
	unlink_brew_gh
	link_slice_pipeline
	link_beads_prime
	remove_ssh_push_link
	link_gh_token_sync
	echo "Dot files installed."
}

# Sourcing this file defines the functions without installing anything, so the
# bats suite can drive setup_dotfiles against a scratch SCRIPT_DIR and HOME.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	main "$@"
fi
