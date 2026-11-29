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

--[[
Quarantine and message trace (panel quarantine, docs/mail.md).

Postfilter for every scanned message:
  - Incoming mail (not authenticated, not from the internal port 10025 / ORIGINATING) whose action is `reject`
    (spam score) or that has a virus (CLAM_VIRUS) is not rejected but put on hold (milter action `quarantine`:
    Postfix moves it to the hold queue). It gets the header
      X-Panel-Quarantine: reason=<spam|virus>; score=<n>; symbols=<A(1.00),B(2.00)>; virus=<name>
    which the daemon reads (postcat) for the quarantine list. Release = postsuper -H (no new scan).
  - Spam from an allowed sender (map quarantine-allow.map, keys "<recipient domain>:<sender>" or
    "<recipient domain>:@<sender domain>", written by the daemon) is delivered with `add header` instead. Viruses are
    always quarantined.
  - One log line `PANEL_TRACE {json}` (queue id, final action, score, top symbols, subject, envelope, auth, virus)
    for the message trace in the panel (the daemon reads the container logs).
]]

local ucl = require "ucl"

local QHDR = 'X-Panel-Quarantine'
local allow_map = rspamd_config:add_map({
  type = 'set',
  url = '/var/lib/rspamd/dkim/quarantine-allow.map',
  description = 'panel: allowed senders per recipient domain (quarantine)',
})

