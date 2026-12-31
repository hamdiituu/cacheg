use super::reply::Reply;
use crate::error::{AppError, Result};

const READS: &str = "HEXPIRETIME HPEXPIRETIME HPTTL HTTL JSON.ARRLEN JSON.GET JSON.MGET JSON.OBJKEYS JSON.OBJLEN JSON.STRLEN JSON.TYPE LASTSAVE LCS ROLE VCARD VDIM VEMB VGETATTR VINFO VISMEMBER VLINKS VRANDMEMBER VSIM BITCOUNT BITPOS DBSIZE DUMP ECHO EXISTS EXPIRETIME GEODIST GEOHASH GEOPOS GEOSEARCH GET GETBIT GETRANGE HEXISTS HGET HGETALL HKEYS HLEN HMGET HRANDFIELD HSCAN HSTRLEN HVALS KEYS LINDEX LLEN LPOS LRANGE MGET PEXPIRETIME PTTL RANDOMKEY SCAN SCARD SDIFF SINTER SINTERCARD SISMEMBER SMEMBERS SMISMEMBER SORT_RO SRANDMEMBER SSCAN STRLEN SUNION TIME TTL TYPE XLEN XPENDING XRANGE XREAD XREVRANGE ZCARD ZCOUNT ZDIFF ZINTER ZINTERCARD ZLEXCOUNT ZMSCORE ZRANDMEMBER ZRANGE ZRANGEBYLEX ZRANGEBYSCORE ZRANK ZREVRANGE ZREVRANGEBYLEX ZREVRANGEBYSCORE ZREVRANK ZSCAN ZSCORE ZUNION BITFIELD_RO PFCOUNT TOUCH";
const WRITES: &str = "JSON.ARRAPPEND JSON.ARRINSERT JSON.ARRPOP JSON.ARRTRIM JSON.CLEAR JSON.DEL JSON.MERGE JSON.MSET JSON.NUMINCRBY JSON.SET JSON.STRAPPEND JSON.TOGGLE PUBLISH SPUBLISH VADD VREM VSETATTR WAIT APPEND BITFIELD BITOP BLMOVE BLMPOP BLPOP BRPOP BRPOPLPUSH BZMPOP BZPOPMAX BZPOPMIN COPY DECR DECRBY DEL EXPIRE EXPIREAT GEOADD GEOSEARCHSTORE GETDEL GETEX GETSET HDEL HEXPIRE HEXPIREAT HGETDEL HGETEX HINCRBY HINCRBYFLOAT HMSET HPERSIST HPEXPIRE HPEXPIREAT HSET HSETEX HSETNX INCR INCRBY INCRBYFLOAT LINSERT LMOVE LMPOP LPOP LPUSH LPUSHX LREM LSET LTRIM MOVE MSET MSETNX PERSIST PEXPIRE PEXPIREAT PFADD PFMERGE PSETEX RENAME RENAMENX RPOP RPOPLPUSH RPUSH RPUSHX SADD SDIFFSTORE SET SETBIT SETEX SETNX SETRANGE SINTERSTORE SMOVE SORT SPOP SREM SUNIONSTORE UNLINK XACK XADD XAUTOCLAIM XCLAIM XDEL XREADGROUP XSETID XTRIM ZADD ZDIFFSTORE ZINCRBY ZINTERSTORE ZMPOP ZPOPMAX ZPOPMIN ZRANGESTORE ZREM ZREMRANGEBYLEX ZREMRANGEBYRANK ZREMRANGEBYSCORE ZUNIONSTORE";
const ADMIN: &str = "BGREWRITEAOF BGSAVE FAILOVER FLUSHALL FLUSHDB REPLICAOF SAVE SHUTDOWN SLAVEOF SWAPDB";
const TRANSACTION: &str = "MULTI EXEC DISCARD WATCH UNWATCH";
const TAKEOVER: &str = "MONITOR SUBSCRIBE PSUBSCRIBE SSUBSCRIBE UNSUBSCRIBE PUNSUBSCRIBE SUNSUBSCRIBE SYNC PSYNC HELLO RESET QUIT REPLCONF";
const SCRIPTS: &str = "EVAL EVAL_RO EVALSHA EVALSHA_RO FCALL FCALL_RO";
/// Commands with subcommands: the name, its reads, its writes and why any other one is refused.
const FAMILIES: &[(&str, &str, &str, &str)] = &[
    (
        "ACL",
        "CAT USERS WHOAMI HELP",
        "SETUSER DELUSER LOAD SAVE LOG",
        "This ACL operation is unavailable in the console.",
    ),
    (
        "CLIENT",
        "ID INFO LIST GETNAME HELP",
        "KILL UNBLOCK PAUSE UNPAUSE",
        "This CLIENT operation can change connection behavior and is disabled in the console.",
    ),
    (
        "CLUSTER",
        "INFO NODES SHARDS SLOTS MYID MYSHARDID KEYSLOT COUNTKEYSINSLOT GETKEYSINSLOT COUNT-FAILURE-REPORTS REPLICAS SLAVES LINKS HELP",
        "ADDSLOTS ADDSLOTSRANGE BUMPEPOCH DELSLOTS DELSLOTSRANGE FAILOVER FLUSHSLOTS FORGET MEET REPLICATE RESET SAVECONFIG SET-CONFIG-EPOCH SETSLOT",
        "This CLUSTER operation is unavailable in the console.",
    ),
    ("COMMAND", "INFO DOCS LIST COUNT HELP", "", "This COMMAND operation is unavailable in the console."),
    (
        "CONFIG",
        "GET HELP",
        "SET REWRITE RESETSTAT",
        "CONFIG GET supports maxmemory, maxmemory-policy, databases, timeout and tcp-keepalive.",
    ),
    (
        "DEBUG",
        "",
        "OBJECT SDSLEN DIGEST HTSTATS",
        "Only DEBUG OBJECT, SDSLEN, DIGEST and HTSTATS are available in the console.",
    ),
    ("FUNCTION", "LIST STATS HELP", "FLUSH KILL DELETE", "Loading or executing functions is disabled in the console."),
    ("MEMORY", "DOCTOR MALLOC-STATS STATS USAGE HELP", "PURGE", "This MEMORY operation is unavailable in the console."),
    ("OBJECT", "ENCODING FREQ IDLETIME REFCOUNT HELP", "", "This OBJECT operation is unavailable in the console."),
    (
        "PUBSUB",
        "CHANNELS NUMPAT NUMSUB SHARDCHANNELS SHARDNUMSUB HELP",
        "",
        "This PUBSUB operation is unavailable in the console.",
    ),
    ("SCRIPT", "EXISTS HELP", "FLUSH KILL", "Loading or executing scripts is disabled in the console."),
    ("SLOWLOG", "GET LEN HELP", "RESET", "This SLOWLOG operation is unavailable in the console."),
    (
        "XGROUP",
        "",
        "CREATE CREATECONSUMER DESTROY DELCONSUMER SETID",
        "This XGROUP operation is unavailable in the console.",
    ),
    ("XINFO", "CONSUMERS GROUPS STREAM HELP", "", "This XINFO operation is unavailable in the console."),
];
const REDIS_FIXED: &str = "PING INFO SELECT";
pub(super) const MEMCACHED_READ: &str = "get gets mg me stats version";
pub(super) const MEMCACHED_WRITE: &str = "set add replace append prepend cas delete incr decr touch ms md ma flush_all";

