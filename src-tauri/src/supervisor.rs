//! One task owns each live client. A watch channel shares the first result with
//! concurrent callers. Removing a slot invalidates that task before it can publish again.
use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::{Mutex as AsyncMutex, Semaphore, watch};

use crate::audit::{AuditContext, AuditService};
use crate::console;
use crate::error::{AppError, Category, Result};
use crate::ipc::Emit;
use crate::keys::{Listing, ListingHandle, Page, ReadClient, Search, paged, values};
use crate::servers::{self, CONNECT_TIMEOUT, PROBE_TIMEOUT, ServerDetails};
use crate::storage::ConnectionFields;
use crate::util::now_ms;

const MAX_CONNECTIONS: usize = 10;
const MAX_KEY_SESSIONS: usize = 32;
const PROBE_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum State<'a> {
    Disconnected {
        #[serde(rename = "idleSeconds", skip_serializing_if = "Option::is_none")]
        idle_seconds: Option<u64>,
    },
    Connecting,
    Connected {
        server: &'a ServerDetails,
        #[serde(rename = "connectedAt")]
        connected_at: i64,
    },
    Error {
        error: &'a AppError,
        #[serde(rename = "durationMs")]
        duration_ms: u64,
    },
}

type Outcome = Option<Result<ServerDetails>>;
type Attempt = watch::Receiver<Outcome>;
type Cancel = watch::Sender<()>;

struct Slot {
    generation: u64,
    cancel: Cancel,
    listings: HashMap<String, ListingHandle>,
    consoles: HashMap<String, console::Session>,
    values: HashMap<String, (values::Handle, values::write::Snapshot)>,
    write_transport: Arc<AsyncMutex<()>>,
    key_requests: Arc<AsyncMutex<Option<ReadClient>>>,
    preview_requests: Arc<AsyncMutex<Option<ReadClient>>>,
    outcome: watch::Sender<Outcome>,
    last_used: Instant,
    connected_at: i64,
}

impl Slot {
    fn current_state(&self) -> Value {
        match self.outcome.borrow().as_ref() {
            Some(Ok(server)) => json!(State::Connected { server, connected_at: self.connected_at }),
            _ => json!(State::Connecting),
        }
    }
}

#[derive(Default)]
struct Slots {
    closed: bool,
    connections: HashMap<String, Slot>,
    tests: HashMap<String, Cancel>,
    transports: HashMap<String, Weak<AsyncMutex<()>>>,
}

pub struct Supervisor {
    slots: Mutex<Slots>,
    generation: AtomicU64,
    idle_seconds: AtomicU64,
    emit: Emit,
    audit: Arc<AuditService>,
    capacity: Semaphore,
}

impl Supervisor {
    pub fn new(emit: Emit, audit: Arc<AuditService>, idle_seconds: u64) -> Arc<Self> {
        Arc::new(Self {
            slots: Mutex::default(),
            generation: AtomicU64::new(0),
            idle_seconds: AtomicU64::new(idle_seconds),
            emit,
            audit,
            capacity: Semaphore::new(MAX_CONNECTIONS),
        })
    }

    pub fn connect(
        self: &Arc<Self>,
        id: &str,
        fields: ConnectionFields,
        credential: impl Future<Output = Result<Option<String>>> + Send + 'static,
    ) -> Result<Attempt> {
        let mut slots = self.slots.lock().unwrap();
        if slots.closed {
            return Err(servers::cancelled());
        }
        if let Some(slot) = slots.connections.get_mut(id) {
            slot.last_used = Instant::now();
            if slot.outcome.borrow().as_ref().is_some_and(Result::is_ok) {
                (self.emit)("cacheg:event:connection-state", json!({ "id": id, "state": slot.current_state() }));
            }
            return Ok(slot.outcome.subscribe());
        }
        if slots.connections.len() + slots.tests.len() >= MAX_CONNECTIONS {
            let error = AppError::new(
                Category::ConnectionLimit,
                "The ten-connection limit is reached. Disconnect a profile or wait for a test to finish.",
            );
            self.emit(id, State::Error { error: &error, duration_ms: 0 });
            return Err(error);
        }
        // A replacement waits for the previous task to drop its transport.
        slots.transports.retain(|_, transport| transport.strong_count() != 0);
        let transport = slots.transports.get(id).and_then(Weak::upgrade).unwrap_or_default();
        slots.transports.insert(id.into(), Arc::downgrade(&transport));
        let generation = self.generation.fetch_add(1, Ordering::Relaxed);
        let (cancel, mut cancelled) = watch::channel(());
        let (outcome, attempt) = watch::channel(None);
        slots.connections.insert(
            id.into(),
            Slot {
                generation,
                cancel,
                outcome,
                last_used: Instant::now(),
                connected_at: 0,
                listings: HashMap::new(),
                consoles: HashMap::new(),
                values: HashMap::new(),
                write_transport: Arc::default(),
                key_requests: Arc::default(),
                preview_requests: Arc::default(),
            },
        );
        self.emit(id, State::Connecting);

        let supervisor = self.clone();
        let id = id.to_owned();
        tokio::spawn(async move {
            // Cancellation drops the driver future or live client at any await point.
            tokio::select! {
                biased;
                _ = cancelled.changed() => {},
                _ = async {
                    let _transport = transport.lock().await;
                    let _permit = supervisor.capacity.acquire().await.expect("capacity semaphore stays open");
                    supervisor.serve(&id, generation, fields, credential).await;
                } => {},
            }
        });
        Ok(attempt)
    }

