package dev.bosun.client;

final class BosunFcmCrypto {
    static { System.loadLibrary("nsh"); }

    static native String nativeGenerateKey();
    static native String nativeReceive(String authorityJson, String sealed, long now);

    private BosunFcmCrypto() {}
}
