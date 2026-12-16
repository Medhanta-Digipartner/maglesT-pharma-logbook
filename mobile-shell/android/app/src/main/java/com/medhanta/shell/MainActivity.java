package com.medhanta.shell;

import android.app.Dialog;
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
 * 4. Camera: the page's camera request (QR scan) is granted once Android's camera permission is (Capacitor asks it);
 *    the camera picture plays without a tap and without the web view's grey "play" poster.
 */
public class MainActivity extends BridgeActivity {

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