    async fn serve(
        &self,
        id: &str,
        generation: u64,
        fields: ConnectionFields,
        credential: impl Future<Output = Result<Option<String>>>,
    ) {
        let began = Instant::now();
        let opened = tokio::time::timeout(CONNECT_TIMEOUT, async { servers::open(&fields, credential.await?).await })
            .await
            .unwrap_or_else(|_| Err(servers::timeout()));
        let (mut client, mut details) = match opened {
            Ok(opened) => opened,
            Err(error) => {
                self.fail(id, generation, error, servers::elapsed_ms(began));
                return;
            }
        };
        if !self.online(id, generation, &details) {
            return;
        }
        loop {
            tokio::time::sleep(PROBE_INTERVAL).await;
            if self.close_if_idle(id, generation) {
                return;
            }
            if tokio::time::timeout(PROBE_TIMEOUT, client.probe()).await.is_ok_and(|probe| probe.is_ok()) {
                continue;
            }
            let dropped_at = Instant::now();
            let recovered = matches!(client, servers::Client::Hazelcast(_))
                && self.publish(id, generation, State::Connecting, None)
                && client.recover(&mut details).await.is_ok();
            if !recovered {
                let error = servers::dropped();
                if self.fail(id, generation, error.clone(), servers::elapsed_ms(dropped_at)) {
                    self.audit.run(self.automatic(id, "Server connection dropped"), || Err::<(), _>(error)).ok();
                }
                return;
            }
            if !self.online(id, generation, &details) {
                return;
            }
        }
    }

    fn online(&self, id: &str, generation: u64, details: &ServerDetails) -> bool {
        self.publish(
            id,
            generation,
            State::Connected { server: details, connected_at: now_ms() },
            Some(Ok(details.clone())),
        )
    }

    fn publish(&self, id: &str, generation: u64, state: State<'_>, outcome: Outcome) -> bool {
        let mut slots = self.slots.lock().unwrap();
        let Some(slot) = slots.connections.get_mut(id).filter(|slot| slot.generation == generation) else {
            return false;
        };
        if let State::Connected { connected_at, .. } = &state {
            slot.connected_at = *connected_at;
            slot.last_used = Instant::now();
        } else {
            slot.listings.clear();
            slot.values.clear();
            slot.consoles.clear();
            slot.key_requests = Arc::default();
        }
        self.emit(id, state);
        slot.outcome.send_replace(outcome);
        true
    }

    fn fail(&self, id: &str, generation: u64, mut error: AppError, duration_ms: u64) -> bool {
        let mut slots = self.slots.lock().unwrap();
        if slots.connections.get(id).is_none_or(|slot| slot.generation != generation) {
            return false;
        }
        let slot = slots.connections.remove(id).unwrap();
        error.duration_ms = Some(duration_ms);
        self.emit(id, State::Error { error: &error, duration_ms });
        slot.outcome.send_replace(Some(Err(error)));
        true
    }

    fn automatic(&self, id: &str, summary: &str) -> AuditContext {
        AuditContext {
            connection_id: Some(id.into()),
            origin: "system",
            ..AuditContext::new("connection", "connection.disconnect", "connection", summary)
        }
    }