pub(super) fn contains(words: &str, name: &str) -> bool {
    words.split_ascii_whitespace().any(|word| word == name)
}

pub(super) fn name(bytes: &[u8]) -> Option<String> {
    (!bytes.is_empty()
        && bytes.len() <= 48
        && bytes.iter().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(byte)))
    .then(|| bytes.iter().map(|byte| byte.to_ascii_uppercase() as char).collect())
}

/// Every command the console can run, as the names a confirmation list may hold.
pub(crate) fn commands(memcached: bool) -> Vec<String> {
    if memcached {
        let words = [MEMCACHED_READ, MEMCACHED_WRITE].into_iter().flat_map(str::split_ascii_whitespace);
        let mut names: Vec<_> = words.map(str::to_owned).collect();
        names.push("stats reset".into());
        names.sort_unstable();
        return names;
    }
    let single = [READS, WRITES, ADMIN, REDIS_FIXED, "COMMAND"].into_iter().flat_map(str::split_ascii_whitespace);
    let families = FAMILIES.iter().flat_map(|(command, reads, writes, _)| {
        [reads, writes]
            .into_iter()
            .flat_map(|words| words.split_ascii_whitespace())
            .map(move |sub| format!("{command} {sub}"))
    });
    let mut names: Vec<_> = single.map(str::to_owned).chain(families).collect();
    names.sort_unstable();
    names
}

