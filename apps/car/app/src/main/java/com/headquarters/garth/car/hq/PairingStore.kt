package com.headquarters.garth.car.hq

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import com.headquarters.garth.car.voice.HqAddress
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONException
import org.json.JSONObject

/**
 * The credential and HQ's address, encrypted with an AES key that lives in the Android Keystore and can't be taken out of
 * the phone. The key doesn't ask for an unlocked phone, because Android Auto often runs with the phone locked in a pocket
 * or a cradle. That means anyone holding this phone in a car can use the app until it's revoked: see the README.
 */
class PairingStore(context: Context) {
    data class Pairing(val url: String, val credential: String)

    private val prefs = context.getSharedPreferences("pairing", Context.MODE_PRIVATE)

    fun load(): Pairing? {
        val sealed = prefs.getString(KEY_SEALED, null) ?: return null
        return try {
            val raw = Base64.decode(sealed, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, existingKey() ?: return null, GCMParameterSpec(TAG_BITS, raw, 0, IV_BYTES))
            val o = JSONObject(String(cipher.doFinal(raw, IV_BYTES, raw.size - IV_BYTES)))
            Pairing(o.getString("url"), o.getString("credential")).takeIf { HqAddress.allowed(it.url) }
        } catch (e: GeneralSecurityException) {
            Log.w(TAG, "The stored pairing can't be read") // never its content
            null
        } catch (e: IllegalArgumentException) {
            Log.w(TAG, "The stored pairing can't be read")
            null
        } catch (e: JSONException) {
            Log.w(TAG, "The stored pairing can't be read")
            null
        } catch (e: IOException) {
            Log.w(TAG, "The stored pairing can't be read")
            null
        }
    }

    fun save(pairing: Pairing) {
        require(HqAddress.allowed(pairing.url)) { "not an address the app may use" }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, existingKey() ?: newKey())
        val plain = JSONObject().put("url", pairing.url).put("credential", pairing.credential).toString().toByteArray()
        val sealed = cipher.iv + cipher.doFinal(plain)
        // commit, not apply: the screen says "paired" only once it really is
        check(prefs.edit().putString(KEY_SEALED, Base64.encodeToString(sealed, Base64.NO_WRAP)).commit()) { "couldn't save the pairing" }
    }

    fun clear() {
        prefs.edit().remove(KEY_SEALED).commit()
        keyStore().deleteEntry(KEY_ALIAS)
    }

    private fun keyStore() = KeyStore.getInstance(KEYSTORE).apply { load(null) }

    private fun existingKey(): SecretKey? = (keyStore().getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.secretKey

    private fun newKey(): SecretKey = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).run {
        init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        generateKey()
    }

    private companion object {
        const val TAG = "GarthCar"
        const val KEYSTORE = "AndroidKeyStore"
        const val KEY_ALIAS = "garth_car_pairing"
        const val KEY_SEALED = "sealed"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}
