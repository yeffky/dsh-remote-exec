package dev.dsh.remoteexec.mobile

import android.content.Context
import android.os.Build
import android.security.KeyPairGeneratorSpec
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.util.Calendar
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import javax.security.auth.x500.X500Principal

/** Encrypts device credentials at rest using a non-exportable Android Keystore key. */
object SecureConfig {
    private const val PREFS = "protected_device_config"
    private const val KEY = "dsh.remote.exec.config"
    private const val RSA_ALIAS = "$KEY.rsa"
    private const val AES_ALIAS = "$KEY.aes"

    fun save(context: Context, endpoint: String, deviceId: String, token: String) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        prefs.edit()
            .putString("endpoint", encrypt(context, endpoint))
            .putString("deviceId", encrypt(context, deviceId))
            .putString("token", encrypt(context, token))
            .apply()
    }

    fun read(context: Context, field: String): String? {
        val value = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(field, null) ?: return null
        return decrypt(context, value)
    }

    fun savePushStatus(context: Context, status: String) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("pushStatus", status.take(128)).apply()
    }

    fun clear(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply()
        val store = keyStore()
        if (store.containsAlias(AES_ALIAS)) store.deleteEntry(AES_ALIAS)
        if (store.containsAlias(RSA_ALIAS)) store.deleteEntry(RSA_ALIAS)
    }

    private fun encrypt(context: Context, value: String): String {
        if (Build.VERSION.SDK_INT >= 23) {
            val store = keyStore()
            val key = store.getKey(AES_ALIAS, null) ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                init(KeyGenParameterSpec.Builder(AES_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
                generateKey()
            }
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            val bytes = cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
            return "gcm:" + Base64.encodeToString(bytes, Base64.NO_WRAP)
        }
        val publicKey = legacyRsa(context)
        val cipher = Cipher.getInstance("RSA/ECB/PKCS1Padding")
        cipher.init(Cipher.ENCRYPT_MODE, publicKey)
        return "rsa:" + Base64.encodeToString(cipher.doFinal(value.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
    }

    private fun decrypt(context: Context, encoded: String): String {
        val bytes = Base64.decode(encoded.substringAfter(':'), Base64.NO_WRAP)
        return if (encoded.startsWith("gcm:")) {
            val key = keyStore().getKey(AES_ALIAS, null) ?: throw IllegalStateException("Protected key is unavailable")
            val iv = bytes.copyOfRange(0, 12)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            String(cipher.doFinal(bytes.copyOfRange(12, bytes.size)), Charsets.UTF_8)
        } else {
            val privateKey = keyStore().getKey(RSA_ALIAS, null) as? java.security.PrivateKey
                ?: throw IllegalStateException("Protected key is unavailable")
            val cipher = Cipher.getInstance("RSA/ECB/PKCS1Padding")
            cipher.init(Cipher.DECRYPT_MODE, privateKey)
            String(cipher.doFinal(bytes), Charsets.UTF_8)
        }
    }

    private fun legacyRsa(context: Context): java.security.PublicKey {
        val store = keyStore()
        val existing = store.getCertificate(RSA_ALIAS)
        if (existing != null) return existing.publicKey
        val start = Calendar.getInstance()
        val end = Calendar.getInstance().apply { add(Calendar.YEAR, 25) }
        val spec = KeyPairGeneratorSpec.Builder(context).setAlias(RSA_ALIAS)
            .setSubject(X500Principal("CN=DSH Remote Exec"))
            .setSerialNumber(BigInteger.ONE).setStartDate(start.time).setEndDate(end.time).build()
        return KeyPairGenerator.getInstance("RSA", "AndroidKeyStore").run { initialize(spec); generateKeyPair().public }
    }

    private fun keyStore(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
}
