package com.jiancai.app

import android.content.ContentValues
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class MainActivity : TauriActivity() {
  private var webViewRef: WebView? = null
  private var filePickerLauncher: ActivityResultLauncher<Array<String>>? = null

  private val securePrefs by lazy {
    getSharedPreferences("jiancai_secure", MODE_PRIVATE)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    // 安卓 15+ 强制全面屏：由原生层统一处理状态栏、刘海和输入法安全区，
    // 再把已处理的 inset 归零，避免 WebView 再按 CSS safe-area 重复留白。
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, windowInsets ->
      val types = WindowInsetsCompat.Type.systemBars() or
        WindowInsetsCompat.Type.displayCutout() or
        WindowInsetsCompat.Type.ime()
      val insets = windowInsets.getInsets(types)
      view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
      WindowInsetsCompat.Builder(windowInsets)
        .setInsets(types, Insets.NONE)
        .build()
    }
    ViewCompat.requestApplyInsets(content)

    // 用于“恢复备份 / 导入 CSV”时选择本机文件
    filePickerLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
      deliverPickedFile(uri)
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webViewRef = webView
    val night = (resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
      android.content.res.Configuration.UI_MODE_NIGHT_YES
    val launchBg = android.graphics.Color.parseColor(if (night) "#16161a" else "#ffffff")
    runOnUiThread { webView.setBackgroundColor(launchBg) }

    webView.addJavascriptInterface(object {
      // 主题切换时同步状态栏、导航栏图标明暗，避免浅色主题配白图标看不见
      @JavascriptInterface
      fun setTheme(theme: String) {
        runOnUiThread {
          val light = theme == "light"
          val controller = WindowCompat.getInsetsController(window, window.decorView)
          controller.isAppearanceLightStatusBars = light
          controller.isAppearanceLightNavigationBars = light
        }
      }

      // ---------- 系统凭据库（Android Keystore 加密后存 SharedPreferences） ----------
      @JavascriptInterface
      fun secureGet(key: String): String {
        if (key !in ALLOWED_SECRET_KEYS) return "ERR|不支持的凭据项"
        return try {
          val stored = securePrefs.getString(key, null) ?: return "OK|"
          val parts = stored.split(":")
          if (parts.size != 2) return "ERR|凭据数据损坏"
          val cipher = Cipher.getInstance("AES/GCM/NoPadding")
          val spec = GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP))
          cipher.init(Cipher.DECRYPT_MODE, getOrCreateSecretKey(), spec)
          val plain = cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP))
          "OK|" + String(plain, Charsets.UTF_8)
        } catch (e: Throwable) {
          "ERR|读取系统凭据失败：" + (e.message ?: e.javaClass.simpleName)
        }
      }

      @JavascriptInterface
      fun secureSet(key: String, value: String): String {
        if (key !in ALLOWED_SECRET_KEYS) return "ERR|不支持的凭据项"
        return try {
          if (value.isEmpty()) {
            securePrefs.edit().remove(key).commit()
            return "OK"
          }
          val cipher = Cipher.getInstance("AES/GCM/NoPadding")
          cipher.init(Cipher.ENCRYPT_MODE, getOrCreateSecretKey())
          val encrypted = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
          val stored = Base64.encodeToString(cipher.iv, Base64.NO_WRAP) + ":" +
            Base64.encodeToString(encrypted, Base64.NO_WRAP)
          if (securePrefs.edit().putString(key, stored).commit()) "OK" else "ERR|保存系统凭据失败"
        } catch (e: Throwable) {
          "ERR|保存系统凭据失败：" + (e.message ?: e.javaClass.simpleName)
        }
      }

      @JavascriptInterface
      fun secureRemove(key: String): String {
        if (key !in ALLOWED_SECRET_KEYS) return "ERR|不支持的凭据项"
        return try {
          securePrefs.edit().remove(key).commit()
          "OK"
        } catch (e: Throwable) {
          "ERR|清除系统凭据失败：" + (e.message ?: e.javaClass.simpleName)
        }
      }

      // ---------- 导出文件：写到系统“下载/简账” ----------
      @JavascriptInterface
      fun saveTextFile(fileName: String, mime: String, content: String): String {
        val result = try {
          val safeName = sanitizeFileName(fileName)
          val bytes = content.toByteArray(Charsets.UTF_8)
          val mimeType = if (mime.isBlank()) "application/octet-stream" else mime
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
              put(MediaStore.Downloads.DISPLAY_NAME, safeName)
              put(MediaStore.Downloads.MIME_TYPE, mimeType)
              put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/简账")
              put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val resolver = applicationContext.contentResolver
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
              ?: throw IllegalStateException("无法在下载目录创建文件")
            try {
              val out = resolver.openOutputStream(uri)
                ?: throw IllegalStateException("无法打开输出文件")
              out.use { it.write(bytes) }
              val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
              resolver.update(uri, done, null, null)
            } catch (e: Throwable) {
              try { resolver.delete(uri, null, null) } catch (_: Throwable) {}
              throw e
            }
            "OK|下载/简账/$safeName"
          } else {
            // 安卓 9 及以下写到应用外部下载目录（文件管理器可访问）
            val base = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir
            val dir = File(base, "简账")
            if (!dir.exists() && !dir.mkdirs()) throw IllegalStateException("无法创建保存目录")
            val out = File(dir, safeName)
            FileOutputStream(out).use { it.write(bytes) }
            "OK|" + out.absolutePath
          }
        } catch (e: Throwable) {
          "ERR|" + (e.message ?: e.javaClass.simpleName)
        }
        return result.replace('\n', ' ').replace('\r', ' ')
      }

      // ---------- 选择本机文本文件（CSV / 备份） ----------
      @JavascriptInterface
      fun pickTextFile() {
        runOnUiThread {
          try {
            filePickerLauncher?.launch(arrayOf("*/*"))
              ?: sendPicked(JSONObject().put("ok", false).put("error", "文件选择器未就绪"))
          } catch (e: Throwable) {
            sendPicked(JSONObject().put("ok", false).put("error", e.message ?: "打开文件选择器失败"))
          }
        }
      }
    }, "JiancaiAndroid")
  }

  override fun onDestroy() {
    webViewRef = null
    super.onDestroy()
  }

  private fun deliverPickedFile(uri: Uri?) {
    val webView = webViewRef
    if (uri == null) {
      sendPicked(JSONObject().put("ok", false).put("cancelled", true))
      return
    }
    Thread {
      val payload = JSONObject()
      try {
        val name = queryDisplayName(uri) ?: uri.lastPathSegment ?: "未命名文件"
        val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() }
          ?: throw IllegalStateException("无法打开所选文件")
        if (bytes.size > 20 * 1024 * 1024) throw IllegalStateException("文件太大（超过 20MB）")
        payload.put("ok", true)
        payload.put("name", name)
        payload.put("content", String(bytes, Charsets.UTF_8))
      } catch (e: Throwable) {
        payload.put("ok", false)
        payload.put("error", e.message ?: e.javaClass.simpleName)
      }
      runOnUiThread {
        if (webView != null) {
          val expr = "window.__jiancaiFilePicked(" + JSONObject.quote(payload.toString()) + ")"
          webView.evaluateJavascript(expr, null)
        }
      }
    }.start()
  }

  private fun sendPicked(payload: JSONObject) {
    val webView = webViewRef ?: return
    val expr = "window.__jiancaiFilePicked(" + JSONObject.quote(payload.toString()) + ")"
    webView.evaluateJavascript(expr, null)
  }

  private fun queryDisplayName(uri: Uri): String? {
    return try {
      contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
        if (c.moveToFirst()) c.getString(0) else null
      }
    } catch (_: Throwable) {
      null
    }
  }

  private fun getOrCreateSecretKey(): SecretKey {
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val existing = ks.getEntry(SECRET_KEY_ALIAS, null) as? KeyStore.SecretKeyEntry
    if (existing != null) return existing.secretKey
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    gen.init(
      KeyGenParameterSpec.Builder(
        SECRET_KEY_ALIAS,
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
      )
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build()
    )
    return gen.generateKey()
  }

  private fun sanitizeFileName(name: String): String {
    var cleaned = name.trim()
    if (cleaned.isEmpty()) cleaned = "简账导出.txt"
    for (ch in charArrayOf('/', '\\', ':', '*', '?', '"', '<', '>', '|')) {
      cleaned = cleaned.replace(ch.toString(), "_")
    }
    cleaned = cleaned.filter { it.code >= 32 }.replace("..", "_").take(120)
    return if (cleaned.isBlank()) "简账导出.txt" else cleaned
  }

  companion object {
    private const val SECRET_KEY_ALIAS = "jiancai_secure_key"
    private val ALLOWED_SECRET_KEYS = setOf("webdav_pass", "sync_pass", "sync_user")
  }
}