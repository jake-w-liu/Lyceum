//! Bound both outstanding writes and their owned allocations, including the
//! write blocked on a full OS pipe. Dropping a message releases its reservation
//! on success, rejected sends, disconnected readers and writer errors alike.

use std::sync::{
    atomic::{AtomicUsize, Ordering},
    mpsc::{sync_channel, Receiver, SyncSender, TrySendError},
    Arc,
};

#[derive(Clone)]
pub(crate) struct Sender<T> {
    tx: SyncSender<Queued<T>>,
    bytes: Arc<AtomicUsize>,
    budget: usize,
}

pub(crate) struct Queued<T> {
    pub(crate) body: T,
    charge: usize,
    bytes: Arc<AtomicUsize>,
}

impl<T> Drop for Queued<T> {
    fn drop(&mut self) {
        self.bytes.fetch_sub(self.charge, Ordering::Relaxed);
    }
}

pub(crate) fn channel<T>(slots: usize, budget: usize) -> (Sender<T>, Receiver<Queued<T>>) {
    let (tx, rx) = sync_channel(slots);
    (
        Sender {
            tx,
            bytes: Arc::default(),
            budget,
        },
        rx,
    )
}

impl<T> Sender<T> {
    // Permit a single larger write on an empty pipe. A valid edit can expand
    // during JSON escaping, and a paste must never be truncated midway.
    pub(crate) fn enqueue(&self, body: T, charge: usize, name: &str) -> Result<(), String> {
        let full = || format!("{name} input queue full");
        self.bytes
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |used| {
                if used == 0 || charge <= self.budget.saturating_sub(used) {
                    used.checked_add(charge)
                } else {
                    None
                }
            })
            .map_err(|_| full())?;
        self.tx
            .try_send(Queued {
                body,
                charge,
                bytes: self.bytes.clone(),
            })
            .map_err(|err| match err {
                TrySendError::Full(_) => full(),
                TrySendError::Disconnected(_) => format!("{name} input closed"),
            })
    }

    #[cfg(test)]
    pub(crate) fn reserved(&self) -> usize {
        self.bytes.load(Ordering::Relaxed)
    }
}
