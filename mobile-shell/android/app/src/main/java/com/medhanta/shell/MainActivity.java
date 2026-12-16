package com.medhanta.shell;

import android.Manifest;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.provider.Settings;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import java.util.Arrays;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.os.Message;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.BridgeWebViewClient;

/**
 * The whole app: Capacitor's web view showing the local start page (site address) and then the customer's own
 * Medhanta page. Three additions to Capacitor's defaults:
 * 1. Sign windows: LEAD's e-signature opens a small window (window.open) that hands its proof back to the page
 *    (postMessage) and closes itself. The web view allows such windows and shows each one over the page.
 * 2. Only https pages are opened inside the app; anything else goes to the phone's browser.
 * 3. Back: goes back in the page history; on the first page it returns to the start page (open again or change the
 *    site address) instead of closing the app.
 * 4. Camera: the page's camera request (QR scan) and a photo taken for the page (file chooser with capture) ask
 *    Android's camera permission here, once; granted, the page gets the camera. Refused for good ("Don't allow"
 *    twice, or switched off in Settings): a short dialog offers to open this app's settings. Only the https site the
 *    app shows gets the camera. The picture plays without a tap and without the web view's grey "play" poster.
 */
public class MainActivity extends BridgeActivity {

    // What to do once Android answers the camera question (one question at a time).
    private Runnable onCameraYes;
    private Runnable onCameraNo;
    private final ActivityResultLauncher<String> cameraQuestion = registerForActivityResult(
        new ActivityResultContracts.RequestPermission(),
        (granted) -> {
            Runnable yes = onCameraYes;
            Runnable no = onCameraNo;
            onCameraYes = null;
            onCameraNo = null;
            if (granted) {
                if (yes != null) yes.run();
            } else {
                if (no != null) no.run();
                // No question was shown, or "Don't allow" again: Android will not ask any more; Settings can.
                if (!shouldShowRequestPermissionRationale(Manifest.permission.CAMERA)) offerSettings();
            }
        }
    );

    private boolean cameraAllowed() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
    }

    /** Runs yes once the camera is allowed (asking Android first if needed), else no. */
    private void withCamera(Runnable yes, Runnable no) {
        if (cameraAllowed()) {
            yes.run();
            return;
        }
        if (onCameraNo != null) onCameraNo.run();
        onCameraYes = yes;
        onCameraNo = no;
        cameraQuestion.launch(Manifest.permission.CAMERA);
    }

    private void offerSettings() {
        new AlertDialog.Builder(this)
            .setTitle("Camera is off for this app")
            .setMessage("To scan QR labels, allow the camera for this app. Open settings?")
            .setPositiveButton("Open settings", (d, w) -> {
                Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getPackageName(), null));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
            })
            .setNegativeButton("Not now", null)
            .show();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        final Bridge bridge = getBridge();
        final WebView web = bridge.getWebView();
        WebSettings s = web.getSettings();
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        // The QR scan's camera picture plays without a tap (Capacitor sets this too; said here so it stays so).
        s.setMediaPlaybackRequiresUserGesture(false);
        CookieManager.getInstance().setAcceptCookie(true);

        bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if ("https".equals(url.getScheme())) return false;
                return super.shouldOverrideUrlLoading(view, request);
            }
        });
        web.setWebChromeClient(new SignWindows(bridge));

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                String local = bridge.getLocalUrl();
                String now = web.getUrl();
                if (web.canGoBack()) {
                    web.goBack();
                } else if (now != null && !now.startsWith(local)) {
                    web.loadUrl(local + "/?menu=1");
                } else {
                    finish();
                }
            }
        });
    }

    /** Capacitor's chrome client (camera permission, file chooser) plus windows opened by the page. */
    private class SignWindows extends BridgeWebChromeClient {
        SignWindows(Bridge bridge) {
            super(bridge);
        }

        // The page asks for the camera (QR scan): only the https site shown in the app, only the camera.
        @Override
        public void onPermissionRequest(final PermissionRequest request) {
            boolean video = Arrays.asList(request.getResources()).contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE);
            Uri origin = request.getOrigin();
            String page = getBridge().getWebView().getUrl();
            String pageHost = page == null ? null : Uri.parse(page).getHost();
            if (!video || origin == null || !"https".equals(origin.getScheme()) || pageHost == null || !pageHost.equals(origin.getHost())) {
                super.onPermissionRequest(request);
                return;
            }
            final String[] camera = { PermissionRequest.RESOURCE_VIDEO_CAPTURE };
            withCamera(() -> request.grant(camera), request::deny);
        }

        @Override
        public void onPermissionRequestCanceled(PermissionRequest request) {
            onCameraYes = null;
            onCameraNo = null;
            super.onPermissionRequestCanceled(request);
        }

        // A photo for the page (Take a photo of the label): the same camera question first, then Capacitor's picker.
        @Override
        public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (params.isCaptureEnabled() && !cameraAllowed()) {
                withCamera(() -> super.onShowFileChooser(webView, callback, params), () -> callback.onReceiveValue(null));
                return true;
            }
            return super.onShowFileChooser(webView, callback, params);
        }

        // No grey "play" poster on a video before its first frame (the QR scan's camera picture).
        @Override
        public Bitmap getDefaultVideoPoster() {
            return Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
        }

        @Override
        public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
            final WebView child = new WebView(MainActivity.this);
            WebSettings cs = child.getSettings();
            cs.setJavaScriptEnabled(true);
            cs.setDomStorageEnabled(true);
            CookieManager.getInstance().setAcceptThirdPartyCookies(child, true);
            child.setLayoutParams(new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            final Dialog dialog = new Dialog(MainActivity.this, android.R.style.Theme_DeviceDefault_Light_NoActionBar);
            dialog.setContentView(child);
            // Closing the window by Back counts as cancelling, as closing the browser window does.
            dialog.setOnDismissListener(d -> child.destroy());
            child.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                    return !"https".equals(r.getUrl().getScheme());
                }
            });
            child.setWebChromeClient(new WebChromeClient() {
                @Override
                public void onCloseWindow(WebView window) {
                    dialog.dismiss();
                }
            });
            WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
            transport.setWebView(child);
            resultMsg.sendToTarget();
            dialog.show();
            return true;
        }
    }
}