    fn close_if_idle(&self, id: &str, generation: u64) -> bool {
        let mut slots = self.slots.lock().unwrap();
        let Some(slot) = slots.connections.get(id).filter(|slot| slot.generation == generation) else { return true };
        let seconds = self.idle_seconds.load(Ordering::Relaxed);
        if seconds != 0
            && slot.last_used.elapsed() >= Duration::from_secs(seconds)
            && !slot.consoles.values().any(console::Session::busy)
        {
            slots.connections.remove(id);
            self.emit(id, State::Disconnected { idle_seconds: Some(seconds) });
            drop(slots);
            self.audit.run(self.automatic(id, "Close idle connection"), || Ok(())).ok();
            return true;
        }
        false
    }

    pub fn disconnect(&self, id: &str) {
        let mut slots = self.slots.lock().unwrap();
        slots.connections.remove(id);
        self.emit(id, State::Disconnected { idle_seconds: None });
    }

    pub fn connection_states(&self) -> Vec<Value> {
        self.slots
            .lock()
            .unwrap()
            .connections
            .iter()
            .map(|(id, slot)| json!({ "id": id, "state": slot.current_state() }))
            .collect()
    }

    pub fn clear_page_sessions(&self) {
        for slot in self.slots.lock().unwrap().connections.values_mut() {
            slot.listings.clear();
            slot.values.clear();
            slot.consoles.clear();
        }
    }

    pub fn close_all(&self) {
        let mut slots = self.slots.lock().unwrap();
        slots.closed = true;
        slots.tests.clear();
        for (id, _) in slots.connections.drain() {
            self.emit(&id, State::Disconnected { idle_seconds: None });
        }
    }

    pub fn set_idle_seconds(&self, seconds: u64) {
        if self.idle_seconds.swap(seconds, Ordering::Relaxed) == seconds {
            return;
        }
        for slot in self.slots.lock().unwrap().connections.values_mut() {
            slot.last_used = Instant::now();
        }
    }