/// What asks first until the user changes the list.
pub(crate) fn default_confirmations(memcached: bool) -> Vec<String> {
    if memcached {
        return ["delete", "flush_all", "md", "stats reset"].map(str::to_owned).into();
    }
    let families = FAMILIES.iter().flat_map(|(command, _, writes, _)| {
        writes
            .split_ascii_whitespace()
            .filter(move |sub| *command != "XGROUP" || !sub.starts_with("CREATE"))
            .map(move |sub| format!("{command} {sub}"))
    });
    let mut names: Vec<_> =
        ADMIN.split_ascii_whitespace().chain(["DEL", "UNLINK"]).map(str::to_owned).chain(families).collect();
    names.sort_unstable();
    names
}

/// A saved list in canonical spelling. None if any entry is not a command the console can run.
pub(crate) fn confirmation_list(value: &serde_json::Value, memcached: bool) -> Option<Vec<String>> {
    let known = commands(memcached);
    let mut names = value
        .as_array()?
        .iter()
        .map(|entry| {
            let entry = entry.as_str()?;
            known.iter().find(|name| name.eq_ignore_ascii_case(entry)).cloned()
        })
        .collect::<Option<Vec<_>>>()?;
    names.sort_unstable();
    names.dedup();
    Some(names)
}

pub(super) struct RedisRule {
    pub(super) label: String,
    pub(super) lookup: String,
    pub(super) fixed_read: bool,
    pub(super) may_write: bool,
    pub(super) select: Option<i32>,
}

