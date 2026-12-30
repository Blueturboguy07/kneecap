package dev.kneecap.app;

import android.app.Application;

/** Starts the updates from publikhq.com (PublikUpdate.java) before the first page. */
public class KneecapApplication extends Application {
    @Override
    public void onCreate() {
        super.onCreate();
        PublikUpdate.late = true;
        PublikUpdate.busy = () -> !UpdatePlugin.free;
        PublikUpdate.start(this, "kneecap");
    }
}