    pub async fn test(
        &self,
        id: &str,
        fields: ConnectionFields,
        credential: impl Future<Output = Result<Option<String>>>,
    ) -> Result<ServerDetails> {
        let (cancel, mut cancelled) = watch::channel(());
        {
            let mut slots = self.slots.lock().unwrap();
            if slots.closed {
                return Err(servers::cancelled());
            }
            if slots.tests.contains_key(id) {
                return Err(AppError::validation("A test with this request ID is already running."));
            }
            if slots.connections.len() + slots.tests.len() >= MAX_CONNECTIONS {
                return Err(AppError::new(
                    Category::ConnectionLimit,
                    "The ten-connection limit is reached. Disconnect a profile or wait for a test to finish.",
                ));
            }
            slots.tests.insert(id.into(), cancel);
        }
        struct Cleanup<'a>(&'a Supervisor, &'a str);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                self.0.slots.lock().unwrap().tests.remove(self.1);
            }
        }
        let _cleanup = Cleanup(self, id);
        let started = Instant::now();
        let result = tokio::select! {
            biased;
            _ = cancelled.changed() => Err(servers::cancelled()),
            tested = tokio::time::timeout(CONNECT_TIMEOUT, async {
                let _permit = self.capacity.acquire().await.expect("capacity semaphore stays open");
                let (_, details) = servers::open(&fields, credential.await?).await?;
                Ok(details)
            }) => tested.unwrap_or_else(|_| Err(servers::timeout())),
        };
        result.map_err(|mut error| {
            error.duration_ms = Some(servers::elapsed_ms(started));
            error
        })
    }

    pub(crate) fn open_console(&self, id: &str, session_id: String, session: console::Session) -> Result<()> {
        let mut slots = self.slots.lock().unwrap();
        let (slot, _) = key_slot(&mut slots, id)?;
        if slot.consoles.contains_key(&session_id) {
            return Err(AppError::validation("This console is already open."));
        }
        if slot.consoles.len() >= console::SESSION_LIMIT {
            return Err(AppError::validation("Close a console tab before opening another for this connection."));
        }
        slot.consoles.insert(session_id, session);
        Ok(())
    }

    pub(crate) fn prepare_console(
        &self,
        id: &str,
        session_id: &str,
        input: console::Input,
        fields: ConnectionFields,
        asks: &[String],
    ) -> Result<console::Prepared> {
        let mut slots = self.slots.lock().unwrap();
        let (slot, address) = key_slot(&mut slots, id)?;
        let session = slot.consoles.get(session_id).ok_or_else(servers::cancelled)?;
        Ok(session.prepare(input, fields, address, asks))
    }

    pub(crate) fn stop_console(&self, id: &str, session_id: &str, sequence: u32) {
        let slots = self.slots.lock().unwrap();
        if let Some(session) = slots.connections.get(id).and_then(|slot| slot.consoles.get(session_id)) {
            session.stop(sequence);
        }
    }

    pub(crate) fn close_console(&self, id: &str, session_id: &str) {
        if let Some(slot) = self.slots.lock().unwrap().connections.get_mut(id) {
            slot.consoles.remove(session_id);
        }
    }

    pub(crate) fn clear_consoles(&self, id: &str) {
        if let Some(slot) = self.slots.lock().unwrap().connections.get_mut(id) {
            slot.consoles.clear();
        }
    }

    pub(crate) fn live_details(&self, id: &str) -> Result<(ServerDetails, watch::Receiver<()>)> {
        let mut slots = self.slots.lock().unwrap();
        let (slot, _) = key_slot(&mut slots, id)?;
        let details = slot
            .outcome
            .borrow()
            .as_ref()
            .and_then(|outcome| outcome.as_ref().ok())
            .cloned()
            .ok_or_else(servers::dropped)?;
        Ok((details, slot.cancel.subscribe()))
    }

    pub(crate) fn start_keys(
        &self,
        id: &str,
        request_id: String,
        fields: ConnectionFields,
        search: Search,
        password: impl Future<Output = Result<Option<String>>> + Send + 'static,
    ) -> Result<()> {
        search.validate(&fields)?;
        let mut slots = self.slots.lock().unwrap();
        let (slot, address) = key_slot(&mut slots, id)?;
        if slot.listings.contains_key(&request_id) {
            return Err(AppError::validation("This key listing is already registered."));
        }
        if slot.listings.len() >= MAX_KEY_SESSIONS {
            return Err(AppError::validation("Too many active key listings. Close or stop a listing first."));
        }
        slot.listings.insert(
            request_id,
            ListingHandle::spawn(
                Listing::open(fields, address, search, password),
                |listing| Box::pin(listing.page()),
                |page| page.has_more,
            ),
        );
        Ok(())
    }

    pub(crate) async fn next_keys(&self, id: &str, request_id: &str) -> Result<Page> {
        let (reply, generation) = {
            let mut slots = self.slots.lock().unwrap();
            let (slot, _) = key_slot(&mut slots, id)?;
            (active_listing(slot, request_id)?.next()?, slot.generation)
        };
        let page = reply.await;
        let mut slots = self.slots.lock().unwrap();
        let (slot, _) = key_slot(&mut slots, id)?;
        if slot.generation != generation {
            return Err(servers::dropped());
        }
        active_listing(slot, request_id)?;
        let page = page.map_err(|_| paged::stopped())?;
        if !page.as_ref().is_ok_and(|page| page.has_more) {
            slot.listings.remove(request_id);
        }
        page
    }

    pub(crate) async fn stop_keys(&self, id: &str, request_id: &str) {
        let listing = {
            let mut slots = self.slots.lock().unwrap();
            slots.connections.get_mut(id).and_then(|slot| slot.listings.remove(request_id))
        };
        if let Some(listing) = listing {
            listing.stop().await;
        }
    }

    pub(crate) fn start_value(
        &self,
        id: &str,
        request_id: String,
        fields: ConnectionFields,
        input: values::Input,
        password: impl Future<Output = Result<Option<String>>> + Send + 'static,
    ) -> Result<()> {
        let input = input.validate(&fields)?;
        let mut slots = self.slots.lock().unwrap();
        let (slot, address) = key_slot(&mut slots, id)?;
        if slot.values.contains_key(&request_id) {
            return Err(AppError::validation("This value read is already registered."));
        }
        if slot.values.len() >= MAX_KEY_SESSIONS {
            return Err(AppError::validation("Too many active value reads. Close a value first."));
        }
        let snapshot = values::write::Snapshot::default();
        let read = values::Handle::spawn(
            values::Reader::open(fields, address, input, snapshot.clone(), password),
            |reader| Box::pin(reader.page()),
            |page| page.has_more,
        );
        slot.values.insert(request_id, (read, snapshot));
        Ok(())
    }

    pub(crate) async fn next_value(&self, id: &str, request_id: &str) -> Result<values::Page> {
        let (reply, generation) = {
            let mut slots = self.slots.lock().unwrap();
            let (slot, _) = key_slot(&mut slots, id)?;
            let (read, _) = slot.values.get(request_id).ok_or_else(paged::stopped)?;
            (read.next()?, slot.generation)
        };
        let page = reply.await;
        let mut slots = self.slots.lock().unwrap();
        let (slot, _) = key_slot(&mut slots, id)?;
        if slot.generation != generation {
            return Err(servers::dropped());
        }
        if !slot.values.contains_key(request_id) {
            return Err(paged::stopped());
        }
        page.map_err(|_| paged::stopped())?
    }

    pub(crate) async fn stop_value(&self, id: &str, request_id: &str) {
        let read = {
            let mut slots = self.slots.lock().unwrap();
            slots.connections.get_mut(id).and_then(|slot| slot.values.remove(request_id).map(|(read, _)| read))
        };
        if let Some(read) = read {
            read.stop().await;
        }
    }

    pub(crate) fn write_access(&self, id: &str, request_id: &str, create: bool) -> Result<WriteAccess> {
        let mut slots = self.slots.lock().unwrap();
        let (slot, address) = key_slot(&mut slots, id)?;
        let transport = slot
            .write_transport
            .clone()
            .try_lock_owned()
            .map_err(|_| AppError::validation("A key write is already in progress."))?;
        let guard = if create {
            None
        } else {
            let (_, snapshot) = slot.values.get(request_id).ok_or_else(paged::stopped)?;
            let guard = snapshot.lock().unwrap().take().ok_or_else(values::write::conflict)?;
            // The snapshot is single-use. Retiring it here leaves capacity for other tabs.
            slot.values.remove(request_id);
            Some(guard)
        };
        Ok(WriteAccess { address, guard, _transport: transport })
    }

    pub(crate) fn key_access(&self, id: &str, preview: bool) -> Result<KeyAccess> {
        let mut slots = self.slots.lock().unwrap();
        let (slot, address) = key_slot(&mut slots, id)?;
        Ok(KeyAccess {
            address,
            cancelled: slot.cancel.subscribe(),
            requests: if preview { slot.preview_requests.clone() } else { slot.key_requests.clone() },
        })
    }

    pub fn cancel_test(&self, id: &str) {
        if let Some(test) = self.slots.lock().unwrap().tests.get(id) {
            let _ = test.send(());
        }
    }

    fn emit(&self, id: &str, state: State<'_>) {
        (self.emit)("cacheg:event:connection-state", json!({ "id": id, "state": state }));
    }
}

