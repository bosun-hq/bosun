package dev.bosun.client;

import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.security.keystore.StrongBoxUnavailableException;
import android.system.Os;
import android.system.OsConstants;

import java.io.DataInputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.channels.Channels;
import java.nio.channels.SeekableByteChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.StandardCopyOption;
import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class BosunCredentialStore {
    private static final String PROVIDER = "AndroidKeyStore";
    private static final String ALIAS = "dev.bosun.client.credentials.v1";
    private static final String CIPHER = "AES/GCM/NoPadding";
    private static final int VERSION = 1;
    private static final int IV_BYTES = 12;
    private static final int TAG_BITS = 128;
    private static final int OVERHEAD = 1 + IV_BYTES + TAG_BITS / Byte.SIZE;
    private static final int MAX_SECRET_BYTES = 1024 * 1024;

    static void check() throws Exception {
        loadKeyStore();
    }

    static synchronized byte[] read(Context context, String name) throws Exception {
        byte[] identity = name.getBytes(StandardCharsets.UTF_8);
        File file = credentialFile(directory(context), identity);
        try (SeekableByteChannel channel = open(file)) {
            if (channel == null) return null;
            long size = channel.size();
            if (size < OVERHEAD || size > MAX_SECRET_BYTES + OVERHEAD) {
                throw new IOException("Invalid credential length");
            }
            DataInputStream input = new DataInputStream(Channels.newInputStream(channel));
            if (input.readUnsignedByte() != VERSION) throw new IOException("Unsupported credential version");
            byte[] iv = new byte[IV_BYTES];
            input.readFully(iv);
            byte[] encrypted = new byte[(int) size - 1 - IV_BYTES];
            input.readFully(encrypted);
            SecretKey key = getKey(loadKeyStore());
            if (key == null) throw new GeneralSecurityException("Credential key unavailable");
            Cipher cipher = Cipher.getInstance(CIPHER);
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, iv));
            cipher.updateAAD(identity);
            return cipher.doFinal(encrypted);
        }
    }

    static synchronized void write(Context context, String name, byte[] secret) throws Exception {
        try {
            if (secret.length > MAX_SECRET_BYTES) throw new IOException("Credential exceeds size limit");
            File directory = directory(context);
            syncDirectory(directory.getParentFile());
            KeyStore store = loadKeyStore();
            SecretKey key = getKey(store);
            if (key == null) {
                String[] existing = directory.list();
                // Never replace a missing wrapping key for existing ciphertext.
                if (existing == null || existing.length != 0) {
                    throw new GeneralSecurityException("Credential key unavailable");
                }
                key = generateKey(context);
            }
            byte[] identity = name.getBytes(StandardCharsets.UTF_8);
            Cipher cipher = Cipher.getInstance(CIPHER);
            cipher.init(Cipher.ENCRYPT_MODE, key);
            cipher.updateAAD(identity);
            byte[] iv = cipher.getIV();
            if (iv.length != IV_BYTES) throw new GeneralSecurityException("Unexpected credential IV");
            byte[] encrypted = cipher.doFinal(secret);
            File file = credentialFile(directory, identity);
            File staged = stagingFile(file);
            try {
                try (FileOutputStream output = new FileOutputStream(staged)) {
                    output.write(VERSION);
                    output.write(iv);
                    output.write(encrypted);
                    output.getFD().sync();
                }
                Files.move(staged.toPath(), file.toPath(),
                        StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                syncDirectory(directory);
            } finally {
                Files.deleteIfExists(staged.toPath());
            }
        } finally {
            Arrays.fill(secret, (byte) 0);
        }
    }

    static synchronized void delete(Context context, String name) throws Exception {
        File directory = directory(context);
        File file = credentialFile(directory, name.getBytes(StandardCharsets.UTF_8));
        Files.deleteIfExists(stagingFile(file).toPath());
        Files.deleteIfExists(file.toPath());
        // Retry the fsync on an idempotent delete after any prior interruption.
        syncDirectory(directory);
    }

    private static SeekableByteChannel open(File file) throws IOException {
        try {
            return Files.newByteChannel(file.toPath());
        } catch (NoSuchFileException missing) {
            return null;
        }
    }

    private static File directory(Context context) throws IOException {
        File parent = context.getNoBackupFilesDir();
        if (parent == null) throw new IOException("App data directory unavailable");
        File directory = new File(parent, "bosun-credentials");
        if (!directory.isDirectory() && !directory.mkdir() && !directory.isDirectory()) {
            throw new IOException("Credential directory unavailable");
        }
        return directory;
    }

    private static File credentialFile(File directory, byte[] identity) throws GeneralSecurityException {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(identity);
        StringBuilder filename = new StringBuilder(digest.length * 2);
        for (byte value : digest) {
            filename.append(Character.forDigit((value & 0xf0) >>> 4, 16));
            filename.append(Character.forDigit(value & 0x0f, 16));
        }
        return new File(directory, filename.toString());
    }

    private static File stagingFile(File file) {
        return new File(file.getParentFile(), file.getName() + ".new");
    }

    private static void syncDirectory(File directory) throws Exception {
        FileDescriptor fd = Os.open(directory.getAbsolutePath(),
                OsConstants.O_RDONLY | OsConstants.O_CLOEXEC, 0);
        try {
            Os.fsync(fd);
        } finally {
            Os.close(fd);
        }
    }

    private static KeyStore loadKeyStore() throws Exception {
        KeyStore keyStore = KeyStore.getInstance(PROVIDER);
        keyStore.load(null);
        return keyStore;
    }

    private static SecretKey getKey(KeyStore store) throws GeneralSecurityException {
        Key key = store.getKey(ALIAS, null);
        if (key == null) return null;
        if (!(key instanceof SecretKey)) throw new GeneralSecurityException("Invalid credential key");
        return (SecretKey) key;
    }

    private static SecretKey generateKey(Context context) throws GeneralSecurityException {
        if (Build.VERSION.SDK_INT >= 28) {
            SecretKey key = StrongBox.generate(context);
            if (key != null) return key;
        }
        return generateKey(spec());
    }

    // Load this class only where the StrongBox API exists.
    private static final class StrongBox {
        static SecretKey generate(Context context) throws GeneralSecurityException {
            if (!context.getPackageManager().hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)) {
                return null;
            }
            try {
                return generateKey(spec().setIsStrongBoxBacked(true));
            } catch (StrongBoxUnavailableException unavailable) {
                // The standard Android Keystore uses the TEE on supported devices.
                return null;
            }
        }
    }

    private static KeyGenParameterSpec.Builder spec() {
        return new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true);
    }

    private static SecretKey generateKey(KeyGenParameterSpec.Builder params) throws GeneralSecurityException {
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER);
        generator.init(params.build());
        return generator.generateKey();
    }

    private BosunCredentialStore() {}
}
