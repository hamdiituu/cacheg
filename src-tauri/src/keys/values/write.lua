-- Invoked at EXEC on the connection that watched the key before reading.
-- Creation uses the same script's absent-key branch without a prior read.
local key = KEYS[1]
local action, kind, member, value, score, ttl, old, expected, marker = unpack(ARGV)
local actual = redis.call('TYPE', key).ok

local acl_check = redis.acl_check_cmd
local function allowed(command, args, noop)
    if acl_check then return acl_check(command, key, unpack(args)) end
    -- Redis 6.2 checks each redis.call against the current ACL. Probe the
    -- second command on an absent key/member while the script is atomic.
    -- The probe must be a no-op and must throw before the first mutation.
    redis.call(command, key, unpack(noop or args))
    return true
end

local function create_or_add()
    if kind == 'string' then
        if ttl ~= '0' then redis.call('SET', key, value, 'PX', ttl)
        else redis.call('SET', key, value) end
    elseif kind == 'hash' then redis.call('HSET', key, member, value)
    elseif kind == 'list' then redis.call('RPUSH', key, value)
    elseif kind == 'set' then redis.call('SADD', key, member)
    elseif kind == 'zset' then redis.call('ZADD', key, score, member)
    end
end

if action == 'create' then
    if actual ~= 'none' then return 0 end
    if kind ~= 'string' and ttl ~= '0' and not allowed('PEXPIRE', {ttl}) then return -1 end
    create_or_add()
    if kind ~= 'string' and ttl ~= '0' then redis.call('PEXPIRE', key, ttl) end
    return 1
end
if actual ~= kind then return 0 end

if action == 'delete' then return redis.call('DEL', key) end
if action == 'ttl' then
    if ttl == '0' then redis.call('PERSIST', key)
    else redis.call('PEXPIRE', key, ttl) end
    return 1
end
if action == 'save' and kind == 'string' then
    redis.call('SET', key, value, 'KEEPTTL')
    return 1
end
if action == 'add' and kind ~= 'string' then
    if (kind == 'hash' and redis.call('HEXISTS', key, member) == 1)
        or (kind == 'set' and redis.call('SISMEMBER', key, member) == 1)
        or (kind == 'zset' and redis.call('ZSCORE', key, member)) then return 0 end
    create_or_add()
    return 1
end
if kind == 'hash' then
    if redis.call('HGET', key, old) ~= expected then return 0 end
    if action == 'remove' then return redis.call('HDEL', key, old) end
    local updated = redis.pcall('HSETEX', key, 'FXX', 'KEEPTTL', 'FIELDS', 1, old, value)
    if type(updated) == 'table' and updated.err then
        if not string.find(updated.err, 'Unknown Redis command', 1, true)
            and not string.find(updated.err, 'Unknown Valkey command', 1, true) then return updated end
        -- On versions before field expiry, HSET is safe. On versions with
        -- field expiry but no HSETEX, refuse to clear an existing field TTL.
        local field = redis.pcall('HPEXPIRETIME', key, 'FIELDS', 1, old)
        if field.err then
            if not string.find(field.err, 'Unknown Redis command', 1, true)
                and not string.find(field.err, 'Unknown Valkey command', 1, true) then return field end
        elseif field[1] ~= -1 then return -2 end
        redis.call('HSET', key, old, value)
        return 1
    end
    return updated
end
if kind == 'list' then
    if redis.call('LINDEX', key, old) ~= expected then return 0 end
    if action == 'edit' then redis.call('LSET', key, old, value)
    else
        if redis.call('LPOS', key, marker) then return 0 end
        if not allowed('LREM', {1, marker}) then return -1 end
        redis.call('LSET', key, old, marker)
        redis.call('LREM', key, 1, marker)
    end
    return 1
end
if kind == 'set' then
    if redis.call('SISMEMBER', key, old) == 0 then return 0 end
    if action == 'remove' then return redis.call('SREM', key, old) end
    if old == member then return 1 end
    if redis.call('SISMEMBER', key, member) == 1 then return 0 end
    if not allowed('SREM', {old}, {member}) then return -1 end
    redis.call('SADD', key, member)
    return redis.call('SREM', key, old)
end
if kind == 'zset' then
    if redis.call('ZSCORE', key, old) ~= expected then return 0 end
    if action == 'remove' then return redis.call('ZREM', key, old) end
    if old ~= member then
        if redis.call('ZSCORE', key, member) then return 0 end
        if not allowed('ZREM', {old}, {member}) then return -1 end
    end
    redis.call('ZADD', key, score, member)
    if old ~= member then redis.call('ZREM', key, old) end
    return 1
end
return 0
