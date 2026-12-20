---
name: disk-space-audit
description: "Find where disk space is going on a Mac and safely reclaim it. Use when the user says their disk is full, they're low on space, 'where is my disk space going', 'free up space', 'clean up git worktrees', or asks to compress or delete a very large file. Covers a top-down scan, common developer-machine hotspots, git worktree cleanup, and safe-versus-unsafe deletion rules."
---

# Disk space audit (macOS)

Work top-down: find which layer holds the space, drill into it, then delete only what is regenerable or explicitly approved. Report sizes in decimal units (1 GB = 1000 MB). Use `df -k` / `du -k` and convert yourself: `du -h` is binary and `df -h` will disagree with Finder.

## Ground rules

- Scans are read-only and free to run. **Every deletion needs the user's go-ahead for that specific set of things.** Approval to delete `node_modules` is not approval to delete caches, VM images or logs; ask again whenever the scope widens.
- Before deleting a target, look at it (`ls -l`, `lsof <path>`, size). After deleting, re-measure free space and report what actually came back.
- Never delete anything holding uncommitted or unpushed work, any git worktree with a live process or a git lock, or the working directory of the current session.
- Keep scripts and scratch output in a dedicated temp directory, not a shared `/tmp`.
- zsh gotchas: quote arguments such as `'0:a:0?'` (zsh treats `?` as a glob), use `bash` script files for `while read` loops, and disable git's pager (`git --no-pager`) in non-interactive runs. Don't parse `ls -l` with `awk '{print $5}'` on files that carry the `@` extended-attribute flag; use `stat -f %z` or `du -k`.
- Free space is noisy while other processes run. Compare before and after within the same minute and expect background writers to take a GB or two.

## Step 1 - Is the space real?

```bash
df -k /System/Volumes/Data | tail -1                  # real free space: use the Data volume
diskutil apfs list                                    # container vs per-volume usage
tmutil listlocalsnapshots /                           # Time Machine snapshots (os.update-* ones are small and normal)
diskutil apfs listSnapshots <data-volume-id>          # snapshots on the Data volume itself
lsof -nP +L1 | awk 'NR==1 || $7+0 > 100000000'        # deleted-but-open files larger than 100 MB
```

If used space is far above what the scan finds, suspect snapshots, deleted-but-open files, or a VM disk image (Docker, OrbStack, other desktop-app VMs). A very large Preboot volume plus an `MSUPrepareUpdate` snapshot usually means a staged macOS update; let Software Update deal with it.

## Step 2 - Rank the disk

```bash
brew install dust                                                   # once
sudo dust -d 3 -n 40 -o si /System/Volumes/Data                     # needs sudo and Full Disk Access; -o si = decimal units
du -xk -d 1 <dir> | sort -rn | head | awk -F'\t' '{printf "%.1f GB\t%s\n",$1/1e6,$2}'   # drill in; -F'\t' because paths contain spaces
find ~ -xdev -type f -size +1G 2>/dev/null                          # single large files
```

The `dust` total can sit well below `df` because of unreadable directories and VM images. Don't chase the whole gap before cleaning up what is already visible.

## Step 3 - Common hotspots on a developer machine

| Where | Notes |
|---|---|
| `git worktree` directories | Often the biggest offender when many parallel branches exist. See "Worktree cleanup". |
| Package-manager caches and stores | `pnpm store prune`, `npm cache clean --force`, `uv cache prune`, `brew cleanup -s`. Caches regenerate. |
| Terraform provider caches | `~/.terraform.d/plugin-cache` is safe to delete; `terraform init` re-downloads. Set `TF_PLUGIN_CACHE_DIR` so projects stop keeping their own multi-hundred-MB provider copies. |
| Docker / OrbStack VM disks | The VM image only shrinks after a prune plus the app's own "reclaim space" step. A stopped daemon means you cannot measure it. |
| Desktop-app VM bundles | Some apps ship a VM image under `~/Library/Application Support/<App>/`. App-managed; quit the app and let the user remove it. |
| `~/Library/Caches` | Browser, music and updater caches. Safe, regenerates. |
| Aerial wallpaper videos | `~/Library/Application Support/com.apple.wallpaper/aerials`, around 1.4 GB each. Remove via System Settings. |
| Xcode | `~/Library/Developer/Xcode/DerivedData`, old simulators (`xcrun simctl delete unavailable`), device support files. |
| Log files | A single runaway log can reach GBs. Truncate it, but fix whatever is spamming it. |
| `~/Desktop`, `~/Downloads` | Check for giant screen recordings and disk images. |

## Worktree cleanup

`du` over-reports: pnpm shares files between each `node_modules` and its content store, so deleting `node_modules` often frees little until the store is pruned and nothing else references the files. What frees real space is regenerable build folders (`.terraform`, per-worktree package stores), and whole worktrees.

1. **Find active worktrees** (do not touch them): any process whose working directory is inside the worktree, and any worktree with a git lock.
   `lsof -nP -d cwd | awk '{print $NF}' | sort -u`
2. **Classify the idle ones**: clean versus dirty (`git status --porcelain`), and PR state by branch (`gh pr list --state merged --limit 1000 --json headRefName`, then the same for `open`). A worktree with no PR and uncommitted changes may be real unpushed work: list it for the user and never auto-delete it.
3. **Delete regenerable folders** in idle worktrees only (`node_modules`, skipping symlinks, plus `.terraform` and per-worktree package stores).
4. **Remove whole worktrees** only when the PR is merged and the tree is clean, using `git worktree remove <path>` with **no `--force`**. Branches stay; only the working directory goes. Git refuses locked or dirty trees, which is the safety net.
5. Then run `git worktree prune` and the package manager's store prune. A directory on disk that git does not list is an orphan; check it with `git status` before removing it.

## Compressing a huge video

Screen recordings are often H.264 at absurd bitrates. Probe first (`ffprobe -show_entries format=duration,bit_rate:stream=codec_name,width,height`), then re-encode to a **new file** in the background and leave the original alone:

```bash
ffmpeg -nostdin -y -i "$src" -map '0:v:0' -map '0:a:0?' -vf fps=30 \
  -c:v hevc_videotoolbox -b:v 6M -tag:v hvc1 -c:a copy -movflags +faststart "$out"
```

Apple's hardware HEVC encoder runs at roughly 2.6x realtime on Apple Silicon and took a 55 GB, 70-minute 4K recording down to about 3 GB. Confirm the output fits in free space first, check that the duration matches, and let the user watch sections with small text before they delete the original. If text looks soft, raise the bitrate to about 10 Mbps. Only the user deletes the original.

## Reporting

End with: what was removed, free space before and after (measured, not estimated), what was skipped and why (active, locked, dirty), and what still needs the user's decision.
