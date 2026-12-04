#[cfg(any(target_os = "android", test))]
mod fcm;

#[cfg(target_os = "android")]
use nsh::jni::{
    JNIEnv,
    objects::{JClass, JString},
    sys::{jboolean, jlong, jstring},
};

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_bosun_client_BosunNative_nativeInitialize(
    env: JNIEnv<'_>,
    class: JClass<'_>,
) -> jboolean {
    if bosun_credentials::initialize_android_bridge(env, class).is_err() {
        return 0;
    }
    nsh::set_ui_sets(vec![
        nsh_base::registry(),
        bosun_client_native::__nsh_native_module(),
        bosun_local_store::__nsh_native_module(),
        bosun_editor::__nsh_native_module(),
        bosun_pdf_preview::__nsh_native_module(),
        bosun_attachment_export::__nsh_native_module(),
        bosun_power::__nsh_native_module(),
        bosun_live_activity::__nsh_native_module(),
        bosun_private_websocket::__nsh_native_module(),
    ]);
    1
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_bosun_client_BosunFcmCrypto_nativeGenerateKey(
    env: JNIEnv<'_>,
    _: JClass<'_>,
) -> jstring {
    let key = fcm::generate_key();
    key.and_then(|value| env.new_string(value.as_str()).ok())
        .map_or(std::ptr::null_mut(), JString::into_raw)
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_bosun_client_BosunFcmCrypto_nativeReceive(
    mut env: JNIEnv<'_>,
    _: JClass<'_>,
    authority: JString<'_>,
    sealed: JString<'_>,
    now: jlong,
) -> jstring {
    use zeroize::Zeroizing;

    fn receive(
        env: &mut JNIEnv<'_>,
        authority: &JString<'_>,
        sealed: &JString<'_>,
        now: jlong,
    ) -> Option<jstring> {
        let authority = Zeroizing::new(String::from(env.get_string(authority).ok()?));
        let sealed: Option<String> = if sealed.is_null() {
            None
        } else {
            Some(env.get_string(sealed).ok()?.into())
        };
        let result = fcm::receive(&authority, sealed.as_deref(), u64::try_from(now).ok()?)?;
        let json = Zeroizing::new(serde_json::to_string(&result).ok()?);
        Some(env.new_string(json.as_str()).ok()?.into_raw())
    }

    if authority.is_null() {
        return std::ptr::null_mut();
    }
    receive(&mut env, &authority, &sealed, now).unwrap_or(std::ptr::null_mut())
}
