use anyhow::{Context, Result};
use jni::{
    errors::Error as JniError,
    jni_sig, jni_str,
    objects::{JClass, JObject, JString},
    refs::Cast,
    Env, JavaVM,
};
use std::fs::File;

pub fn save_download(name: &str, write: impl FnOnce(&mut File) -> Result<()>) -> Result<()> {
    let context = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) };
    vm.attach_current_thread(|env| -> Result<()> {
        let mut archive_path = None;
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
            let mut archive = tempfile::NamedTempFile::new_in(&cache)
                .map_err(|error| anyhow::anyhow!("{}", error.to_string().replace(cache.as_str(), "[Android cache]")))
                .context("create diagnostic archive in Android cache")?;
            write(archive.as_file_mut())?;
            let path = archive
                .path()
                .to_str()
                .context("invalid Android cache path")?;
            archive_path = Some(path.to_owned());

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
        result.map_err(|error| caught_save_error(env, error, archive_path.as_deref()))
    })
    .context("save diagnostics to Android Downloads")
}

fn caught_save_error(env: &mut Env<'_>, error: anyhow::Error, archive_path: Option<&str>) -> anyhow::Error {
    let Err(caught) = env.exception_catch() else { return error };
    let mut details = caught.to_string();
    if let JniError::CaughtJavaException { exception, name, .. } = &caught {
        let trace = (|| -> jni::errors::Result<String> {
            let text = env.new_object(jni_str!("java/io/StringWriter"), jni_sig!(() -> void), &[])?;
            let writer = env.new_object(
                jni_str!("java/io/PrintWriter"),
                jni_sig!((java.io.Writer) -> void),
                &[(&text).into()],
            )?;
            env.call_method(
                exception, jni_str!("printStackTrace"),
                jni_sig!((java.io.PrintWriter) -> void), &[(&writer).into()],
            )?;
            let trace = env.call_method(&text, jni_str!("toString"), jni_sig!(() -> java.lang.String), &[])?.l()?;
            Ok(JString::cast_local(env, trace)?.mutf8_chars(env)?.to_string())
        })();
        details = match trace {
            Ok(trace) => trace,
            Err(_) => {
                env.exception_clear();
                format!("{name}: {details}")
            }
        };
    }
    if let Some(path) = archive_path {
        details = details.replace(path, "[diagnostic archive]");
    }
    anyhow::anyhow!(details)
}
