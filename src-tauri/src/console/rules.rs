use super::reply::Reply;
use crate::error::{AppError, Result};

const READS: &str = "HEXPIRETIME HPEXPIRETIME HPTTL HTTL JSON.ARRLEN JSON.GET JSON.MGET JSON.OBJKEYS JSON.OBJLEN JSON.STRLEN JSON.TYPE LASTSAVE LCS ROLE VCARD VDIM VEMB VGETATTR VINFO VISMEMBER VLINKS VRANDMEMBER VSIM BITCOUNT BITPOS DBSIZE DUMP ECHO EXISTS EXPIRETIME GEODIST GEOHASH GEOPOS GEOSEARCH GET GETBIT GETRANGE HEXISTS HGET HGETALL HKEYS HLEN HMGET HRANDFIELD HSCAN HSTRLEN HVALS KEYS LINDEX LLEN LPOS LRANGE MGET PEXPIRETIME PTTL RANDOMKEY SCAN SCARD SDIFF SINTER SINTERCARD SISMEMBER SMEMBERS SMISMEMBER SORT_RO SRANDMEMBER SSCAN STRLEN SUNION TIME TTL TYPE XINFO XLEN XPENDING XRANGE XREAD XREVRANGE ZCARD ZCOUNT ZDIFF ZINTER ZINTERCARD ZLEXCOUNT ZMSCORE ZRANDMEMBER ZRANGE ZRANGEBYLEX ZRANGEBYSCORE ZRANK ZREVRANGE ZREVRANGEBYLEX ZREVRANGEBYSCORE ZREVRANK ZSCAN ZSCORE ZUNION";
const WRITES: &str = "JSON.ARRAPPEND JSON.ARRINSERT JSON.ARRPOP JSON.ARRTRIM JSON.CLEAR JSON.DEL JSON.MERGE JSON.MSET JSON.NUMINCRBY JSON.SET JSON.STRAPPEND JSON.TOGGLE PUBLISH SPUBLISH VADD VREM VSETATTR WAIT APPEND BITFIELD BITFIELD_RO BITOP BLMOVE BLMPOP BLPOP BRPOP BRPOPLPUSH BZMPOP BZPOPMAX BZPOPMIN COPY DECR DECRBY DEL EXPIRE EXPIREAT GEOADD GEOSEARCHSTORE GETDEL GETEX GETSET HDEL HEXPIRE HEXPIREAT HGETDEL HGETEX HINCRBY HINCRBYFLOAT HMSET HPERSIST HPEXPIRE HPEXPIREAT HSET HSETEX HSETNX INCR INCRBY INCRBYFLOAT LINSERT LMOVE LMPOP LPOP LPUSH LPUSHX LREM LSET LTRIM MOVE MSET MSETNX PERSIST PEXPIRE PEXPIREAT PFADD PFCOUNT PFMERGE PSETEX RENAME RENAMENX RPOP RPOPLPUSH RPUSH RPUSHX SADD SDIFFSTORE SET SETBIT SETEX SETNX SETRANGE SINTERSTORE SMOVE SORT SPOP SREM SUNIONSTORE TOUCH UNLINK XACK XADD XAUTOCLAIM XCLAIM XDEL XGROUP XREADGROUP XSETID XTRIM ZADD ZDIFFSTORE ZINCRBY ZINTERSTORE ZMPOP ZPOPMAX ZPOPMIN ZRANGESTORE ZREM ZREMRANGEBYLEX ZREMRANGEBYRANK ZREMRANGEBYSCORE ZUNIONSTORE";
const ADMIN: &str = "BGREWRITEAOF BGSAVE FAILOVER FLUSHALL FLUSHDB REPLICAOF SAVE SHUTDOWN SLAVEOF SWAPDB";
const TRANSACTION: &str = "MULTI EXEC DISCARD WATCH UNWATCH";
const TAKEOVER: &str = "MONITOR SUBSCRIBE PSUBSCRIBE SSUBSCRIBE UNSUBSCRIBE PUNSUBSCRIBE SUNSUBSCRIBE SYNC PSYNC HELLO RESET QUIT REPLCONF";
const SCRIPTS: &str = "EVAL EVAL_RO EVALSHA EVALSHA_RO FCALL FCALL_RO";
const FAMILY: &str =
    "ACL CLIENT CLUSTER COMMAND CONFIG DEBUG FUNCTION OBJECT MEMORY PUBSUB SCRIPT SLOWLOG XGROUP XINFO";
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

pub(super) struct RedisRule {
    pub(super) label: String,
    pub(super) lookup: String,
    pub(super) fixed_read: bool,
    pub(super) may_write: bool,
    pub(super) confirm: bool,
    pub(super) select: Option<i32>,
}

