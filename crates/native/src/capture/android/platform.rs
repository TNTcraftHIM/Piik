//! JNI objects stay attached to their owning capture; no native callback pointers.
use crate::capture::{ActualEncoderExecution, EncodingExecution};
use anyhow::{bail, Context, Result};
use jni::{
    jni_sig, jni_str,
    objects::{IntoAuto, JClass, JObject, JObjectArray, JString},
    refs::{Cast, Global},
    Env, JavaVM,
};
use std::sync::Arc;

fn application_class<'local>(env: &mut Env<'local>, app: &JObject<'_>, name: &str) -> Result<JClass<'local>> {
    let loader = env.call_method(app, jni_str!("getClassLoader"), jni_sig!(() -> java.lang.ClassLoader), &[])?.l()?;
    let name = JString::from_str(env, name)?;
    let class = env.call_method(&loader, jni_str!("loadClass"),
        jni_sig!((java.lang.String) -> java.lang.Class), &[(&name).into()])?.l()?;
    Ok(JClass::cast_local(env, class)?)
}

pub(super) fn providers(execution: EncodingExecution) -> &'static [ActualEncoderExecution] {
    use ActualEncoderExecution::{Hardware, Software};
    match execution {
        EncodingExecution::Auto | EncodingExecution::Hardware => &[Hardware, Software],
        EncodingExecution::HardwareOnly => &[Hardware],
        EncodingExecution::Software => &[Software],
    }
}

#[test]
fn discovery_and_startup_share_the_same_provider_order() {
    use ActualEncoderExecution::{Hardware, Software};
    assert_eq!(providers(EncodingExecution::Auto), &[Hardware, Software]);
    assert_eq!(providers(EncodingExecution::Hardware), &[Hardware, Software]);
    assert_eq!(providers(EncodingExecution::HardwareOnly), &[Hardware]);
    assert_eq!(providers(EncodingExecution::Software), &[Software]);
}

pub(super) fn has_encoder(mime: &str, execution: EncodingExecution) -> Result<bool> {
    for &provider in providers(execution) {
        if surface_encoder(mime, None, provider)?.is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) fn surface_encoder(
    mime: &str, settings: Option<crate::capture::Settings>, execution: ActualEncoderExecution,
) -> Result<Option<SurfaceEncoder>> {
    let context = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) };
    let (width, height, fps, bitrate) = settings
        .map(|s| (s.width as i32, s.height as i32, s.fps as i32, s.bitrate as i32))
        .unwrap_or_default();
    vm.attach_current_thread(|env| {
        let raw = context.context().cast();
        let app = unsafe { Cast::<JObject>::from_raw(env, &raw) }?;
        let class = application_class(env, &app, "tv.piik.android.VideoEncoders")?;
        let mime = JString::from_str(env, mime)?;
        let hardware = execution == ActualEncoderExecution::Hardware;
        let selection = env.call_static_method(class, jni_str!("surfaceEncoder"),
            jni_sig!((java.lang.String, int, int, int, int, boolean) -> tv.piik.android.VideoEncoders::Selection),
            &[(&mime).into(), width.into(), height.into(), fps.into(), bitrate.into(), hardware.into()],
        )?.l()?;
        if selection.is_null() { return Ok(None); }
        let name = env.get_field(&selection, jni_str!("name"), jni_sig!(java.lang.String))?.l()?;
        let name = JString::cast_local(env, name)?.mutf8_chars(env)?.to_string();
        let profile = env.get_field(&selection, jni_str!("profile"), jni_sig!(int))?.i()?;
        let level = env.get_field(&selection, jni_str!("level"), jni_sig!(int))?.i()?;
        Ok(Some(SurfaceEncoder { name, avc: (profile != 0).then_some((profile, level)) }))
    })
}

pub(super) struct SurfaceEncoder {
    pub name: String,
    pub avc: Option<(i32, i32)>,
}

pub(super) struct EncoderMetadata {
    pub cbr: bool,
    pub execution: Option<ActualEncoderExecution>,
}

