package org.diakoplayer.remote

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.pm.PackageManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.JsResult
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException
import java.util.Collections
import java.util.concurrent.Executors

/**
 * Casca nativa do controle: mostra a interface web empacotada (pasta /web) num WebView e
 * oferece o que o navegador não consegue: descoberta do PC por UDP, botões de volume,
 * tela ligada, notificação de mídia (tela de bloqueio) e botão Voltar inteligente.
 */
class MainActivity : Activity() {

    private lateinit var webView: WebView
    private val io = Executors.newSingleThreadExecutor()

    /** Só manda os botões físicos de volume para o PC quando há um player conectado. */
    @Volatile
    private var volumeKeysToPc = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = FrameLayout(this)
        root.setBackgroundColor(0xFF0B0B0F.toInt())
        webView = WebView(this)
        root.addView(webView, FrameLayout.LayoutParams(-1, -1))
        setContentView(root)

        // Respeita barra de status e de navegação (Android 15 força edge-to-edge).
        root.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val b = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
                v.setPadding(b.left, b.top, b.right, b.bottom)
            } else {
                @Suppress("DEPRECATION")
                v.setPadding(
                    insets.systemWindowInsetLeft, insets.systemWindowInsetTop,
                    insets.systemWindowInsetRight, insets.systemWindowInsetBottom,
                )
            }
            insets
        }

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            allowFileAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }
        webView.overScrollMode = View.OVER_SCROLL_NEVER
        webView.setBackgroundColor(0xFF0B0B0F.toInt())
        webView.addJavascriptInterface(Bridge(), "DiakoNative")
        webView.webViewClient = AssetClient()
        // Sem WebChromeClient o confirm() do JavaScript retorna sempre falso e o usuário
        // não consegue confirmar "limpar fila" ou "montar a fila do louvor".
        webView.webChromeClient = DialogClient()

        // Comandos da notificação / tela de bloqueio vão para a interface web.
        MediaService.onCommand = { cmd ->
            runOnUiThread {
                webView.evaluateJavascript(
                    "window.diakoMediaCommand && window.diakoMediaCommand(${JSONObject.quote(cmd)})",
                    null,
                )
            }
        }
        askNotificationPermission()
        registerBackCallback()

        if (savedInstanceState != null) webView.restoreState(savedInstanceState)
        else webView.loadUrl("http://$ASSET_HOST/index.html")
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    // Botões físicos de volume controlam o volume do PC (quando conectado).
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val dir = when (event.keyCode) {
            KeyEvent.KEYCODE_VOLUME_UP -> 1
            KeyEvent.KEYCODE_VOLUME_DOWN -> -1
            else -> 0
        }
        if (dir != 0) {
            if (!volumeKeysToPc) return super.dispatchKeyEvent(event)
            if (event.action == KeyEvent.ACTION_DOWN) {
                webView.evaluateJavascript("window.diakoVolumeStep && window.diakoVolumeStep($dir)", null)
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    /** Voltar: fecha modais/abas antes de mandar o app para segundo plano. */
    private fun goBack() {
        webView.evaluateJavascript("window.diakoBack ? window.diakoBack() : false") { result ->
            if (result != "true") moveTaskToBack(true)
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        goBack()
    }

    @SuppressLint("NewApi")
    private fun registerBackCallback() {
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,
            ) { goBack() }
        }
    }

    private fun askNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return
        val granted = checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            runCatching { requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 7) }
        }
    }

    override fun onDestroy() {
        MediaService.onCommand = null
        // Sem a interface viva os botões da notificação não teriam para onde ir.
        MediaService.stop(this)
        io.shutdownNow()
        webView.destroy()
        super.onDestroy()
    }

    /** Diálogos do JavaScript (alert/confirm) — o WebView do Android não mostra sozinho. */
    private inner class DialogClient : WebChromeClient() {
        override fun onJsAlert(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
            if (result == null) return false
            AlertDialog.Builder(this@MainActivity)
                .setMessage(message)
                .setPositiveButton(android.R.string.ok) { _, _ -> result.confirm() }
                .setOnCancelListener { result.cancel() }
                .show()
            return true
        }

        override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
            if (result == null) return false
            AlertDialog.Builder(this@MainActivity)
                .setMessage(message)
                .setPositiveButton(android.R.string.ok) { _, _ -> result.confirm() }
                .setNegativeButton(android.R.string.cancel) { _, _ -> result.cancel() }
                .setOnCancelListener { result.cancel() }
                .show()
            return true
        }
    }

    /** Serve os arquivos de assets/web como se fossem um site http://app.diakoplayer/. */
    private inner class AssetClient : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url
            if (url.host != ASSET_HOST) return null
            var path = url.path?.trimStart('/') ?: ""
            if (path.isEmpty()) path = "index.html"
            if (path.contains("..")) return null
            return try {
                val stream = assets.open("web/$path")
                val mime = when (path.substringAfterLast('.').lowercase()) {
                    "html" -> "text/html"
                    "js" -> "text/javascript"
                    "css" -> "text/css"
                    "json", "webmanifest" -> "application/json"
                    "png" -> "image/png"
                    "svg" -> "image/svg+xml"
                    else -> "application/octet-stream"
                }
                WebResourceResponse(mime, "utf-8", stream)
            } catch (e: Exception) {
                WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), null)
            }
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            // Links externos (ex.: abrir no YouTube) vão para o navegador.
            if (request.url.host == ASSET_HOST) return false
            try {
                startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, request.url))
            } catch (_: Exception) {
            }
            return true
        }
    }

    private inner class Bridge {
        @JavascriptInterface
        fun discover() {
            io.execute {
                val found = discoverPlayers()
                val json = JSONObject.quote(found.toString())
                runOnUiThread {
                    webView.evaluateJavascript("window.onDiakoDiscovered && window.onDiakoDiscovered($json)", null)
                }
            }
        }

        @JavascriptInterface
        fun keepScreenOn(on: Boolean) {
            runOnUiThread {
                if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }

        /** Estado da música (JSON) para a notificação e a tela de bloqueio. */
        @JavascriptInterface
        fun mediaUpdate(json: String) {
            runOnUiThread {
                val obj = runCatching { JSONObject(json) }.getOrNull() ?: return@runOnUiThread
                val connected = obj.optBoolean("connected", false)
                volumeKeysToPc = connected
                if (connected) MediaService.start(this@MainActivity, json)
                else MediaService.stop(this@MainActivity)
            }
        }

        @JavascriptInterface
        fun platform(): String = "android"
    }

    /** Envia um broadcast UDP e coleta as respostas dos PCs com DiakoPlayer aberto. */
    private fun discoverPlayers(): JSONArray {
        val result = JSONArray()
        val seen = HashSet<String>()
        val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        val lock = wifi.createMulticastLock("diakoplayer-discovery").apply { setReferenceCounted(false) }
        try {
            lock.acquire()
            DatagramSocket().use { sock ->
                sock.broadcast = true
                sock.soTimeout = 400
                val payload = DISCOVERY_MAGIC.toByteArray()
                val targets = buildList {
                    add(InetAddress.getByName("255.255.255.255"))
                    // Broadcast real de cada interface (funciona em rede /16, /22, /23...).
                    addAll(broadcastAddresses())
                }.distinct()
                val deadline = System.currentTimeMillis() + 2000
                var nextSend = 0L
                val buf = ByteArray(2048)
                while (System.currentTimeMillis() < deadline) {
                    val now = System.currentTimeMillis()
                    if (now >= nextSend) {
                        for (t in targets) {
                            try {
                                sock.send(DatagramPacket(payload, payload.size, t, DISCOVERY_PORT))
                            } catch (_: Exception) {
                            }
                        }
                        nextSend = now + 700
                    }
                    try {
                        val packet = DatagramPacket(buf, buf.size)
                        sock.receive(packet)
                        val obj = JSONObject(String(packet.data, 0, packet.length))
                        if (obj.optString("app") != "diakoplayer") continue
                        val host = packet.address.hostAddress ?: continue
                        val key = "$host:${obj.optInt("port")}"
                        if (seen.add(key)) {
                            obj.put("host", host)
                            result.put(obj)
                        }
                    } catch (_: SocketTimeoutException) {
                    } catch (_: Exception) {
                    }
                }
            }
        } catch (_: Exception) {
        } finally {
            if (lock.isHeld) lock.release()
        }
        return result
    }

    /** Endereços de broadcast de todas as interfaces ativas (IPv4). */
    private fun broadcastAddresses(): List<InetAddress> {
        val out = ArrayList<InetAddress>()
        try {
            for (nif in Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!nif.isUp || nif.isLoopback) continue
                for (ia in nif.interfaceAddresses) {
                    val b = ia.broadcast ?: continue
                    if (b.address.size == 4) out.add(b)
                }
            }
        } catch (_: Exception) {
        }
        return out
    }

    companion object {
        private const val ASSET_HOST = "app.diakoplayer"
        private const val DISCOVERY_PORT = 26539
        private const val DISCOVERY_MAGIC = "DIAKOPLAYER_DISCOVER"
    }
}