pub(super) fn redis(args: &[Vec<u8>]) -> Result<RedisRule> {
    let refused = |message| Err(AppError::validation(message));
    let Some(command) = args.first().and_then(|word| name(word)) else {
        return refused("Enter a supported Redis or Valkey command name.");
    };
    let sub = args.get(1).and_then(|word| name(word));
    let sub = sub.as_deref().unwrap_or_default();
    let has_sub = contains(FAMILY, &command);
    let label = if has_sub { format!("{command} {sub}") } else { command.clone() };
    let lookup = if has_sub { format!("{command}|{sub}") } else { command.clone() };
    let mut read = contains(READS, &command);
    let mut confirm = contains(ADMIN, &command);
    let fixed_read = contains(REDIS_FIXED, &command);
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
        "CLIENT" => match sub {
            "ID" | "INFO" | "LIST" | "GETNAME" | "HELP" => read = true,
            "KILL" | "UNBLOCK" | "PAUSE" | "UNPAUSE" => confirm = true,
            _ => {
                return refused("This CLIENT operation can change connection behavior and is disabled in the console.");
            }
        },
        "ACL" => match sub {
            "CAT" | "USERS" | "WHOAMI" | "HELP" => read = true,
            "SETUSER" | "DELUSER" | "LOAD" | "SAVE" => confirm = true,
            "LOG" if args.get(2).is_some_and(|word| word.eq_ignore_ascii_case(b"RESET")) => confirm = true,
            _ => return refused("This ACL operation is unavailable in the console."),
        },
        "CONFIG" => match sub {
            "SET" | "REWRITE" | "RESETSTAT" => confirm = true,
            "GET"
                if args.len() >= 3
                    && args[2..].iter().all(|word| {
                        name(word).is_some_and(|value| {
                            contains("MAXMEMORY MAXMEMORY-POLICY DATABASES TIMEOUT TCP-KEEPALIVE", &value)
                        })
                    }) =>
            {
                read = true
            }
            "HELP" => read = true,
            _ => {
                return refused(
                    "CONFIG GET supports maxmemory, maxmemory-policy, databases, timeout and tcp-keepalive.",
                );
            }
        },
        "CLUSTER" => match sub {
            "INFO"
            | "NODES"
            | "SHARDS"
            | "SLOTS"
            | "MYID"
            | "MYSHARDID"
            | "KEYSLOT"
            | "COUNTKEYSINSLOT"
            | "GETKEYSINSLOT"
            | "COUNT-FAILURE-REPORTS"
            | "REPLICAS"
            | "SLAVES"
            | "LINKS"
            | "HELP" => read = true,
            "ADDSLOTS" | "ADDSLOTSRANGE" | "BUMPEPOCH" | "DELSLOTS" | "DELSLOTSRANGE" | "FAILOVER" | "FLUSHSLOTS"
            | "FORGET" | "MEET" | "REPLICATE" | "RESET" | "SAVECONFIG" | "SET-CONFIG-EPOCH" | "SETSLOT" => {
                confirm = true
            }
            _ => return refused("This CLUSTER operation is unavailable in the console."),
        },
        "SCRIPT" => match sub {
            "EXISTS" | "HELP" => read = true,
            "FLUSH" | "KILL" => confirm = true,
            _ => return refused("Loading or executing scripts is disabled in the console."),
        },
        "FUNCTION" => match sub {
            "LIST" | "STATS" | "HELP" => read = true,
            "FLUSH" | "KILL" | "DELETE" => confirm = true,
            _ => return refused("Loading or executing functions is disabled in the console."),
        },
        "DEBUG" => match sub {
            "OBJECT" | "SDSLEN" | "DIGEST" | "HTSTATS" => confirm = true,
            _ => return refused("Only DEBUG OBJECT, SDSLEN, DIGEST and HTSTATS are available in the console."),
        },
        "COMMAND" if args.len() == 1 => {
            return Ok(RedisRule {
                label: command.clone(),
                lookup: command,
                fixed_read: false,
                may_write: false,
                confirm: false,
                select,
            });
        }
        "COMMAND" => match sub {
            "INFO" | "DOCS" | "LIST" | "COUNT" | "HELP" => read = true,
            _ => return refused("This COMMAND operation is unavailable in the console."),
        },
        "OBJECT" => match sub {
            "ENCODING" | "FREQ" | "IDLETIME" | "REFCOUNT" | "HELP" => read = true,
            _ => return refused("This OBJECT operation is unavailable in the console."),
        },
        "MEMORY" => match sub {
            "DOCTOR" | "MALLOC-STATS" | "STATS" | "USAGE" | "HELP" => read = true,
            "PURGE" => confirm = true,
            _ => return refused("This MEMORY operation is unavailable in the console."),
        },
        "PUBSUB" => match sub {
            "CHANNELS" | "NUMPAT" | "NUMSUB" | "SHARDCHANNELS" | "SHARDNUMSUB" | "HELP" => read = true,
            _ => return refused("This PUBSUB operation is unavailable in the console."),
        },
        "SLOWLOG" => match sub {
            "GET" | "LEN" | "HELP" => read = true,
            "RESET" => confirm = true,
            _ => return refused("This SLOWLOG operation is unavailable in the console."),
        },
        "XGROUP" => match sub {
            "DESTROY" | "DELCONSUMER" | "SETID" => confirm = true,
            "CREATE" | "CREATECONSUMER" => {}
            _ => return refused("This XGROUP operation is unavailable in the console."),
        },
        "XINFO" => match sub {
            "CONSUMERS" | "GROUPS" | "STREAM" | "HELP" => read = true,
            _ => return refused("This XINFO operation is unavailable in the console."),
        },
        _ if contains(TAKEOVER, &command) => {
            return refused("This command takes over or changes the connection protocol.");
        }
        _ if contains(TRANSACTION, &command) => {
            return refused("Transactions and WATCH are disabled. Each console command runs on its own.");
        }
        _ if contains(SCRIPTS, &command) => {
            return refused("Scripts and functions can hide commands. Execution is disabled in the console.");
        }
        _ if read || confirm || fixed_read || contains(WRITES, &command) => {}
        _ => return refused("This command is outside the console's supported command list."),
    }
    Ok(RedisRule { label, lookup, fixed_read, may_write: !read && !fixed_read, confirm, select })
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
        assert!(rule.confirm);
        assert!(redis(&args("GET FLUSHALL")).is_ok_and(|rule| !rule.confirm));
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
}
