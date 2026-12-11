use super::{Credential, Error, Zeroizing};
use jni::{
    JNIEnv, JavaVM,
    errors::Result as JniResult,
    objects::{GlobalRef, JByteArray, JClass, JString, JValue},
};
use std::{path::PathBuf, sync::OnceLock};

struct Bridge {
    vm: JavaVM,
    class: GlobalRef,
}

static BRIDGE: OnceLock<Bridge> = OnceLock::new();

/// The Android host calls this from its Java bootstrap before loading the app.
/// Capture the class reference there so Rust workers use the app class loader.
pub fn initialize_android_bridge(env: JNIEnv<'_>, class: JClass<'_>) -> Result<(), Error> {
    let bridge = Bridge {
        vm: env.get_java_vm().map_err(|_| Error::Unavailable)?,
        class: env.new_global_ref(class).map_err(|_| Error::Unavailable)?,
    };
    let _ = BRIDGE.set(bridge);
    Ok(())
}

fn with_bridge<T>(
    requires_unlock: bool,
    op: impl FnOnce(&mut JNIEnv<'_>, &JClass<'_>) -> JniResult<T>,
) -> Result<T, Error> {
    let bridge = BRIDGE.get().ok_or(Error::Unavailable)?;
    let mut env = bridge
        .vm
        .attach_current_thread()
        .map_err(|_| Error::Unavailable)?;
    let class = <&JClass<'_>>::from(bridge.class.as_obj());
    let result = env.with_local_frame(16, |env| -> JniResult<Option<T>> {
        if requires_unlock
            && !env
                .call_static_method(class, "isUserUnlocked", "()Z", &[])?
                .z()?
        {
            return Ok(None);
        }
        op(env, class).map(Some)
    });
    // Never print a Java exception. In addition to leaking metadata this
    // would leave the worker's JVM environment unusable for the next call.
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
        return Err(Error::Unavailable);
    }
    result.map_err(|_| Error::Unavailable)?.ok_or(Error::Locked)
}

pub(super) fn backend() -> Result<&'static str, Error> {
    with_bridge(true, |env, class| {
        env.call_static_method(class, "checkKeystore", "()V", &[])
            .map(|_| ())
    })?;
    Ok("android-keystore")
}

fn key_name(credential: Credential<'_>) -> String {
    format!("{}\0{}", credential.service(), credential.account())
}

pub(super) fn get(credential: Credential<'_>) -> Result<Option<Vec<u8>>, Error> {
    if credential.is_synchronizable() {
        return Err(Error::Unavailable);
    }
    with_bridge(true, |env, class| {
        let key = env.new_string(key_name(credential))?;
        let value = env
            .call_static_method(
                class,
                "readCredential",
                "(Ljava/lang/String;)[B",
                &[JValue::Object(&key)],
            )?
            .l()?;
        if value.is_null() {
            return Ok(None);
        }
        let value = JByteArray::from(value);
        let mut result = Zeroizing::new(env.convert_byte_array(&value)?);
        // The Java array is a temporary plaintext copy independent of Rust.
        env.call_static_method(
            "java/util/Arrays",
            "fill",
            "([BB)V",
            &[JValue::Object(&value), JValue::Byte(0)],
        )?;
        Ok(Some(std::mem::take(&mut *result)))
    })
}

pub(super) fn set(credential: Credential<'_>, value: &[u8]) -> Result<(), Error> {
    if credential.is_synchronizable() {
        return Err(Error::Unavailable);
    }
    with_bridge(true, |env, class| {
        let key = env.new_string(key_name(credential))?;
        let value = env.byte_array_from_slice(value)?;
        // Java wipes the array even when the Keystore operation fails.
        env.call_static_method(
            class,
            "writeCredential",
            "(Ljava/lang/String;[B)V",
            &[JValue::Object(&key), JValue::Object(&value)],
        )
        .map(|_| ())
    })
}

pub(super) fn delete(credential: Credential<'_>) -> Result<(), Error> {
    if credential.is_synchronizable() {
        return Err(Error::Unavailable);
    }
    with_bridge(true, |env, class| {
        let key = env.new_string(key_name(credential))?;
        env.call_static_method(
            class,
            "deleteCredential",
            "(Ljava/lang/String;)V",
            &[JValue::Object(&key)],
        )
        .map(|_| ())
    })
}

/// Host-owned SQLCipher data lives outside Android backup and device transfer.
pub fn android_data_directory() -> Result<PathBuf, Error> {
    let path = with_bridge(true, |env, class| {
        let path = env
            .call_static_method(class, "dataDirectory", "()Ljava/lang/String;", &[])?
            .l()?;
        let path = JString::from(path);
        let path: String = env.get_string(&path)?.into();
        Ok(PathBuf::from(path))
    })?;
    if !path.is_absolute() {
        return Err(Error::Unavailable);
    }
    Ok(path)
}

pub fn android_set_keep_awake(enabled: bool) -> Result<bool, Error> {
    with_bridge(false, |env, class| {
        env.call_static_method(
            class,
            "setKeepAwake",
            "(Z)Z",
            &[JValue::Bool(u8::from(enabled))],
        )?
        .z()
    })
}

pub fn android_save_attachment(name: &str, content: &[u8]) -> Result<bool, Error> {
    with_bridge(false, |env, class| {
        let name = env.new_string(name)?;
        let content = env.byte_array_from_slice(content)?;
        env.call_static_method(
            class,
            "saveAttachment",
            "(Ljava/lang/String;[B)Z",
            &[JValue::Object(&name), JValue::Object(&content)],
        )?
        .z()
    })
}
