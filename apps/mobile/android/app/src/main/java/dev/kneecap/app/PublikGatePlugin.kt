package dev.kneecap.app

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.system.Os
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.IOException
import kotlin.system.exitProcess

/**
 * Sign in with publik: the Android half of
 * packages/native-bridge/src/publik-host.ts. The gate itself (the screens,
 * the wallet checks, usage counting) is TypeScript:
 * apps/mobile/src/publik/publik.ts. This plugin gives it:
 *  - launchInfo: the app version, the device, and the launch settings
 *    (extras of the launching intent) named in SETTING_NAMES. Only a
 *    debuggable build reads them: a release build has no test hooks;
 *  - readFile / writeFile / removeFile: noBackupFilesDir/publik/<name>,
 *    mode 0600, for three names only (the credential, the install ID, the
 *    opt-out);
 *  - openSignIn: Sign in with publik INSIDE the app. publik's sign-in page
 *    (/embed/claim/<code>) in a full-screen WebView of the app
 *    (PublikSignInDialog, below). No browser and no Custom Tab opens. It
 *    resolves { result: "done" } when the page reaches /embed/done and
 *    { result: "closed" } when the person taps Close or the back button;
 *  - openBrowser: a Settings page (Help and support, Privacy policy, Delete
 *    account, a license's source) in a Custom Tab. The sign-in never uses it;
 *  - finishSelfTest: logs the self-test line (logcat tag "publik"), then
 *    ends the app;
 *  - the "foreground" event: the app came back to the front (for example
 *    when the Custom Tab of a Settings page closes);
 *  - the "report" event: "Report a Bug" in the menu of the app's icon
 *    (ReportShortcut), or the bug button of the sign-in view. The page is in
 *    the web app. The event waits for the web app to listen;
 *  - the back key: it closes the page "Report a Bug" first;
 *  - showFirstRun: kneecap's first-run screen (FirstRunActivity), once per
 *    install. The web app calls it AFTER the gate, so "Sign in with publik"
 *    is the first screen of a new install (PUBLIK_GATE_MODE=required).
 * Registered in MainActivity.onCreate.
 */