pub(super) fn redis(args: &[Vec<u8>]) -> Result<RedisRule> {
    let refused = |message| Err(AppError::validation(message));
    let Some(command) = args.first().and_then(|word| name(word)) else {
        return refused("Enter a supported Redis or Valkey command name.");
    };
    let sub = args.get(1).and_then(|word| name(word)).unwrap_or_default();
    if let Some((_, reads, writes, message)) = FAMILIES.iter().find(|family| family.0 == command) {
        if command == "COMMAND" && args.len() == 1 {
            return Ok(RedisRule {
                label: command.clone(),
                lookup: command,
                fixed_read: false,
                may_write: false,
                select: None,
            });
        }
        let accepted = match (command.as_str(), sub.as_str()) {
            ("ACL", "LOG") => args.get(2).is_some_and(|word| word.eq_ignore_ascii_case(b"RESET")),
            ("CONFIG", "GET") => {
                args.len() >= 3
                    && args[2..].iter().all(|word| {
                        name(word).is_some_and(|value| {
                            contains("MAXMEMORY MAXMEMORY-POLICY DATABASES TIMEOUT TCP-KEEPALIVE", &value)
                        })
                    })
            }
            _ => true,
        };
        let read = contains(reads, &sub);
        if !accepted || !read && !contains(writes, &sub) {
            return refused(message);
        }
        return Ok(RedisRule {
            label: format!("{command} {sub}"),
            lookup: format!("{command}|{sub}"),
            fixed_read: false,
            may_write: !read,
            select: None,
        });
    }

    let fixed_read = contains(REDIS_FIXED, &command);
    let read = fixed_read || contains(READS, &command);
    let mut select = None;
    match command.as_str() {
        "AUTH" => return refused("Change the login in the connection profile. AUTH is disabled in the console."),
        "MODULE" | "SENTINEL" | "MIGRATE" => {
            return refused("This server administration command is unavailable in the console.");
        }
        "SELECT" => {
            select = args
                .get(1)
                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                .and_then(|text| text.parse::<i32>().ok())
                .filter(|db| *db >= 0 && args.len() == 2);
            if select.is_none() {
                return refused("Use SELECT with one nonnegative database number.");
            }
        }
        _ if contains(TAKEOVER, &command) => {
            return refused("This command takes over or changes the connection protocol.");
        }
        _ if contains(TRANSACTION, &command) => {
            return refused("Transactions and WATCH are disabled. Each console command runs on its own.");
        }
        _ if contains(SCRIPTS, &command) => {
            return refused("Scripts and functions can hide commands. Execution is disabled in the console.");
        }
        _ if read || contains(WRITES, &command) || contains(ADMIN, &command) => {}
        _ => return refused("This command is outside the console's supported command list."),
    }
    Ok(RedisRule { label: command.clone(), lookup: command, fixed_read, may_write: !read, select })
}

pub(super) fn marked_readonly(reply: &Reply, lookup: &str) -> bool {
    let Some([info]) = reply.items() else { return false };
    let Some(info) = info.items() else { return false };
    let matches = info.first().and_then(Reply::text).is_some_and(|name| name.eq_ignore_ascii_case(lookup));
    let Some(flags) = info.get(2).and_then(Reply::items) else { return false };
    matches
        && flags.iter().all(|flag| flag.text().is_some_and(|flag| flag != "write" && flag != "module"))
        && flags.iter().any(|flag| flag.text() == Some("readonly"))
}

pub(super) fn remember(args: &[Vec<u8>], memcached: bool) -> bool {
    if memcached {
        return super::memcached::request(args).is_ok();
    }
    let Some(command) = args.first().and_then(|arg| name(arg)) else { return false };
    !contains("ACL AUTH CONFIG HELLO MIGRATE MODULE SENTINEL", &command) && redis(args).is_ok()
}

pub(super) struct SuggestionSeed(pub(super) &'static str, pub(super) &'static str);

pub(super) const REDIS_SUGGESTIONS: &[SuggestionSeed] = &[
    SuggestionSeed("PING", "Check the connection"),
    SuggestionSeed("INFO", "Show server statistics"),
    SuggestionSeed("GET", "Read a string value"),
    SuggestionSeed("SET", "Store a string value"),
    SuggestionSeed("DEL", "Delete keys"),
    SuggestionSeed("SCAN", "Iterate through keys"),
    SuggestionSeed("HGETALL", "Read all fields in a hash"),
    SuggestionSeed("LRANGE", "Read a range of list entries"),
    SuggestionSeed("SMEMBERS", "Read all members of a set"),
    SuggestionSeed("SELECT", "Switch databases"),
    SuggestionSeed("TTL", "Read a key's remaining lifetime"),
    SuggestionSeed("TYPE", "Read the type of a key"),
    SuggestionSeed("DBSIZE", "Count keys in the selected database"),
    SuggestionSeed("FLUSHDB", "Clear the selected database"),
];

