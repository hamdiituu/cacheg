use std::{future::Future, pin::Pin, sync::Arc, time::Duration};

use tokio::sync::{Mutex, mpsc, oneshot};
use tokio::time::timeout;

use crate::error::{AppError, Category, Result};
use crate::servers::{self, CONNECT_TIMEOUT};

type Reply<P> = oneshot::Sender<Result<P>>;

pub(crate) struct PagedRead<P> {
    pub(crate) id: String,
    requests: mpsc::Sender<Reply<P>>,
    cancel: oneshot::Sender<()>,
    finished: oneshot::Receiver<()>,
}

impl<P: Send + 'static> PagedRead<P> {
    pub(crate) fn spawn<S: Send + 'static>(
        id: String,
        transport: Arc<Mutex<()>>,
        open: impl Future<Output = Result<S>> + Send + 'static,
        page: impl for<'a> Fn(&'a mut S) -> Pin<Box<dyn Future<Output = Result<P>> + Send + 'a>> + Send + Sync + 'static,
        has_more: impl Fn(&P) -> bool + Send + Sync + 'static,
    ) -> Self {
        let (requests, mut pages) = mpsc::channel::<Reply<P>>(1);
        let (cancel, mut stopped) = oneshot::channel();
        let (done, finished) = oneshot::channel();
        tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = &mut stopped => {},
                _ = async {
                    let _transport = transport.lock().await;
                    let Some(reply) = pages.recv().await else { return };
                    let opened = timeout(CONNECT_TIMEOUT, open).await;
                    let mut source = match opened.unwrap_or_else(|_| Err(servers::timeout())) {
                        Ok(source) => source,
                        Err(error) => { let _ = reply.send(Err(error)); return; }
                    };
                    let mut reply = reply;
                    loop {
                        let result = timeout(Duration::from_secs(10), page(&mut source))
                            .await.unwrap_or_else(|_| Err(servers::timeout()));
                        if !result.as_ref().is_ok_and(&has_more) {
                            drop(source);
                            let _ = reply.send(result);
                            break;
                        }
                        if reply.send(result).is_err() { break; }
                        let Some(next) = pages.recv().await else { break };
                        reply = next;
                    }
                } => {},
            }
            drop(done);
        });
        Self { id, requests, cancel, finished }
    }

    pub(crate) fn next(&self) -> Result<oneshot::Receiver<Result<P>>> {
        let (reply, received) = oneshot::channel();
        self.requests.try_send(reply).map_err(|error| match error {
            mpsc::error::TrySendError::Full(_) => AppError::validation("A read page is already queued."),
            mpsc::error::TrySendError::Closed(_) => stopped(),
        })?;
        Ok(received)
    }

    pub(crate) async fn stop(self) {
        drop(self.cancel);
        let _ = self.finished.await;
    }
}

pub(crate) fn stopped() -> AppError {
    AppError::new(Category::Cancelled, "Key read stopped.")
}
