//! A source thread owns the final notification to its frame consumers.
use anyhow::Result;

pub(super) fn run(
    work: impl FnOnce() -> Result<()>,
    finish: impl FnOnce(Option<String>) -> Result<()>,
) -> Result<()> {
    struct Exit<F: FnOnce(Option<String>) -> Result<()>>(Option<F>);
    impl<F: FnOnce(Option<String>) -> Result<()>> Drop for Exit<F> {
        fn drop(&mut self) {
            if let Some(finish) = self.0.take() {
                if let Err(error) = finish(Some("capture source thread panicked".into())) {
                    log::warn!("Capture source cleanup: {error:#}");
                }
            }
        }
    }

    let mut exit = Exit(Some(finish));
    let result = work();
    let cleanup = exit.0.take().unwrap()(result.as_ref().err().map(|error| format!("{error:#}")));
    result.and(cleanup)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, thread};

    #[test]
    fn source_thread_reports_return_error_and_unwind_once() {
        for case in ["return", "error", "panic"] {
            let (sender, observer) = mpsc::channel();
            let worker = thread::spawn(move || {
                run(
                    || match case {
                        "return" => Ok(()),
                        "error" => anyhow::bail!("source failed"),
                        _ => panic!("injected source panic"),
                    },
                    |error| {
                        sender.send(error).unwrap();
                        Ok(())
                    },
                )
            });
            let outcome = worker.join();
            let observed: Vec<_> = observer.into_iter().collect();
            match case {
                "return" => {
                    outcome.unwrap().unwrap();
                    assert_eq!(observed, [None]);
                }
                "error" => {
                    assert_eq!(outcome.unwrap().unwrap_err().to_string(), "source failed");
                    assert_eq!(observed, [Some("source failed".into())]);
                }
                _ => {
                    assert!(outcome.is_err());
                    assert_eq!(observed, [Some("capture source thread panicked".into())]);
                }
            }
        }
    }
}