local function top_symbols(task, n)
  local list = {}
  for _, s in ipairs(task:get_symbols_all() or {}) do
    if s.name and s.score and s.score ~= 0 then list[#list + 1] = s end
  end
  table.sort(list, function(a, b) return math.abs(a.score) > math.abs(b.score) end)
  local out = {}
  for i = 1, math.min(n, #list) do
    out[i] = string.format('%s(%.2f)', list[i].name, list[i].score)
  end
  return out
end

local function addrs(list)
  local out = {}
  for _, a in ipairs(list or {}) do
    if a.addr and a.addr ~= '' then out[#out + 1] = a.addr:lower() end
  end
  return out
end

local function allowed(task, rcpts)
  if not allow_map then return false end
  local senders = {}
  for _, kind in ipairs({ 'smtp', 'mime' }) do
    local f = task:get_from(kind)
    if f and f[1] and f[1].addr and f[1].addr ~= '' then
      local a = f[1].addr:lower()
      senders[#senders + 1] = a
      local d = a:match('@(.+)$')
      if d then senders[#senders + 1] = '@' .. d end
    end
  end
  for _, r in ipairs(rcpts) do
    local rd = r:match('@(.+)$')
    if rd then
      for _, s in ipairs(senders) do
        if allow_map:get_key(rd .. ':' .. s) then return true end
      end
    end
  end
  return false
end

local function header_str(task, name)
  local h = task:get_request_header(name)
  return h and tostring(h) or ''
end

local function panel_quarantine(task)
  local action = task:get_metric_action() or 'no action'
  local score = (task:get_metric_score() or {})[1]
  local user = task:get_user()
  local originating = header_str(task, 'MTA-Tag') == 'ORIGINATING' or header_str(task, 'MTA-Name') == 'ORIGINATING'
  local inbound = not user and not originating
  local rcpts = addrs(task:get_recipients('smtp'))
  local virus
  if task:has_symbol('CLAM_VIRUS') then
    local s = task:get_symbol('CLAM_VIRUS')
    virus = s and s[1] and s[1].options and s[1].options[1] or 'unknown'
  end
  local symbols = top_symbols(task, 12)
  local final = action
  -- A members-only list rejection (panel-lists.lua) is a real reject, not quarantine.
  if inbound and (virus or action == 'reject') and not task:has_symbol('PANEL_LIST_MEMBERS_ONLY') then
    if not virus and allowed(task, rcpts) then
      final = 'add header'
      task:set_pre_result({ action = 'add header', message = 'allowed sender', module = 'panel_quarantine', priority = 10 })
    else
      final = 'quarantine'
      local reason = virus and 'virus' or 'spam'
      local value = 'reason=' .. reason
      if score then value = value .. string.format('; score=%.2f', score) end
      if #symbols > 0 then value = value .. '; symbols=' .. table.concat(symbols, ',') end
      if virus then value = value .. '; virus=' .. tostring(virus):gsub('[;\r\n]', ' ') end
      lua_mime.modify_headers(task, { remove = { [QHDR] = 0 }, add = { [QHDR] = { order = 0, value = value } } })
      task:set_pre_result({ action = 'quarantine', message = 'held for review (' .. reason .. ')', module = 'panel_quarantine', priority = 10 })
    end
  elseif task:get_header(QHDR) then
    -- Nobody may smuggle the header in.
    lua_mime.modify_headers(task, { remove = { [QHDR] = 0 } })
  end
  local from = task:get_from('smtp')
  local trace = {
    qid = task:get_queue_id() or '',
    action = final,
    score = score,
    symbols = symbols,
    subject = (task:get_subject() or ''):sub(1, 300),
    from = from and from[1] and from[1].addr or '',
    rcpts = rcpts,
    msgid = task:get_message_id() or '',
    auth = not inbound,
    virus = virus,
  }
  rspamd_logger.messagex(task, 'PANEL_TRACE %s', ucl.to_format(trace, 'json-compact'))
end

rspamd_config:register_symbol({
  name = 'PANEL_QUARANTINE',
  type = 'postfilter',
  priority = lua_util.symbols_priorities.medium,
  -- ignore_passthrough: also after a pre-result (antivirus action, GTUBE), which would otherwise skip postfilters.
  flags = 'empty,nostat,ignore_passthrough',
  callback = panel_quarantine,
})

--[[
Outgoing limit per mailbox (panel, docs/mail.md "Uitgaande limieten").

Prefilter for authenticated mail only (submission 465/587, also the webmail): counts the recipients of every
message per SASL user in the own Redis (mail-redis), per clock hour and per day (UTC, fixed windows). When the
message would go over the hourly or daily limit it is refused with a temporary error (soft reject: 4xx, the client
may try again later) and not counted; the refused recipients are counted separately. One log line
  PANEL_RATELIMIT {"user":…,"qid":…,"n":…,"window":"hour|day","limit":…,"hour":…,"day":…,"refused_hour":…,…}
per refused message; the panel reads it via the daemon (message trace events), notifies the administrator and can
block the mailbox for sending after a multiple of the limit (Postfix, view mail.v_send_blocked).

Limits: map ratelimit.map in the DKIM volume (written by the daemon, PUT /api/mail/ratelimits), lines
"<address> <hour>:<day>" plus "__default__ <hour>:<day>"; 0 = no limit. No entry and no default = no limit.
When Redis or Rspamd is down, mail is not limited (milter_default_action = accept).
]]

local lua_redis = require "lua_redis"

local rl_map = rspamd_config:add_map({
  type = 'map',
  url = '/var/lib/rspamd/dkim/ratelimit.map',
  description = 'panel: outgoing limits per mailbox (<hour>:<day>)',
})
local rl_redis = lua_redis.parse_redis_server('panel_ratelimit')
local RL_SCRIPT = [[
local h = tonumber(redis.call('GET', KEYS[1]) or '0')
local d = tonumber(redis.call('GET', KEYS[2]) or '0')
local n, hl, dl = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
if (hl > 0 and h + n > hl) or (dl > 0 and d + n > dl) then
  local oh = redis.call('INCRBY', KEYS[3], n)
  redis.call('EXPIRE', KEYS[3], 7200)
  local od = redis.call('INCRBY', KEYS[4], n)
  redis.call('EXPIRE', KEYS[4], 172800)
  return {1, h, d, oh, od}
end
redis.call('INCRBY', KEYS[1], n)
redis.call('EXPIRE', KEYS[1], 7200)
redis.call('INCRBY', KEYS[2], n)
redis.call('EXPIRE', KEYS[2], 172800)
return {0, h + n, d + n, 0, 0}
]]
local rl_script_id = rl_redis and lua_redis.add_redis_script(RL_SCRIPT, rl_redis) or nil

local function rl_parse(v)
  if not v then return nil end
  local h, d = tostring(v):match('^%s*(%d+):(%d+)%s*$')
  if not h then return nil end
  return tonumber(h), tonumber(d)
end

local function panel_ratelimit(task)
  local user = task:get_user()
  if not user or user == '' or not rl_script_id or not rl_map then return end
  user = user:lower()
  local hl, dl = rl_parse(rl_map:get_key(user))
  if not hl then hl, dl = rl_parse(rl_map:get_key('__default__')) end
  if not hl or (hl == 0 and dl == 0) then return end
  local n = #(task:get_recipients('smtp') or {})
  if n < 1 then n = 1 end
  local now = rspamd_util.get_time()
  local hb, db = math.floor(now / 3600), math.floor(now / 86400)
  local keys = {
    'prl:h:' .. user .. ':' .. hb, 'prl:d:' .. user .. ':' .. db,
    'prl:rh:' .. user .. ':' .. hb, 'prl:rd:' .. user .. ':' .. db,
  }
  local function cb(err, data)
    if err then
      rspamd_logger.errx(task, 'panel_ratelimit: redis error: %s', err)
      return
    end
    if type(data) ~= 'table' or tonumber(data[1]) ~= 1 then return end
    local h, d = tonumber(data[2]) or 0, tonumber(data[3]) or 0
    local window = (hl > 0 and h + n > hl) and 'hour' or 'day'
    local limit = window == 'hour' and hl or dl
    task:set_pre_result({
      action = 'soft reject',
      message = string.format('Outgoing limit of %d recipients per %s reached for %s; try again later', limit, window, user),
      module = 'panel_ratelimit',
      priority = 10,
    })
    rspamd_logger.messagex(task, 'PANEL_RATELIMIT %s', ucl.to_format({
      user = user, qid = task:get_queue_id() or '', n = n, window = window, limit = limit,
      hour = h, day = d, hour_limit = hl, day_limit = dl,
      refused_hour = tonumber(data[4]) or 0, refused_day = tonumber(data[5]) or 0,
    }, 'json-compact'))
  end
  lua_redis.exec_redis_script(rl_script_id, { task = task, is_write = true }, cb, keys, { tostring(n), tostring(hl), tostring(dl) })
end

rspamd_config:register_symbol({
  name = 'PANEL_RATELIMIT',
  type = 'prefilter',
  priority = lua_util.symbols_priorities.high,
  flags = 'empty,nostat',
  callback = panel_ratelimit,
})
-- Members-only distribution lists (separate file, see panel-lists.lua).
dofile('/etc/rspamd/panel-lists.lua')