@CapacitorPlugin(name = "PublikGate")
class PublikGatePlugin : Plugin() {
	companion object {
		const val TAG = "publik"

		/** The intent of ReportShortcut for MainActivity. */
		const val ACTION_REPORT = "dev.kneecap.app.REPORT_A_BUG"

		/** The launch settings the gate reads (debuggable builds only). Nothing else is read. */
		@JvmField
		val SETTING_NAMES = listOf("PUBLIK_SELF_TEST", "PUBLIK_API_BASE_URL", "DO_NOT_TRACK", "PUBLIK_TELEMETRY", "PUBLIK_TELEMETRY_DEBUG")

		/** A debug build (the CI test APK). Launch settings are test hooks: a release build ignores them. */
		@JvmStatic
		fun isDebuggable(context: Context): Boolean =
			(context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

		private val ALLOWED_NAMES = Regex("^(apps/[a-z0-9-]+\\.json|telemetry\\.json|consent\\.json)$")
		private val MODE_0600 = "600".toInt(8)

		/** One launch setting: `adb shell am start -n dev.kneecap.app/.FirstRunActivity --es PUBLIK_SELF_TEST 1`. */
		@JvmStatic
		fun launchSetting(intent: Intent?, name: String): String? {
			val extras = intent?.extras ?: return null
			@Suppress("DEPRECATION")
			val value = extras.get(name)?.toString()
			return if (value.isNullOrEmpty()) null else value
		}
	}

	private fun fileFor(name: String?): File? {
		if (name == null || !ALLOWED_NAMES.matches(name)) return null
		return File(File(context.noBackupFilesDir, "publik"), name)
	}

	/** The sign-in view that is open over the app (openSignIn), if any. Main thread only. */
	private var signInView: PublikSignInDialog? = null

	override fun load() {
		activity.onBackPressedDispatcher.addCallback(object : OnBackPressedCallback(true) {
			override fun handleOnBackPressed() {
				bridge.webView.evaluateJavascript("PublikReport.closeReport()") { closed ->
					if (closed == "true") return@evaluateJavascript
					// The page was not open: the key does what it does in every app.
					isEnabled = false
					activity.onBackPressedDispatcher.onBackPressed()
					isEnabled = true
				}
			}
		})
	}

	override fun handleOnNewIntent(intent: Intent?) {
		super.handleOnNewIntent(intent)
		if (intent?.action == ACTION_REPORT) openReport()
	}

	/** Opens the page "Report a Bug" of the web app. The sign-in view covers the web app, so it closes first. */
	private fun openReport() {
		signInView?.end(PublikSignInDialog.CLOSED)
		notifyListeners("report", JSObject(), true)
	}

	override fun handleOnResume() {
		super.handleOnResume()
		notifyListeners("foreground", JSObject())
	}

	override fun handleOnDestroy() {
		signInView?.end(PublikSignInDialog.CLOSED)
		signInView = null
		super.handleOnDestroy()
	}

	@PluginMethod
	fun launchInfo(call: PluginCall) {
		val settings = JSObject()
		if (isDebuggable(context)) {
			for (name in SETTING_NAMES) launchSetting(activity?.intent, name)?.let { settings.put(name, it) }
		}
		val version = try {
			context.packageManager.getPackageInfo(context.packageName, 0).versionName
		} catch (e: Exception) {
			null
		}
		val abi = Build.SUPPORTED_ABIS.firstOrNull() ?: ""
		val arch = when {
			abi.startsWith("arm64") -> "arm64"
			abi == "x86_64" -> "x64"
			else -> ""
		}
		val result = JSObject()
		result.put("appVersion", version ?: "")
		result.put("deviceName", Build.MODEL ?: "Android")
		result.put("arch", arch)
		result.put("system", "Android ${Build.VERSION.RELEASE}, ${Build.MODEL}")
		result.put("settings", settings)
		call.resolve(result)
	}

	@PluginMethod
	fun readFile(call: PluginCall) {
		val file = fileFor(call.getString("name")) ?: return call.reject("publik: this file name is not allowed.")
		val result = JSObject()
		if (file.isFile) {
			try {
				result.put("text", file.readText())
			} catch (e: IOException) {
				Log.w(TAG, "could not read ${file.name}")
			}
		}
		call.resolve(result)
	}

	@PluginMethod
	fun writeFile(call: PluginCall) {
		val file = fileFor(call.getString("name"))
		val text = call.getString("text")
		if (file == null || text == null) return call.reject("publik: this file name is not allowed.")
		val result = JSObject()
		try {
			val dir = file.parentFile ?: throw IOException("no folder")
			if (!dir.isDirectory && !dir.mkdirs()) throw IOException("no folder")
			if (call.getBoolean("exclusive", false) == true) {
				if (!file.createNewFile()) {
					result.put("written", false) // the file is there already
					return call.resolve(result)
				}
				Os.chmod(file.path, MODE_0600)
				file.writeText(text)
			} else {
				val tmp = File(dir, "${file.name}.tmp")
				tmp.writeText(text)
				Os.chmod(tmp.path, MODE_0600)
				if (!tmp.renameTo(file)) throw IOException("rename failed")
			}
			result.put("written", true)
		} catch (e: Exception) {
			Log.w(TAG, "could not write ${file.name}")
			result.put("written", false)
		}
		call.resolve(result)
	}

	@PluginMethod
	fun removeFile(call: PluginCall) {
		val file = fileFor(call.getString("name")) ?: return call.reject("publik: this file name is not allowed.")
		if (file.exists() && !file.delete()) Log.w(TAG, "could not delete ${file.name}")
		val result = JSObject()
		result.put("removed", !file.exists())
		call.resolve(result)
	}

	@PluginMethod
	fun showFirstRun(call: PluginCall) {
		if (FirstRunActivity.hasCompletedFirstRun(context)) return call.resolve()
		val intent = Intent(context, FirstRunActivity::class.java).putExtra(FirstRunActivity.EXTRA_SHOW_PRIMER, true)
		startActivityForResult(call, intent, "firstRunClosed")
	}

	/** Get Started (seen) or Back (shows again next time): the app goes on. The bug button: the web app opens the page, then it asks for the screen again. */
	@ActivityCallback
	private fun firstRunClosed(call: PluginCall?, result: ActivityResult) {
		call?.resolve(JSObject().put("report", result.resultCode == FirstRunActivity.RESULT_REPORT))
	}

	/** Sign in with publik inside the app (PublikSignInDialog). Only publik's /embed/claim/<code> page. */
	@PluginMethod
	fun openSignIn(call: PluginCall) {
		val url = call.getString("url")
		if (url == null || !PublikSignInDialog.isEmbedClaim(url)) return call.reject("publik: not publik's sign-in page.")
		val act = activity ?: return call.reject("publik: the app is not ready.")
		act.runOnUiThread {
			signInView?.end(PublikSignInDialog.CLOSED) // one sign-in view at a time
			val view = PublikSignInDialog(act, url, ::openReport) { ended, result ->
				if (signInView === ended) signInView = null
				val out = JSObject()
				out.put("result", result)
				call.resolve(out)
			}
			signInView = view
			view.show()
		}
	}

	/** A Settings page (never the sign-in) in a Custom Tab. */
	@PluginMethod
	fun openBrowser(call: PluginCall) {
		val uri = call.getString("url")?.let { Uri.parse(it) }
		if (uri == null || (uri.scheme != "https" && uri.scheme != "http")) return call.reject("publik: not a web address.")
		val act = activity ?: return call.reject("publik: the app is not ready.")
		// A Custom Tab without the androidx.browser library: ACTION_VIEW plus the
		// Custom Tabs session extra (developer.chrome.com/docs/android/custom-tabs).
		// A browser without Custom Tabs opens the page as a normal page.
		val intent = Intent(Intent.ACTION_VIEW, uri)
		intent.putExtras(Bundle().apply { putBinder("android.support.customtabs.extra.SESSION", null) })
		act.runOnUiThread {
			try {
				act.startActivity(intent)
				call.resolve()
			} catch (e: ActivityNotFoundException) {
				call.reject("publik: no browser on this phone.")
			}
		}
	}

	@PluginMethod
	fun finishSelfTest(call: PluginCall) {
		val line = call.getString("line") ?: "publik self-test: failed: no result"
		Log.i(TAG, line)
		println(line)
		call.resolve()
		Handler(Looper.getMainLooper()).postDelayed({
			activity?.finishAndRemoveTask()
			exitProcess(0)
		}, 200)
	}
}

/**
 * Sign in with publik inside the app: publik's /embed/claim/<code> page in a
 * full-screen WebView over the app. The rules (the same as
 * publikhq.com/sdk/publik.rn.md, PublikSignIn.tsx):
 *  - no browser opens: the view never gives a URL to another app (no
 *    Intent, no Custom Tab). Multiple windows are off, so a link that asks
 *    for a new window loads in this same view;
 *  - https only: every other address (mailto:, tel:, intent:, an app's own
 *    scheme) goes nowhere;
 *  - it keeps nothing: no cache, no form data, and when it closes the
 *    cookies and the web storage of publik's site are deleted (as the
 *    react-native-webview `incognito` mode does, the cookies of the app's
 *    other web views go too; kneecap's own web view uses none);
 *  - it ends with DONE when the page reaches https://publikhq.com/embed/done
 *    (or a path under it), and with CLOSED when the person taps Close or the
 *    back button. The gate then reads GET /wallet again.
 */
class PublikSignInDialog(
	private val activity: Activity,
	private val startUrl: String,
	private val onReport: () -> Unit,
	private val onEnd: (PublikSignInDialog, String) -> Unit,
) {
	companion object {
		const val DONE = "done"
		const val CLOSED = "closed"
		private const val HOST = "publikhq.com"
		private const val ORIGIN = "https://publikhq.com"

		/** The page the view may start on: https://publikhq.com/embed/claim/<code>. */
		@JvmStatic
		fun isEmbedClaim(url: String?): Boolean {
			if (url == null || url.any { it.isWhitespace() || it == '\\' }) return false
			val uri = Uri.parse(url)
			val path = uri.path ?: return false
			return uri.scheme == "https" && uri.host == HOST && uri.port == -1 && uri.userInfo == null &&
				path.startsWith("/embed/claim/") && path.length > "/embed/claim/".length
		}

		/** The last page of the sign-in: https://publikhq.com/embed/done, or a path under it. */
		@JvmStatic
		fun isEmbedDone(url: String?): Boolean {
			if (url == null) return false
			val uri = Uri.parse(url)
			val path = uri.path ?: return false
			return uri.scheme == "https" && uri.host == HOST && uri.port == -1 &&
				(path == "/embed/done" || path.startsWith("/embed/done/"))
		}
	}

	private var ended = false
	/** The page asked for /embed/done: the sign-in is over, also when that page then fails to load. */
	private var reachedDone = false
	private val dialog = Dialog(activity, android.R.style.Theme_Material_Light_NoActionBar)
	private val web = WebView(activity)
	private val spinner = ProgressBar(activity)
	private val message = TextView(activity)

	private fun dp(value: Int): Int =
		TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), activity.resources.displayMetrics).toInt()

	@SuppressLint("SetJavaScriptEnabled")
	@Suppress("DEPRECATION") // saveFormData, the bar colors and SOFT_INPUT_ADJUST_RESIZE (API 29)
	fun show() {
		// Nothing of an earlier sign-in is left (incognito).
		CookieManager.getInstance().removeAllCookies(null)

		web.settings.apply {
			javaScriptEnabled = true
			domStorageEnabled = true
			setSupportMultipleWindows(false) // a link that asks for a new window loads in this view, never in another app
			javaScriptCanOpenWindowsAutomatically = false
			cacheMode = WebSettings.LOAD_NO_CACHE
			allowFileAccess = false
			allowContentAccess = false
			mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
			saveFormData = false
		}
		CookieManager.getInstance().setAcceptThirdPartyCookies(web, false)
		web.setBackgroundColor(Color.WHITE)
		web.contentDescription = "publik sign-in page"
		web.webViewClient = object : WebViewClient() {
			override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
				val url = request.url
				val scheme = url.scheme?.lowercase()
				if (scheme == "https") {
					if (request.isForMainFrame && isEmbedDone(url.toString())) reachedDone = true
					return false // this view loads it
				}
				// A frame inside the page may start empty (about:blank). Nothing else that is not https
				// loads, and nothing is handed to another app.
				return !(scheme == "about" && !request.isForMainFrame)
			}

			override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
				if (isEmbedDone(url)) reachedDone = true
				message.visibility = View.GONE
			}

			override fun onPageFinished(view: WebView, url: String?) {
				spinner.visibility = View.GONE
				if (reachedDone || isEmbedDone(url)) end(DONE)
			}

			override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
				// A page that moves to /embed/done without a new load (history.pushState).
				if (isEmbedDone(url) && view.progress >= 100) end(DONE)
			}

			override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
				if (!request.isForMainFrame) return
				spinner.visibility = View.GONE
				if (reachedDone) return end(DONE) // the sign-in is over; the gate asks publik
				message.visibility = View.VISIBLE
			}

			override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
				end(CLOSED) // the page's process ended: close the view, never the app
				return true
			}
		}

		val close = Button(activity, null, android.R.attr.borderlessButtonStyle).apply {
			text = "Close"
			isAllCaps = false
			setTextColor(Color.BLACK)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
			typeface = Typeface.DEFAULT_BOLD
			minHeight = dp(48)
			minWidth = dp(64)
			contentDescription = "Close"
			setOnClickListener { end(CLOSED) }
		}
		val report = ImageButton(activity).apply {
			setImageResource(R.drawable.ic_publik_bug)
			imageTintList = ColorStateList.valueOf(Color.BLACK)
			setBackgroundResource(R.drawable.publik_bug_circle)
			backgroundTintList = ColorStateList.valueOf(Color.rgb(237, 237, 237))
			contentDescription = activity.getString(R.string.publik_report_a_bug)
			setOnClickListener { onReport() }
		}
		val bar = LinearLayout(activity).apply {
			orientation = LinearLayout.HORIZONTAL
			gravity = Gravity.END or Gravity.CENTER_VERTICAL
			setPadding(dp(8), 0, dp(8), 0)
			addView(report, LinearLayout.LayoutParams(dp(48), dp(48)))
			addView(close, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
		}
		message.apply {
			text = "publik is not reachable. Check your connection, then tap Close and try again."
			setTextColor(Color.DKGRAY)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
			gravity = Gravity.CENTER
			setPadding(dp(24), 0, dp(24), 0)
			visibility = View.GONE
		}
		val page = FrameLayout(activity).apply {
			addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
			addView(spinner, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
			addView(message, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
		}
		val root = LinearLayout(activity).apply {
			orientation = LinearLayout.VERTICAL
			setBackgroundColor(Color.WHITE)
			addView(bar, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
			addView(page, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
		}
		dialog.setContentView(root)
		val window = dialog.window
		window?.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
		window?.statusBarColor = Color.WHITE
		window?.navigationBarColor = Color.WHITE
		if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && window != null) {
			// The view draws under the system bars and keeps the Close button, the page and the
			// keyboard's room out from under them itself; dark icons on the white bars.
			window.setDecorFitsSystemWindows(false)
			window.insetsController?.setSystemBarsAppearance(
				WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS,
				WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS,
			)
			root.setOnApplyWindowInsetsListener { v, insets ->
				val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
				v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
				WindowInsets.CONSUMED
			}
		} else {
			window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
		}
		dialog.setCancelable(true)
		dialog.setOnCancelListener { end(CLOSED) } // the back button
		dialog.setOnDismissListener { end(CLOSED) }
		dialog.show()
		web.loadUrl(startUrl)
	}

	/** Closes the view, deletes what the page left, and reports how it ended, once. */
	fun end(result: String) {
		if (ended) return
		ended = true
		dialog.setOnDismissListener(null)
		dialog.setOnCancelListener(null)
		try {
			if (dialog.isShowing) dialog.dismiss()
		} catch (e: Exception) {
			Log.w(PublikGatePlugin.TAG, "could not close the sign-in view")
		}
		try {
			web.stopLoading()
			web.clearHistory()
			web.clearFormData()
			web.clearCache(true)
			WebStorage.getInstance().deleteOrigin(ORIGIN)
			CookieManager.getInstance().removeAllCookies(null)
			CookieManager.getInstance().flush()
			web.destroy()
		} catch (e: Exception) {
			Log.w(PublikGatePlugin.TAG, "could not clear the sign-in view")
		}
		onEnd(this, result)
	}
}
