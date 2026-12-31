//! The Java Service owns this runtime; all room and site state stays in app::serve.
use anyhow::{anyhow, Context, Result};
use jni::{
    errors::ThrowRuntimeExAndDefault,
    jni_mangle, jni_sig, jni_str,
    objects::{JByteArray, JClass, JObject, JString},
    refs::Global,
    sys::{jboolean, jint, jlong},
    Env, EnvUnowned,
};
use piik_server::app::{self, Config};
use std::{
    panic::{catch_unwind, AssertUnwindSafe},
    path::PathBuf,
    sync::OnceLock,
    thread::JoinHandle,
};
use tokio::sync::oneshot;

#[cfg(target_os = "android")]
mod stderr;

// Application Context, unlike Activity or Service, lives for the process lifetime.
static CONTEXT: OnceLock<Global<JObject<'static>>> = OnceLock::new();

struct Runtime {
    entry: String,
    trust: app::SiteTrust,
    stop: oneshot::Sender<()>,
    thread: JoinHandle<Result<()>>,
}


#[jni_mangle("tv.piik.android.CapturePlatform")]
pub fn nativeProjectionEvent<'local>(
    mut unowned: EnvUnowned<'local>,
    _class: JClass<'local>,
    capture: JString<'local>,
    event: JString<'local>,
) {
    let _ = unowned.with_env(|env| -> jni::errors::Result<()> {
        let capture = capture.mutf8_chars(env)?.to_string();
        let event = event.mutf8_chars(env)?.to_string();
        log::info!(target: "piik.capture", "Android capture={capture} {event}");
        Ok(())
    }).resolve::<ThrowRuntimeExAndDefault>();
}

#[jni_mangle("tv.piik.android.NativeRuntime")]
pub fn nativeWebViewExited<'local>(
    mut unowned: EnvUnowned<'local>,
    _class: JClass<'local>,
    role: JString<'local>,
    kind: JString<'local>,
) {
    let _ = unowned
        .with_env(|env| -> jni::errors::Result<()> {
            let role = role.mutf8_chars(env)?.to_string();
            let kind = kind.mutf8_chars(env)?.to_string();
            let role = match role.as_str() {
                "workspace" => "workspace",
                _ => "other",
            };
            let kind = match kind.as_str() {
                "render_process_crashed" => "render_process_crashed",
                "render_process_killed" => "render_process_killed",
                "webview_unavailable" => "webview_unavailable",
                _ => "webview_error",
            };
            piik_native::diagnostics::webview_process_exited(role, kind);
            Ok(())
        })
        .resolve::<ThrowRuntimeExAndDefault>();
}

#[jni_mangle("tv.piik.android.NativeRuntime")]
pub fn nativeWebViewSslError<'local>(
    mut unowned: EnvUnowned<'local>,
    _class: JClass<'local>,
    primary_error: jint,
    main_frame: jboolean,
) {
    let _ = unowned
        .with_env(|_env| -> jni::errors::Result<()> {
            piik_native::diagnostics::webview_ssl_error(primary_error, main_frame);
            Ok(())
        })
        .resolve::<ThrowRuntimeExAndDefault>();
}

fn java_result<T>(env: &mut Env, result: Result<T>) -> jni::errors::Result<T> {
    result.map_err(|error| {
        let message = jni::strings::JNIString::from(format!("{error:#}"));
        let _ = env.throw_new(jni_str!("java/lang/RuntimeException"), message);
        jni::errors::Error::JavaException
    })
}

