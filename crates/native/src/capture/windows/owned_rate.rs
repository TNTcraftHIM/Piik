use super::*;
use windows::Win32::{
    Foundation::FILETIME,
    System::Threading::{GetCurrentProcess, GetProcessTimes},
};

fn cpu_us() -> Result<u64> {
    let (mut start, mut end, mut kernel, mut user): (FILETIME, FILETIME, FILETIME, FILETIME) =
        Default::default();
    // Only the current test process, including its WGC worker.
    unsafe {
        GetProcessTimes(
            GetCurrentProcess(),
            &mut start,
            &mut end,
            &mut kernel,
            &mut user,
        )?;
    }
    let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
    Ok((ticks(kernel) + ticks(user)) / 10)
}

#[test]
#[ignore = "interactive Windows WGC on a synthetic, process-owned window only"]
fn fixed_rate_and_retirement() -> Result<()> {
    ensure!(std::env::var("PIIK_TEST_OWNED_WGC").as_deref() == Ok("1"));
    let previous =
        unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    ensure!(!previous.0.is_null());
    let result = run();
    unsafe {
        SetThreadDpiAwarenessContext(previous);
    }
    result
}

fn run() -> Result<()> {
    let _runtime = Runtime::new()?;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let mut passed = true;
    for fps in [30u32, 60] {
        let fixture = Fixture::new()?;
        fixture.paint(341)?;
        let capture = {
            let _entered = rt.enter();
            Capture::start(fixture.target()?, fps, true, Some(false))?
        };
        let control = capture.control();
        let metrics = control.0.capture_metrics.as_ref().unwrap();
        let started = Instant::now();
        while !matches!(sample(&control)?, Some((341, 480, 270, _))) {
            ensure!(
                !control.is_stopped() && started.elapsed() < Duration::from_secs(5),
                "initial marker unavailable"
            );
            fixture.pump();
            thread::sleep(Duration::from_millis(25));
        }
        // Exclude startup from the sustained-rate measurement. Never read GPU pixels in the callback.
        thread::sleep(Duration::from_millis(150));
        let (begin, before) = {
            let mut state = control.0.state.lock().unwrap();
            state.owned_trace = Some(Vec::with_capacity(1024));
            (Instant::now(), metrics.owned_counts())
        };
        let mut id = 350;
        let mut draws = 0u32;
        let mut samples = Vec::new();
        while begin.elapsed() < Duration::from_secs(4) {
            id = (id + 1) % 1024;
            fixture.paint(id)?;
            draws += 1;
            thread::sleep(Duration::from_millis(6));
            if samples.len() < 4
                && begin.elapsed() >= Duration::from_millis(500 + 1000 * samples.len() as u64)
            {
                samples.push(
                    sample(&control)?.ok_or_else(|| anyhow::anyhow!("missing motion frame"))?,
                );
            }
        }
        let (end, during, trace) = {
            let mut state = control.0.state.lock().unwrap();
            (
                Instant::now(),
                metrics.owned_counts(),
                state.owned_trace.take().unwrap(),
            )
        };
        let duration = end.duration_since(begin).as_secs_f64();
        let frames: Vec<_> = trace
            .iter()
            .map(|(t, qpc)| (t.duration_since(begin).as_micros() as u64, *qpc))
            .collect();
        let published = during.1 - before.1;
        let hz = published as f64 / duration;
        let max_gap = frames
            .windows(2)
            .map(|pair| pair[1].0 - pair[0].0)
            .max()
            .unwrap_or(u64::MAX);
        let continuous = frames.windows(2).all(|pair| pair[1].1 > pair[0].1)
            && frames.first().is_some_and(|x| x.0 <= 150_000)
            && frames
                .last()
                .is_some_and(|x| duration - x.0 as f64 / 1e6 <= 0.15)
            && max_gap <= 150_000;
        let fixed = samples.len() == 4
            && samples.iter().all(|&(_, w, h, _)| (w, h) == (480, 270))
            && samples.windows(2).all(|pair| pair[1].3 > pair[0].3);
        while end.elapsed() < Duration::from_millis(250) {
            fixture.pump();
            thread::sleep(Duration::from_millis(5));
        }
        let held = sample(&control)?;
        let waits = || {
            control
                .0
                .owned_waits
                .load(std::sync::atomic::Ordering::Relaxed)
        };
        let idle_wait_start = waits();
        let idle_before = metrics.owned_counts();
        // Sleep without sampling or pumping, so the test itself does not create a polling load.
        let idle = Instant::now();
        let cpu = cpu_us()?;
        thread::sleep(Duration::from_secs(1));
        let cpu_delta = cpu_us()? - cpu;
        let idle_us = idle.elapsed().as_micros() as u64;
        let after = metrics.owned_counts();
        let idle_waits = waits() - idle_wait_start;
        let settled = sample(&control)?;
        let correct = matches!(held,Some((got,480,270,_)) if got==id)
            && matches!(settled,Some((got,480,270,_)) if got==id);
        let idle_ok = idle_waits <= 8
            && cpu_delta * 100 <= idle_us * 15
            && after.1 - idle_before.1 <= 2
            && after.0 - idle_before.0 <= 4;
        let rate_ok =
            (hz - fps as f64).abs() <= fps as f64 * 0.10 && published == frames.len() as u64;
        let pass = continuous && fixed && rate_ok && correct && idle_ok;
        println!(
            "owned-rate {}",
            serde_json::json!({
                "fps":fps,"seconds":duration,"draws":draws,"callbacks":during.0-before.0,
                "published":published,"cadence_skipped":during.2-before.2,"hz":hz,"max_gap_us":max_gap,
                "frames_us_qpc":frames,"samples":samples,"expected":id,"held":held,"settled":settled,
                "idle_waits":idle_waits,"idle_cpu_us":cpu_delta,"idle_wall_us":idle_us,"idle_callbacks":after.0-idle_before.0,
                "idle_published":after.1-idle_before.1,"continuous":continuous,"fixed":fixed,"rate_ok":rate_ok,
                "correct":correct,"idle_ok":idle_ok,"pass":pass
            })
        );
        passed &= pass;
        // Retire during motion. In the explicit-stop case keep the source alive until after join.
        for _ in 0..12 {
            id = (id + 1) % 1024;
            fixture.paint(id)?;
            thread::sleep(Duration::from_millis(6));
        }
        let mut owner = Some(fixture);
        let at_stop = metrics.owned_counts();
        let stopping = Instant::now();
        let action = if fps == 30 {
            control.stop();
            "stop"
        } else {
            drop(owner.take());
            "close"
        };
        rt.block_on(async {
            tokio::time::timeout(Duration::from_secs(5), control.stopped()).await
        })??;
        let stopped_us = stopping.elapsed().as_micros();
        let stopped = metrics.owned_counts();
        capture.stop()?;
        let joined_us = stopping.elapsed().as_micros();
        let joined = metrics.owned_counts();
        drop(owner);
        let retired = sample(&control)?.is_none() && stopped.1 == joined.1 && joined_us < 5_000_000;
        println!(
            "owned-retire {}",
            serde_json::json!({"fps":fps,"action":action,"stop_at_us":stopping.duration_since(begin).as_micros(),
            "stopped_us":stopped_us,"joined_us":joined_us,"at_stop":at_stop,"stopped":stopped,"joined":joined,"retired":retired})
        );
        passed &= retired;
    }
    ensure!(passed, "inspect owned-rate and owned-retire records");
    Ok(())
}
