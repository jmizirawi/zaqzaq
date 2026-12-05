package com.zaqzaq_palestinian_dictionary.app

import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var webView: WebView? = null
  private var lastTop: Int = 0
  private var lastBottom: Int = 0
  private var lastLeft: Int = 0
  private var lastRight: Int = 0
  private var lastIme: Int = 0

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    ViewCompat.setOnApplyWindowInsetsListener(window.decorView) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      lastTop = bars.top
      lastBottom = bars.bottom
      lastLeft = bars.left
      lastRight = bars.right
      injectInsets()
      ViewCompat.onApplyWindowInsets(view, insets)
    }

    // Software keyboard. Listen on the content view rather than the decor view:
    // insets are dispatched down the hierarchy, so this keeps working even if
    // something upstream (wry) replaces the decor view's listener.
    ViewCompat.setOnApplyWindowInsetsListener(findViewById<View>(android.R.id.content)) { _, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      if (ime != lastIme) {
        lastIme = ime
        injectKeyboardHeight()
      }
      insets
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView
    Handler(Looper.getMainLooper()).postDelayed({
      injectInsets()
      injectKeyboardHeight()
    }, 300)
  }

  override fun onResume() {
    super.onResume()
    injectInsets()
    injectKeyboardHeight()
  }

  /**
   * Report the software keyboard's height to the page, which lifts its own layout
   * above it (see --keyboard-inset-bottom in App.vue).
   *
   * The page cannot work this out for itself: going edge-to-edge means the window is
   * no longer resized for the keyboard, so the WebView keeps its full height and
   * visualViewport reports no overlap — the keyboard simply covers whatever sits at
   * the bottom of the page, i.e. the chat input. What we send is the keyboard's
   * *overlap with our window*, so on versions that do still resize the window this is
   * 0 and the page correctly compensates for nothing.
   */
  private fun injectKeyboardHeight() {
    val wv = webView ?: return
    val height = lastIme / resources.displayMetrics.density
    wv.evaluateJavascript(
      "window.dispatchEvent(new CustomEvent('android-keyboard', { detail: $height }));",
      null
    )
  }

  private fun injectInsets() {
    val wv = webView ?: return
    val d = resources.displayMetrics.density
    val top = lastTop / d
    val bottom = lastBottom / d
    val left = lastLeft / d
    val right = lastRight / d
    wv.evaluateJavascript(
      """
      var s = document.documentElement.style;
      s.setProperty('--android-inset-top', '${top}px');
      s.setProperty('--android-inset-bottom', '${bottom}px');
      s.setProperty('--android-inset-left', '${left}px');
      s.setProperty('--android-inset-right', '${right}px');
      """.trimIndent(),
      null
    )
  }
}