#[jni_mangle("tv.piik.android.NativeRuntime")]
pub fn nativeStart<'local>(
    mut unowned: EnvUnowned<'local>,
    owner: JObject<'local>,
    context: JObject<'local>,
    data: JString<'local>,
    cache: JString<'local>,
    assets: JString<'local>,
    helper: JString<'local>,
    manufacturer: JString<'local>,
    model: JString<'local>,
    release: JString<'local>,
    sdk: jint,
) -> jlong {
    #[cfg(target_os = "android")]
    stderr::init();
    unowned
        .with_env(|env| {
            let result = (|| -> Result<jlong> {
                use piik_native::diagnostics::{set_runtime_environment, RuntimeEnvironment};
                set_runtime_environment(RuntimeEnvironment {
                    device_manufacturer: manufacturer.mutf8_chars(env).ok().map(|s| s.to_string()),
                    device_model: model.mutf8_chars(env).ok().map(|s| s.to_string()),
                    os_version: release.mutf8_chars(env).ok().map(|s| s.to_string()),
                    api_level: u32::try_from(sdk).ok(),
                    abi: Some(std::env::consts::ARCH.to_owned()),
                    ..Default::default()
                });
                let vm = env.get_java_vm()?;
                let application = env.new_global_ref(&context)?;
                let cache = cache.mutf8_chars(env)?.to_string();
                rustls_platform_verifier::android::init_with_env(env, context)?;
                CONTEXT.get_or_init(|| {
                    std::env::set_var("TMPDIR", cache);
                    // No runtime/network thread exists before this initialization.
                    unsafe {
                        ndk_context::initialize_android_context(
                            vm.get_raw().cast(),
                            application.as_raw().cast(),
                        );
                    }
                    application
                });
                let config = Config {
                    data_root: PathBuf::from(data.mutf8_chars(env)?.to_string()),
                    assets: PathBuf::from(assets.mutf8_chars(env)?.to_string()),
                    cloudflared: PathBuf::from(helper.mutf8_chars(env)?.to_string()),
                    open_browser: false,
                    terminal_notice: None,
                    website_permission_reset: None,
                    window_navigation: None,
                    page_player: None,
                    ice_servers: piik_server::ice_servers_from_environment()?,
                };
                anyhow::ensure!(
                    config.assets.join("index.html").is_file(),
                    "App frontend is missing"
                );
                let callback = env.new_global_ref(owner)?;
                let trust = app::SiteTrust::default();
                let shell_trust = trust.clone();
                let (ready, started) = oneshot::channel();
                let (stop, stopped) = oneshot::channel();
                let thread =
                    std::thread::Builder::new()
                        .name("piik-app".into())
                        .spawn(move || {
                            let result: Result<()> = catch_unwind(AssertUnwindSafe(|| {
                                tokio::runtime::Builder::new_multi_thread()
                                    .worker_threads(2)
                                    .enable_all()
                                    .build()?
                                    .block_on(async {
                                        let listener = app::listen(None).await?;
                                        app::serve_with_shell(
                                            listener,
                                            config,
                                            async {
                                                let _ = stopped.await;
                                            },
                                            Some(ready),
                                            None,
                                            shell_trust,
                                        )
                                        .await
                                    })
                            }))
                            .unwrap_or_else(|_| Err(anyhow!("App runtime panicked")));
                            let reason = result
                                .as_ref()
                                .err()
                                .map(|error| format!("{error:#}"))
                                .unwrap_or_default();
                            let notification: jni::errors::Result<()> =
                                vm.attach_current_thread(|env| {
                                    let message = JString::from_str(env, reason)?;
                                    env.call_method(
                                        &callback,
                                        jni_str!("runtimeStopped"),
                                        jni_sig!((JString) -> void),
                                        &[(&message).into()],
                                    )?;
                                    Ok(())
                                });
                            if let Err(error) = notification {
                                eprintln!("Runtime exit notification failed: {error}");
                            }
                            result
                        })?;
                let entry = match started.blocking_recv() {
                    Ok(entry) => entry,
                    Err(_) => {
                        thread
                            .join()
                            .map_err(|_| anyhow!("App runtime panicked during startup"))??;
                        return Err(anyhow!("App stopped before becoming ready"));
                    }
                };
                Ok(Box::into_raw(Box::new(Runtime {
                    entry,
                    trust,
                    stop,
                    thread,
                })) as jlong)
            })();
            java_result(env, result)
        })
        .resolve::<ThrowRuntimeExAndDefault>()
}

#[jni_mangle("tv.piik.android.NativeRuntime")]
pub fn nativeMatchesSiteCertificate<'local>(
    mut unowned: EnvUnowned<'local>,
    _: JClass<'local>,
    handle: jlong,
    url: JString<'local>,
    leaf: JByteArray<'local>,
) -> jboolean {
    unowned
        .with_env(|env| -> jni::errors::Result<jboolean> {
            // NativeRuntime serializes this call with close and rejects retired handles.
            let runtime = unsafe { &*(handle as *const Runtime) };
            let url = url.mutf8_chars(env)?.to_string();
            Ok(runtime.trust.matches(&url, &env.convert_byte_array(&leaf)?))
        })
        .resolve::<ThrowRuntimeExAndDefault>()
}

#[jni_mangle("tv.piik.android.NativeRuntime")]
pub fn nativeBrowserPage<'local>(
    mut unowned: EnvUnowned<'local>,
    _: JClass<'local>,
    launcher: JString<'local>,
    current: JString<'local>,
) -> JString<'local> {
    unowned
        .with_env(|env| {
            let launcher = launcher.mutf8_chars(env)?.to_string();
            let current = current.mutf8_chars(env)?.to_string();
            match app::browser_page(&launcher, &current) {
                Some(page) => JString::from_str(env, page.as_str()),
                None => Ok(JString::null()),
            }
        })
        .resolve::<ThrowRuntimeExAndDefault>()
}

#[jni_mangle("tv.piik.android.NativeRuntime")]
pub fn nativeEntryURL<'local>(
    mut unowned: EnvUnowned<'local>,
    _: JClass<'local>,
    handle: jlong,
) -> JString<'local> {
    unowned
        .with_env(|env| {
            // The private Java facade reads this before close and never exposes the handle.
            let runtime = unsafe { &*(handle as *const Runtime) };
            JString::from_str(env, &runtime.entry)
        })
        .resolve::<ThrowRuntimeExAndDefault>()
}

#[jni_mangle("tv.piik.android.NativeRuntime")]
pub fn nativeStop<'local>(mut unowned: EnvUnowned<'local>, _: JClass<'local>, handle: jlong) {
    unowned
        .with_env(|env| {
            let runtime = unsafe { Box::from_raw(handle as *mut Runtime) };
            let _ = runtime.stop.send(());
            let result = runtime
                .thread
                .join()
                .map_err(|_| anyhow!("App runtime panicked"))
                .and_then(|result| result)
                .context("Stop App runtime");
            java_result(env, result)
        })
        .resolve::<ThrowRuntimeExAndDefault>();
}
