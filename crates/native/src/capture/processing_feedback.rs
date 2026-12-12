//! Worker-owned encoder processing feedback.
use super::{
    adaptation::{Input, QualityPolicy},
    encode_usage::{EncodeUsage, CHECK_INTERVAL_US, FIRST_CHECK_US},
    ActualEncoderExecution,
};

pub(super) struct ProcessingFeedback {
    detector: EncodeUsage,
    next_check_us: i64,
    next_id: i64,
}
impl ProcessingFeedback {
    pub fn new(execution: ActualEncoderExecution, target_fps: u32, now_us: i64) -> Self {
        Self {
            detector: EncodeUsage::new(execution, target_fps),
            next_check_us: now_us + FIRST_CHECK_US,
            next_id: 0,
        }
    }
    pub fn target_frame_rate(&mut self, fps: u32) {
        self.detector.target_frame_rate(fps);
    }
    fn check_due(&mut self, input: Input, now_us: i64, policy: &mut QualityPolicy) {
        if now_us >= self.next_check_us {
            // One delayed worker check, no synthetic catch-up while output waits.
            self.next_check_us = now_us + CHECK_INTERVAL_US;
            if let Some(signal) = self.detector.check(now_us) {
                policy.report_processing(signal, input);
            }
        }
    }
    pub fn started(&mut self, input: Input, now_us: i64, policy: &mut QualityPolicy) -> i64 {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1);
        self.started_with_id(id, input, now_us, policy);
        id
    }
    pub fn started_with_id(
        &mut self,
        id: i64,
        input: Input,
        now_us: i64,
        policy: &mut QualityPolicy,
    ) {
        self.check_due(input, now_us, policy);
        self.detector.started(id, input.pixels, now_us);
    }
    pub fn completed(&mut self, id: i64, input: Input, now_us: i64, policy: &mut QualityPolicy) {
        self.check_due(input, now_us, policy);
        self.detector.completed(id, now_us);
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub fn admitted(&mut self, id: Option<i64>, input: Input, now_us: i64, policy: &mut QualityPolicy) {
        self.check_due(input, now_us, policy);
        self.detector.admitted(id, input.pixels, now_us);
    }
    #[cfg(target_os = "linux")]
    pub fn paired_output(&mut self, id: Option<i64>, start_us: Option<i64>, input: Input, now_us: i64, policy: &mut QualityPolicy) {
        self.check_due(input, now_us, policy);
        self.detector.paired_output(id, start_us, now_us);
    }
    #[cfg(any(windows, target_os = "linux"))]
    pub fn discard_incomplete(&mut self) {
        self.detector.discard_incomplete();
    }
}
