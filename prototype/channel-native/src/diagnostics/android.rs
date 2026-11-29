use anyhow::{Context, Result};
use jni::{
    jni_sig, jni_str,
    objects::{JClass, JObject, JString},
    refs::Cast,
    JavaVM,
};
use std::fs::File;

pub fn save_download(name: &str, write: impl FnOnce(&mut File) -> Result<()>) -> Result<()> {
    let context = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) };
    vm.attach_current_thread(|env| -> Result<()> {
        let result = (|| -> Result<()> {
            let raw = context.context().cast();
            let app = unsafe { Cast::<JObject>::from_raw(env, &raw) }?;
            let cache = env
                .call_method(
                    &app,
                    jni_str!("getCacheDir"),
                    jni_sig!(() -> java.io.File),
                    &[],
                )?
                .l()?;
            let cache = env
                .call_method(
                    &cache,
                    jni_str!("getAbsolutePath"),
                    jni_sig!(() -> java.lang.String),
                    &[],
                )?
                .l()?;
            let cache = JString::cast_local(env, cache)?
                .mutf8_chars(env)?
                .to_string();
            let mut archive = tempfile::NamedTempFile::new_in(cache)?;
            write(archive.as_file_mut())?;
            let path = archive
                .path()
                .to_str()
                .context("invalid Android cache path")?;

            let loader = env
                .call_method(
                    &app,
                    jni_str!("getClassLoader"),
                    jni_sig!(() -> java.lang.ClassLoader),
                    &[],
                )?
                .l()?;
            let class_name = JString::from_str(env, "tv.piik.android.NativeRuntime")?;
            let class = env
                .call_method(
                    &loader,
                    jni_str!("loadClass"),
                    jni_sig!((java.lang.String) -> java.lang.Class),
                    &[(&class_name).into()],
                )?
                .l()?;
            let class = JClass::cast_local(env, class)?;
            let path = JString::from_str(env, path)?;
            let name = JString::from_str(env, name)?;
            env.call_static_method(
                class,
                jni_str!("saveDiagnosticDownload"),
                jni_sig!((android.content.Context, java.lang.String, java.lang.String) -> void),
                &[(&*app).into(), (&path).into(), (&name).into()],
            )?;
            Ok(())
        })();
        if result.is_err() {
            env.exception_clear();
        }
        result
    })
    .context("save diagnostics to Android Downloads")
}