pub(super) const MEMCACHED_SUGGESTIONS: &[SuggestionSeed] = &[
    SuggestionSeed("get", "Read cached items"),
    SuggestionSeed("gets", "Read items and their CAS tokens"),
    SuggestionSeed("set", "Store an item"),
    SuggestionSeed("add", "Store an item only if the key is absent"),
    SuggestionSeed("delete", "Delete an item"),
    SuggestionSeed("mg", "Read an item using the meta protocol"),
    SuggestionSeed("stats", "Show server statistics"),
    SuggestionSeed("version", "Show the server version"),
    SuggestionSeed("flush_all", "Invalidate all cached items"),
];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::console::parse;

    #[test]
    fn rules_apply_to_parsed_names_subcommands_and_exact_server_flags() {
        let args = |source| parse::line(source).unwrap();
        let rule = redis(&args(r#"cOnFiG "\x53ET" maxmemory 123"#)).unwrap();
        assert_eq!(rule.label, "CONFIG SET");
        assert!(rule.may_write);
        assert!(redis(&args("GET FLUSHALL")).is_ok_and(|rule| rule.label == "GET"));
        for line in [
            "AUTH secret",
            "EVAL_RO run 0",
            "FCALL foo 0",
            "MONITOR",
            "CLIENT REPLY OFF",
            "WATCH key",
            "MULTI",
            "CONFIG GET *",
        ] {
            assert!(redis(&args(line)).is_err(), "{line}");
            assert!(!remember(&args(line), false), "{line}");
        }
        assert!(!remember(&args("ACL SETUSER u >secret"), false));
        assert!(remember(&args("GET hello"), false));
        let info = Reply::Array(vec![Reply::Array(vec![
            Reply::Text("object|encoding".into()),
            Reply::Number("3".into()),
            Reply::Array(vec![Reply::Text("readonly".into())]),
        ])]);
        let resp3 = Reply::Array(vec![Reply::Array(vec![
            Reply::Text("get".into()),
            Reply::Number("2".into()),
            Reply::Set(vec![Reply::Text("readonly".into()), Reply::Text("fast".into())]),
        ])]);
        assert!(marked_readonly(&resp3, "GET"));
        assert!(marked_readonly(&info, "OBJECT|ENCODING"));
        assert!(!marked_readonly(&info, "OBJECT|FREQ"));
        assert!(!marked_readonly(&Reply::Array(vec![Reply::Nil]), "GET"));
    }

    #[test]
    fn confirmation_lists_hold_only_commands_the_console_runs() {
        use serde_json::json;
        let redis_names = commands(false);
        assert!(redis_names.windows(2).all(|pair| pair[0] < pair[1]));
        for name in &redis_names {
            let line = match name.as_str() {
                "SELECT" => "SELECT 1".to_owned(),
                "ACL LOG" => "ACL LOG RESET".to_owned(),
                "CONFIG GET" => "CONFIG GET maxmemory".to_owned(),
                name => name.to_lowercase(),
            };
            assert_eq!(&redis(&parse::line(&line).unwrap()).unwrap().label, name);
        }
        for memcached in [false, true] {
            let defaults = default_confirmations(memcached);
            assert_eq!(confirmation_list(&json!(defaults), memcached).unwrap(), defaults);
        }
        let defaults = default_confirmations(false);
        for name in ["DEL", "UNLINK", "FLUSHALL", "FLUSHDB", "SHUTDOWN", "CONFIG SET", "XGROUP DESTROY", "ACL LOG"] {
            assert!(defaults.iter().any(|entry| entry == name), "{name}");
        }
        assert!(!defaults.iter().any(|name| name == "XGROUP CREATE" || name == "SET"));

        assert_eq!(confirmation_list(&json!(["set", "Config Set", "SET"]), false).unwrap(), ["CONFIG SET", "SET"]);
        assert_eq!(confirmation_list(&json!([]), false).unwrap(), Vec::<String>::new());
        assert_eq!(confirmation_list(&json!(["STATS RESET"]), true).unwrap(), ["stats reset"]);
        for bad in
            [json!(null), json!("DEL"), json!(["DEL", 1]), json!(["MONITOR"]), json!(["CONFIG"]), json!(["DEL key"])]
        {
            assert!(confirmation_list(&bad, false).is_none(), "{bad}");
        }
    }
}
