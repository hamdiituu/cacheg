pub(crate) mod memcached;
mod parse;
pub(crate) mod reply;
pub(crate) mod rules;

use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use self::reply::{Problem, Reply};
use crate::error::{AppError, Result};
use crate::keys::values::resp::{CancelSocket, Connection};
use crate::servers::{self, CONNECT_TIMEOUT};
use crate::storage::{ConnectionFields, ServerType};
use crate::util::new_id;

pub(crate) const SESSION_LIMIT: usize = 8;
const RUN_TIMEOUT: Duration = Duration::from_secs(30);
const CONFIRM_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Input {
    pub(crate) sequence: u32,
    line: String,
    confirmation: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum Output {
    Reply { database: Option<i32>, reply: Reply, remember: bool, failed: bool },
    Confirmation { token: String, command: String, connection: String },
    Failure { database: Option<i32>, message: String, remember: bool },
}

#[derive(Serialize)]
pub(crate) struct Suggestion {
    name: &'static str,
    description: String,
}

struct Confirmation {
    token: String,
    args: Vec<Vec<u8>>,
    database: Option<i32>,
    until: Instant,
}

impl Confirmation {
    fn matches(&self, input: Option<&str>, args: &[Vec<u8>], database: Option<i32>) -> bool {
        Some(self.token.as_str()) == input
            && self.args == args
            && self.database == database
            && self.until > Instant::now()
    }
}

struct Socket {
    connection: Connection,
    cancel: Arc<CancelSocket>,
}

struct State {
    database: Option<i32>,
    last_sequence: u32,
    busy: Option<Arc<CancelSocket>>,
    socket: Option<Socket>,
    confirmation: Option<Confirmation>,
    closed: bool,
}

pub(crate) struct Session(Arc<Mutex<State>>);

impl Session {
    pub(crate) fn new(kind: ServerType, database: i32) -> Result<Self> {
        if kind == ServerType::Hazelcast {
            return Err(AppError::validation("Hazelcast has no command console."));
        }
        if database < 0 || (kind == ServerType::Memcached && database != 0) {
            return Err(AppError::validation("Invalid console database."));
        }
        Ok(Self(Arc::new(Mutex::new(State {
            database: kind.supports_password().then_some(database),
            last_sequence: 0,
            busy: None,
            socket: None,
            confirmation: None,
            closed: false,
        }))))
    }

    pub(crate) fn busy(&self) -> bool {
        self.0.lock().unwrap().busy.is_some()
    }

    pub(crate) fn stop(&self, sequence: u32) {
        let mut state = self.0.lock().unwrap();
        if sequence < state.last_sequence {
            return;
        }
        state.last_sequence = sequence;
        state.confirmation = None;
        if let Some(cancel) = &state.busy {
            cancel.close();
        }
        state.socket = None;
    }

    /// `asks` holds the commands that need a confirmation, in canonical spelling.
    pub(crate) fn prepare(
        &self,
        input: Input,
        mut fields: ConnectionFields,
        address: String,
        asks: &[String],
    ) -> Prepared {
        let mut state = self.0.lock().unwrap();
        let database = state.database;
        let failure =
            |message: &str, remember| Prepared::Output(Output::Failure { database, message: message.into(), remember });
        if state.closed || input.sequence <= state.last_sequence {
            return failure("Command stopped.", false);
        }
        if state.busy.is_some() {
            return failure("This console is already running a command.", false);
        }
        state.last_sequence = input.sequence;
        let confirmation = state.confirmation.take();
        let args = match parse::line(&input.line) {
            Ok(args) if !args.is_empty() => args,
            Ok(_) => return failure("Enter a command.", false),
            Err(error) => return failure(&error.message, false),
        };
        let memcached = fields.server_type == ServerType::Memcached;
        let remember = rules::remember(&args, memcached);
        let command = if memcached {
            memcached::request(&args).map(Command::Memcached)
        } else {
            rules::redis(&args).map(Command::Redis)
        };
        let command = match command {
            Ok(command) => command,
            Err(error) => return failure(&error.message, remember),
        };
        let (label, may_write) = match &command {
            Command::Redis(rule) => (&rule.label, rule.may_write),
            Command::Memcached(request) => (&request.label, !request.read),
        };
        if fields.read_only && may_write {
            return failure("This command is disabled on a read-only connection.", remember);
        }
        if input.confirmation.is_some() {
            if !confirmation.is_some_and(|proof| proof.matches(input.confirmation.as_deref(), &args, database)) {
                return failure(
                    "The confirmation expired or does not match this exact command and connection.",
                    remember,
                );
            }
        } else if asks.contains(label) {
            let token = new_id();
            let command = label.clone();
            state.confirmation =
                Some(Confirmation { token: token.clone(), args, database, until: Instant::now() + CONFIRM_TIMEOUT });
            return Prepared::Output(Output::Confirmation { token, command, connection: fields.name });
        }

        fields.database = database.unwrap_or_default();
        let socket = state.socket.take();
        let cancel = socket.as_ref().map(|socket| socket.cancel.clone()).unwrap_or_default();
        state.busy = Some(cancel.clone());
        Prepared::Job(Box::new(Job {
            state: self.0.clone(),
            socket,
            cancel,
            command,
            fields,
            address,
            args,
            database,
            remember,
        }))
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let mut state = self.0.lock().unwrap();
        state.closed = true;
        if let Some(cancel) = &state.busy {
            cancel.close();
        }
        state.socket = None;
        state.confirmation = None;
    }
}

enum Command {
    Redis(rules::RedisRule),
    Memcached(memcached::Request),
}

pub(crate) enum Prepared {
    Output(Output),
    Job(Box<Job>),
}

pub(crate) struct Job {
    state: Arc<Mutex<State>>,
    socket: Option<Socket>,
    cancel: Arc<CancelSocket>,
    command: Command,
    fields: ConnectionFields,
    address: String,
    args: Vec<Vec<u8>>,
    database: Option<i32>,
    remember: bool,
}

impl Job {
    pub(crate) async fn run(
        self: Box<Self>,
        credential: impl Future<Output = Result<Option<String>>>,
    ) -> Result<Output> {
        let secret = if self.socket.is_none() && !self.cancel.is_closed() { credential.await } else { Ok(None) };
        tokio::task::spawn_blocking(move || self.execute(secret)).await.map_err(|_| servers::dropped())
    }

    fn execute(mut self, secret: Result<Option<String>>) -> Output {
        let socket = self.socket.take().map(Ok).unwrap_or_else(|| {
            let secret = secret?;
            connect(&self.cancel, &self.fields, &self.address, secret.as_deref())
                .map(|connection| Socket { connection, cancel: self.cancel.clone() })
        });
        let (mut socket, output) = match socket {
            Ok(mut socket) => {
                let (output, keep) = self.exchange(&mut socket.connection);
                (keep.then_some(socket), output)
            }
            Err(error) if !self.cancel.is_closed() => (None, self.failure(&error.message)),
            Err(_) => (None, self.failure("Command stopped.")),
        };
        let mut state = self.state.lock().unwrap();
        state.busy = None;
        state.database = self.database;
        if !state.closed && !self.cancel.is_closed() {
            state.socket = socket.take();
        }
        output
    }

    fn exchange(&mut self, socket: &mut Connection) -> (Output, bool) {
        let mut may_write;
        let mut selected = None;
        if self.cancel.is_closed() {
            return (self.failure("Command stopped."), false);
        }
        let result = match &self.command {
            Command::Redis(rule) => {
                may_write = rule.may_write;
                if self.fields.read_only && !rule.fixed_read {
                    let metadata =
                        reply::redis(socket, redis::cmd("COMMAND").arg("INFO").arg(&rule.lookup), CONNECT_TIMEOUT);
                    match metadata {
                        Ok(ref metadata) if rules::marked_readonly(metadata, &rule.lookup) => may_write = false,
                        metadata => {
                            return (
                                self.failure(if self.cancel.is_closed() {
                                    "Command stopped."
                                } else {
                                    "The server did not identify this command as read-only. It was not sent."
                                }),
                                metadata.is_ok(),
                            );
                        }
                    }
                }
                if self.cancel.is_closed() {
                    return (self.failure("Command stopped."), false);
                }
                let mut command = redis::cmd(&rule.lookup.split('|').next().unwrap_or_default().to_ascii_uppercase());
                command.arg(&self.args[1..]);
                selected = rule.select;
                reply::redis(socket, &command, RUN_TIMEOUT)
            }
            Command::Memcached(request) => {
                may_write = !request.read;
                reply::memcached(socket, &request.bytes, RUN_TIMEOUT, |reader| request.response(reader))
            }
        };

        match result {
            Ok(reply) => {
                if reply.text() == Some("OK") && selected.is_some() {
                    self.database = selected;
                }
                (
                    Output::Reply { database: self.database, failed: reply.failed(), reply, remember: self.remember },
                    true,
                )
            }
            Err(problem) => {
                let cut = matches!(problem, Problem::Limit);
                let stopped = self.cancel.is_closed();
                let message = match (cut, stopped, may_write) {
                    (true, _, true) => "Reply cut at the console limit. Write result is unknown.",
                    (true, _, false) => "Reply cut at the console limit.",
                    (_, true, true) => "Command stopped. Write result is unknown.",
                    (_, true, false) => "Command stopped.",
                    (_, _, true) => "The connection or reply was lost. Write result is unknown.",
                    _ => "The connection or reply was lost.",
                };
                (self.failure(message), false)
            }
        }
    }

    fn failure(&self, message: &str) -> Output {
        Output::Failure { database: self.database, message: message.into(), remember: self.remember }
    }
}

fn connect(
    cancel: &CancelSocket,
    fields: &ConnectionFields,
    address: &str,
    secret: Option<&str>,
) -> Result<Connection> {
    let factory = cancel.factory();
    if fields.server_type == ServerType::Memcached {
        return factory.open(address, false, false, None);
    }
    let mut socket = factory.connect(fields, secret)?;
    // An ACL or older server may decline RESP3. A complete error keeps RESP2 in sync.
    reply::redis(&mut socket, redis::cmd("HELLO").arg(3), CONNECT_TIMEOUT).map_err(|_| servers::dropped())?;
    Ok(socket)
}

pub(crate) async fn suggestions(
    mut fields: ConnectionFields,
    credential: impl Future<Output = Result<Option<String>>>,
) -> Vec<Suggestion> {
    let seed = if fields.server_type == ServerType::Memcached {
        rules::MEMCACHED_SUGGESTIONS
    } else {
        rules::REDIS_SUGGESTIONS
    };
    let list = |seed: &[rules::SuggestionSeed]| {
        seed.iter().map(|entry| Suggestion { name: entry.0, description: entry.1.into() }).collect()
    };
    if !fields.server_type.supports_password() {
        return list(seed);
    }
    let Ok(secret) = credential.await else { return list(seed) };
    fields.database = 0;
    let cancel = CancelSocket::default();
    let factory = cancel.factory();
    tokio::task::spawn_blocking(move || {
        let mut fallback: Vec<Suggestion> = list(seed);
        let Ok(mut socket) = factory.connect(&fields, secret.as_deref()) else { return fallback };
        let mut command = redis::cmd("COMMAND");
        command.arg("DOCS");
        command.arg(seed.iter().map(|entry| entry.0).collect::<Vec<_>>());
        if let Ok(reply) = reply::redis(&mut socket, &command, CONNECT_TIMEOUT)
            && let Some(entries) = reply.pairs()
        {
            for (name, fields) in entries {
                let Some(item) = fallback
                    .iter_mut()
                    .find(|item| name.text().is_some_and(|name| name.eq_ignore_ascii_case(item.name)))
                else {
                    continue;
                };
                let Some(summary) = fields
                    .pairs()
                    .and_then(|pairs| pairs.into_iter().find(|(key, _)| key.text() == Some("summary")))
                    .and_then(|(_, summary)| summary.text())
                else {
                    continue;
                };
                if !summary.is_empty() && summary.len() <= 240 && !summary.chars().any(char::is_control) {
                    item.description = summary.to_owned();
                }
            }
        }
        fallback
    })
    .await
    .unwrap_or_else(|_| list(seed))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fields() -> ConnectionFields {
        serde_json::from_value(serde_json::json!({
            "name":"Fixture","groupId":null,"color":null,"serverType":"redis","host":"127.0.0.1","port":6379,
            "username":"","tls":false,"caFile":null,"tlsInsecure":false,"database":0,"clusterName":"","readOnly":false,
        }))
        .unwrap()
    }

    #[test]
    fn confirmations_bind_exact_bytes_to_one_session_and_one_attempt() {
        let session = Session::new(ServerType::Redis, 0).unwrap();
        let other = Session::new(ServerType::Redis, 0).unwrap();
        let prepare = |session: &Session, sequence, line: &str, confirmation| {
            session.prepare(
                Input { sequence, line: line.into(), confirmation },
                fields(),
                "127.0.0.1:6379".into(),
                &["FLUSHDB".into()],
            )
        };
        let challenge = |sequence| match prepare(&session, sequence, "FLUSHDB", None) {
            Prepared::Output(Output::Confirmation { token, command, connection }) => {
                assert_eq!((command.as_str(), connection.as_str()), ("FLUSHDB", "Fixture"));
                token
            }
            _ => panic!("confirmation required"),
        };
        let token = challenge(1);
        assert!(matches!(prepare(&other, 1, "FLUSHDB", Some(token.clone())), Prepared::Output(Output::Failure { .. })));
        assert!(matches!(
            prepare(&session, 2, "FLUSHDB ASYNC", Some(token.clone())),
            Prepared::Output(Output::Failure { .. })
        ));
        assert!(matches!(prepare(&session, 3, "FLUSHDB", Some(token)), Prepared::Output(Output::Failure { .. })));
        let token = challenge(4);
        assert!(matches!(prepare(&session, 5, "FLUSHDB", Some(token)), Prepared::Job(_)));
    }

    #[test]
    fn stop_before_dispatch_fences_the_same_command() {
        let session = Session::new(ServerType::Redis, 4).unwrap();
        session.stop(2);
        for sequence in [1, 2] {
            let input = Input { sequence, line: "SET key abc".into(), confirmation: None };
            assert!(matches!(
                session.prepare(input, fields(), String::new(), &[]),
                Prepared::Output(Output::Failure { remember: false, .. })
            ));
        }
    }

    #[test]
    fn the_list_decides_what_asks_and_never_what_may_run() {
        let run = |line: &str, read_only, memcached, asks: &[&str]| {
            let mut fields = fields();
            fields.read_only = read_only;
            if memcached {
                fields.server_type = ServerType::Memcached;
            }
            let session = Session::new(fields.server_type, 0).unwrap();
            let asks: Vec<_> = asks.iter().map(|name| name.to_string()).collect();
            match session.prepare(
                Input { sequence: 1, line: line.into(), confirmation: None },
                fields,
                String::new(),
                &asks,
            ) {
                Prepared::Job(_) => "runs",
                Prepared::Output(Output::Confirmation { .. }) => "asks",
                Prepared::Output(_) => "refused",
            }
        };
        assert_eq!(run("del key", false, false, &["DEL"]), "asks");
        assert_eq!(run("del key", false, false, &[]), "runs");
        assert_eq!(run("FLUSHALL", false, false, &[]), "runs");
        assert_eq!(run("config set maxmemory 0", false, false, &["CONFIG SET"]), "asks");
        assert_eq!(run("CONFIG RESETSTAT", false, false, &["CONFIG SET"]), "runs");
        assert_eq!(run("GET key", true, false, &["GET"]), "asks");
        assert_eq!(run("MONITOR", false, false, &[]), "refused");
        assert_eq!(run("delete key", false, true, &["delete"]), "asks");
        assert_eq!(run("stats reset", false, true, &["stats"]), "runs");
        for (line, memcached) in
            [("FLUSHALL", false), ("DEL key", false), ("XGROUP CREATE a b 0", false), ("flush_all", true)]
        {
            for asks in [&[][..], &["FLUSHALL", "DEL", "XGROUP CREATE", "flush_all"]] {
                assert_eq!(run(line, true, memcached, asks), "refused", "{line}");
            }
        }
    }
}