fn active_listing<'a>(slot: &'a Slot, request_id: &str) -> Result<&'a ListingHandle> {
    slot.listings.get(request_id).ok_or_else(paged::stopped)
}

fn key_slot<'a>(slots: &'a mut Slots, id: &str) -> Result<(&'a mut Slot, String)> {
    let slot = slots.connections.get_mut(id).ok_or_else(servers::dropped)?;
    let address = match slot.outcome.borrow().as_ref() {
        Some(Ok(details)) => details.address.clone(),
        _ => return Err(servers::dropped()),
    };
    slot.last_used = Instant::now();
    Ok((slot, address))
}

pub(crate) struct WriteAccess {
    pub(crate) address: String,
    pub(crate) guard: Option<values::write::Guard>,
    pub(crate) _transport: tokio::sync::OwnedMutexGuard<()>,
}

pub(crate) struct KeyAccess {
    pub(crate) address: String,
    cancelled: watch::Receiver<()>,
    requests: Arc<AsyncMutex<Option<ReadClient>>>,
}

impl KeyAccess {
    pub(crate) async fn run<T>(
        mut self,
        operation: impl AsyncFnOnce(&mut Option<ReadClient>) -> Result<T>,
    ) -> Result<T> {
        tokio::select! {
            biased;
            _ = self.cancelled.changed() => Err(servers::dropped()),
            result = tokio::time::timeout(CONNECT_TIMEOUT * 2, async {
                let mut saved = self.requests.lock().await;
                // A cancelled or timed-out exchange drops the socket, even if it was
                // interrupted while switching databases or between metadata commands.
                let mut client = saved.take();
                let result = operation(&mut client).await;
                if !result.as_ref().is_err_and(|error| matches!(error.category, Category::Disconnected | Category::Timeout)) {
                    *saved = client;
                }
                result
            }) => result.unwrap_or_else(|_| Err(servers::timeout())),
        }
    }
}

pub async fn wait(mut attempt: Attempt) -> Result<ServerDetails> {
    loop {
        if let Some(result) = attempt.borrow_and_update().as_ref() {
            return result.clone();
        }
        attempt.changed().await.map_err(|_| servers::cancelled())?;
    }
}
