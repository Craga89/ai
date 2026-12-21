-- Split in Warp: the Hammerspoon half of the session-pane mod's "Split in Warp" button.
--
-- `open -g "hammerspoon://warp-split?path=/some/folder"` splits the focused Warp pane to the
-- right and cd's the new pane to the folder. If Warp is not the frontmost app it opens a new
-- Warp tab at the folder instead, so the keystrokes never go to another app. Only Hammerspoon
-- needs the macOS Accessibility permission; Warp, and the processes started from it, do not.
local warpSplitLastRun = 0

local function warpTabUrl(path)
  local encoded = hs.http.encodeForQuery(path):gsub("%%2F", "/")
  return "warp://action/new_tab?path=" .. encoded
end

hs.urlevent.bind("warp-split", function(_, params)
  local path = params.path
  -- Only an absolute path to a folder that exists; anything else is ignored.
  if type(path) ~= "string" or path:sub(1, 1) ~= "/" or hs.fs.attributes(path, "mode") ~= "directory" then
    return
  end

  -- At most one split every three seconds.
  local now = hs.timer.secondsSinceEpoch()
  if now - warpSplitLastRun < 3 then
    return
  end
  warpSplitLastRun = now

  local front = hs.application.frontmostApplication()
  local bundle = front and front:bundleID() or ""
  if not bundle:find("^dev%.warp%.") then
    hs.urlevent.openURL(warpTabUrl(path))
    return
  end

  hs.eventtap.keyStroke({ "cmd" }, "d", 0)
  hs.timer.doAfter(0.8, function()
    local quoted = "'" .. path:gsub("'", "'\\''") .. "'"
    hs.eventtap.keyStrokes("cd " .. quoted)
    -- Let Warp's input editor take the typed text before pressing Return; a Return posted in the
    -- same instant, with no pause between key down and key up, can be dropped.
    hs.timer.doAfter(0.3, function()
      hs.eventtap.keyStroke({}, "return", 50000)
    end)
  end)
end)

-- Tell the mod this handler is installed, so it can fall back to a new tab when it is not.
local readyFile = io.open(os.getenv("HOME") .. "/.hammerspoon/warp-split.ready", "w")
if readyFile then
  readyFile:close()
end