pub(super) fn encoder_metadata(name: &str, mime: &str) -> Result<EncoderMetadata> {
    let context = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) };
    vm.attach_current_thread(|env| -> Result<EncoderMetadata> {
        let list = env.new_object(
            jni_str!("android/media/MediaCodecList"),
            jni_sig!((int) -> void),
            &[1.into()], // ALL_CODECS
        )?;
        let infos = env
            .call_method(
                &list,
                jni_str!("getCodecInfos"),
                jni_sig!(() -> android.media.MediaCodecInfo[]),
                &[],
            )?
            .l()?;
        let infos = JObjectArray::<JObject>::cast_local(env, infos)?;
        for index in 0..infos.len(env)? {
            let info = infos.get_element(env, index)?.auto();
            let codec_name = env
                .call_method(
                    &info,
                    jni_str!("getName"),
                    jni_sig!(() -> java.lang.String),
                    &[],
                )?
                .l()?;
            let codec_name = JString::cast_local(env, codec_name)?.auto();
            if codec_name.mutf8_chars(env)?.to_string() != name {
                continue;
            }
            let mime = JString::from_str(env, mime)?;
            let caps = env
                .call_method(
                    &info,
                    jni_str!("getCapabilitiesForType"),
                    jni_sig!((java.lang.String) -> android.media.MediaCodecInfo::CodecCapabilities),
                    &[(&mime).into()],
                )?
                .l()?;
            let encoder = env
                .call_method(
                    &caps,
                    jni_str!("getEncoderCapabilities"),
                    jni_sig!(() -> android.media.MediaCodecInfo::EncoderCapabilities),
                    &[],
                )?
                .l()?;
            let cbr = env
                .call_method(
                    &encoder,
                    jni_str!("isBitrateModeSupported"),
                    jni_sig!((int) -> boolean),
                    &[2.into()], // BITRATE_MODE_CBR
                )?
                .z()?;
            // Both queries are available on the app's minimum API level (29).
            let software = env
                .call_method(&info, jni_str!("isSoftwareOnly"), jni_sig!(() -> boolean), &[])?
                .z()?;
            let hardware = env
                .call_method(&info, jni_str!("isHardwareAccelerated"), jni_sig!(() -> boolean), &[])?
                .z()?;
            let execution = match (software, hardware) {
                (true, false) => Some(ActualEncoderExecution::Software),
                (false, true) => Some(ActualEncoderExecution::Hardware),
                _ => None,
            };
            return Ok(EncoderMetadata { cbr, execution });
        }
        bail!("selected encoder is absent from MediaCodecList")
    })
    .with_context(|| format!("query Android encoder metadata for {name} ({mime})"))
}

pub(super) fn activation_url() -> Result<String> {
    let context = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) };
    vm.attach_current_thread(|env| {
        let raw = context.context().cast();
        let app = unsafe { Cast::<JObject>::from_raw(env, &raw) }?;
        let package = env
            .call_method(
                &app,
                jni_str!("getPackageName"),
                jni_sig!(() -> java.lang.String),
                &[],
            )?
            .l()?;
        let package = JString::cast_local(env, package)?
            .mutf8_chars(env)?
            .to_string();
        Ok(format!(
            "intent://media#Intent;scheme=piik;package={package};end"
        ))
    })
}

#[derive(Clone)]
pub(super) struct Platform {
    pub object: Arc<Global<JObject<'static>>>,
    vm: Arc<JavaVM>,
}
impl Platform {
    pub fn new(audio: bool, capture_id: uuid::Uuid) -> Result<Self> {
        Self::create(Some(audio), capture_id.to_string())
    }
    pub fn microphone(device_id: String) -> Result<Self> {
        Self::create(None, device_id)
    }
    fn create(screen_audio: Option<bool>, id: String) -> Result<Self> {
        let context = ndk_context::android_context();
        // Application global reference and VM are installed before app::serve starts.
        let vm = Arc::new(unsafe { JavaVM::from_raw(context.vm().cast()) });
        let object = vm.attach_current_thread(|env| -> Result<_> {
            let raw = context.context().cast();
            let app = unsafe { Cast::<JObject>::from_raw(env, &raw) }?;
            let class = application_class(env, &app,
                if screen_audio.is_some() {
                    "tv.piik.android.CapturePlatform"
                } else {
                    "tv.piik.android.MicrophonePlatform"
                },
            )?;
            let id = JString::from_str(env, id)?;
            let instance = if let Some(audio) = screen_audio {
                env.new_object(
                    class,
                    jni_sig!((android.content.Context, java.lang.String, boolean) -> void),
                    &[(&*app).into(), (&id).into(), audio.into()],
                )?
            } else {
                env.new_object(
                    class,
                    jni_sig!((android.content.Context, java.lang.String) -> void),
                    &[(&*app).into(), (&id).into()],
                )?
            };
            Ok(env.new_global_ref(instance)?)
        })?;
        Ok(Self {
            object: Arc::new(object),
            vm,
        })
    }
    pub fn with<T>(
        &self,
        f: impl FnOnce(&mut Env, &Global<JObject<'static>>) -> Result<T>,
    ) -> Result<T> {
        self.vm.attach_current_thread(|env| f(env, &self.object))
    }
    pub fn stop(&self) {
        if let Err(error) = self.with(|env, object| {
            env.call_method(object, jni_str!("close"), jni_sig!(() -> void), &[])?;
            Ok(())
        }) {
            log::warn!("Android projection close: {error:#}");
        }
    }
}
