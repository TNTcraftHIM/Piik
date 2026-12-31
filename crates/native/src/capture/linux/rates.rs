//! The capture thread services frame-rate edits even while the Portal owns an open request.
use super::FramerateRequest;
use anyhow::Result;
use std::future::Future;
use tokio::sync::mpsc;

pub(super) struct Rates {
    pub(super) fps: u32,
    pub(super) inbox: mpsc::Receiver<FramerateRequest>,
}

impl Rates {
    pub(super) fn apply(&mut self, request: FramerateRequest, set: impl FnOnce(u32) -> Result<()>) {
        if request.result.is_closed() {
            return;
        }
        let applied = set(request.fps);
        if applied.is_ok() {
            self.fps = request.fps;
        }
        let _ = request.result.send(applied);
    }

    pub(super) async fn during<T>(
        &mut self,
        operation: impl Future<Output = T>,
        mut set: impl FnMut(u32) -> Result<()>,
    ) -> T {
        tokio::pin!(operation);
        loop {
            tokio::select! {
                biased;
                ready = &mut operation => return ready,
                request = self.inbox.recv() => match request {
                    Some(request) => self.apply(request, &mut set),
                    None => return operation.await,
                },
            }
        }
    }

    pub(super) fn align_candidate(&self, initial: u32, set: impl FnOnce(u32) -> Result<()>) -> Result<()> {
        if initial != self.fps {
            set(self.fps)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;

    fn edit(
        tx: &mpsc::Sender<FramerateRequest>,
        fps: u32,
    ) -> oneshot::Receiver<Result<()>> {
        let (result, applied) = oneshot::channel();
        assert!(tx.try_send(FramerateRequest { fps, result }).is_ok());
        applied
    }

    #[tokio::test]
    async fn pending_portal_applies_live_edits_and_hands_off_only_the_last_success() -> Result<()> {
        let (tx, rx) = mpsc::channel(1);
        let mut rates = Rates { fps: 30, inbox: rx };
        let (accept, portal) = oneshot::channel();
        let mut seen = Vec::new();
        let mut pending = Box::pin(rates.during(portal, |rate| {
            seen.push(rate);
            anyhow::ensure!(rate != 90, "rejected");
            Ok(())
        }));
        // Manual polling proves each acknowledgement precedes the Portal answer.
        let mut accepted = edit(&tx, 60);
        assert!(futures_util::poll!(&mut pending).is_pending());
        accepted.try_recv()??;
        let mut newer = edit(&tx, 48);
        assert!(futures_util::poll!(&mut pending).is_pending());
        newer.try_recv()??;
        let mut rejected = edit(&tx, 90);
        assert!(futures_util::poll!(&mut pending).is_pending());
        assert_eq!(rejected.try_recv()?.unwrap_err().to_string(), "rejected");
        drop(edit(&tx, 24));
        assert!(futures_util::poll!(&mut pending).is_pending());
        accept.send(()).unwrap();
        pending.await?;
        assert_eq!(seen, [60, 48, 90]);
        assert_eq!(rates.fps, 48);
        rates.align_candidate(30, |rate| {
            assert_eq!(rate, 48);
            Ok(())
        })?;
        assert!(rates.align_candidate(30, |_| anyhow::bail!("candidate rejected")).is_err());
        rates.align_candidate(48, |_| panic!("already current"))?;
        Ok(())
    }

    #[tokio::test]
    async fn queued_authorization_does_not_hold_edits_during_portal_or_cleanup() -> Result<()> {
        let (tx, inbox) = mpsc::channel(1);
        let mut rates = Rates { fps: 30, inbox };
        let (authorize, mut requests) = mpsc::channel(1);
        authorize.try_send(1)?;
        assert_eq!(requests.try_recv()?, 1);
        authorize.try_send(2)?;
        for fps in [48, 60] {
            let (finish, waiting) = oneshot::channel();
            let mut pending = Box::pin(rates.during(waiting, |_| Ok(())));
            let mut applied = edit(&tx, fps);
            assert!(futures_util::poll!(&mut pending).is_pending());
            applied.try_recv()??;
            assert!(authorize.try_send(3).is_err());
            finish.send(()).unwrap();
            pending.await?;
            assert_eq!(rates.fps, fps);
        }
        assert_eq!(requests.try_recv()?, 2);
        let later = edit(&tx, 24);
        rates.during(std::future::ready(()), |_| panic!("completed operation wins")).await;
        drop(rates);
        assert!(later.await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn closing_rate_inbox_keeps_the_portal_cleanup_alive() -> Result<()> {
        let (tx, inbox) = mpsc::channel(1);
        let mut rates = Rates { fps: 30, inbox };
        let (close, cleanup) = oneshot::channel();
        drop(tx);
        let mut pending = Box::pin(rates.during(cleanup, |_| panic!("closed inbox")));
        assert!(futures_util::poll!(&mut pending).is_pending());
        close.send(42).unwrap();
        assert_eq!(pending.await?, 42);
        Ok(())
    }
}
