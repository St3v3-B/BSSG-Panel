--[[
Mail module (panel-rspamd): distribution lists where only members may post (panel: mail.lists.members_only).

The daemon writes /var/lib/rspamd/dkim/lists.map (PUT /api/mail/lists): a line "<list>" for every such list and
"<list>:<member>" for every member. For each envelope recipient that is such a list, the envelope sender or the
(single) From address must be a member; otherwise the message is rejected with 550 for that list. Delivery itself
does not go through Rspamd: Postfix expands the list via mail.v_aliases.

Loaded by rspamd.local.lua (dofile). Senders can be forged: this is a convenience against stray mail, not a
security boundary.
]]

local rspamd_logger = require "rspamd_logger"

local lists_map = rspamd_config:add_map({
  type = 'set',
  url = '/var/lib/rspamd/dkim/lists.map',
  description = 'panel: members-only distribution lists (<list> and <list>:<member>)',
})

local function senders(task)
  local out = {}
  for _, kind in ipairs({ 'smtp', 'mime' }) do
    local f = task:get_from(kind)
    if f and #f == 1 and f[1].addr and f[1].addr ~= '' then
      out[#out + 1] = f[1].addr:lower()
    end
  end
  return out
end

local function panel_lists(task)
  if not lists_map then return end
  local rcpts = task:get_recipients('smtp') or {}
  local from = nil
  for _, r in ipairs(rcpts) do
    local addr = r.addr and r.addr:lower() or ''
    if addr ~= '' and lists_map:get_key(addr) then
      from = from or senders(task)
      local member = false
      for _, s in ipairs(from) do
        if lists_map:get_key(addr .. ':' .. s) then
          member = true
          break
        end
      end
      if not member then
        rspamd_logger.infox(task, 'panel_lists: %s is not a member of %s', from[1] or '<>', addr)
        task:insert_result('PANEL_LIST_MEMBERS_ONLY', 1.0, addr)
        task:set_pre_result({ action = 'reject', message = '5.7.1 Only members may post to ' .. addr, module = 'panel_lists', priority = 10 })
        return
      end
    end
  end
end

rspamd_config:register_symbol({
  name = 'PANEL_LIST_MEMBERS_ONLY',
  type = 'prefilter',
  score = 0,
  flags = 'empty,nostat',
  callback = panel_lists,
})
