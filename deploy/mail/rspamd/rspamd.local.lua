--[[
Mail module (panel-rspamd): display name from the panel on outgoing mail.

Postfix (submission 465/587, also the webmail master login) looks up the display name of the logged-in mailbox
(mail.v_display_names, check_sasl_access in master.cf) and prepends it as
  X-Panel-Sender-Name: b64:<base64 of the UTF-8 name>      (empty after "b64:" = mailbox without a name)
This prefilter then, only for authenticated mail:
  - when the From header is exactly one address, equal to the login or to the envelope sender (which Postfix
    already checked against mail.v_senders: own address or own alias), and its display name is missing or equal
    to the address, and the panel has a name: From becomes "<name>" <address> (RFC 2047 for non-ASCII);
  - otherwise From stays untouched (a name the client chose itself wins).
X-Panel-Sender-Name is always removed, also from incoming mail (nobody can smuggle it in).

Order and DKIM: this is a prefilter, dkim_signing a normal symbol, so it always runs after this rule.
lua_mime.modify_headers changes the task's own header list as well as the milter reply, so DKIM signs the new
From, and Postfix applies the same change from the milter reply: the delivered message matches the signature.
]]

local lua_mime = require "lua_mime"
local lua_util = require "lua_util"
local rspamd_util = require "rspamd_util"
local rspamd_logger = require "rspamd_logger"

local HDR = 'X-Panel-Sender-Name'

-- RFC 5322 quoted-string for printable ASCII, otherwise RFC 2047 encoded words (B, UTF-8, at most 75 characters
-- each and never splitting a UTF-8 sequence).
local function encode_name(name)
  if not name:find('[^\032-\126]') then
    return '"' .. name:gsub('[\\"]', '\\%0') .. '"'
  end
  local words, chunk = {}, ''
  for ch in name:gmatch('[%z\1-\127\194-\244][\128-\191]*') do
    if #chunk + #ch > 45 then
      words[#words + 1] = '=?UTF-8?B?' .. tostring(rspamd_util.encode_base64(chunk)) .. '?='
      chunk = ''
    end
    chunk = chunk .. ch
  end
  if chunk ~= '' then
    words[#words + 1] = '=?UTF-8?B?' .. tostring(rspamd_util.encode_base64(chunk)) .. '?='
  end
  return table.concat(words, ' ')
end

local function panel_sender_name(task)
  local ours = task:get_header_full(HDR)
  if not ours then return end
  local remove = { [HDR] = 0 } -- 0 = every occurrence
  local alterations = { remove = remove }

  local user = task:get_user()
  -- The first occurrence is the one Postfix prepended (it comes before every header of the client).
  local value = user and ours[1].value or nil
  local b64 = value and value:match('^%s*b64:([A-Za-z0-9+/=]*)%s*$')
  local name = b64 and b64 ~= '' and tostring(rspamd_util.decode_base64(b64)) or nil
  if name then
    name = name:gsub('[%c]', ' '):gsub('^%s+', ''):gsub('%s+$', '')
    if name == '' then name = nil end
  end

  local from = name and task:get_from('mime')
  local from_hdrs = name and task:get_header_full('From')
  if from and #from == 1 and from_hdrs and #from_hdrs == 1 and from[1].addr and from[1].addr ~= '' then
    local addr = from[1].addr:lower()
    local env = task:get_from('smtp')
    local env_addr = env and env[1] and env[1].addr and env[1].addr:lower() or ''
    local cur = from[1].name or ''
    cur = cur:gsub('^%s+', ''):gsub('%s+$', ''):lower()
    if (addr == user:lower() or addr == env_addr) and (cur == '' or cur == addr) then
      remove['From'] = 0
      alterations.add = { ['From'] = { order = 1, value = encode_name(name) .. ' <' .. from[1].addr .. '>' } }
      rspamd_logger.infox(task, 'panel_sender_name: From of %s set to the display name from the panel', addr)
    end
  end
  lua_mime.modify_headers(task, alterations)
end

rspamd_config:register_symbol({
  name = 'PANEL_SENDER_NAME',
  type = 'prefilter',
  priority = lua_util.symbols_priorities.high,
  flags = 'empty,nostat,ignore_passthrough',
  callback = panel_sender_name,
})
