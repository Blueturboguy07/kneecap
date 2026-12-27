package dev.kneecap.app;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;

/**
 * "Report a Bug" in the menu of the app's icon (res/xml/shortcuts.xml). Android ends the task of the app before
 * it starts a shortcut, so this activity has a task of its own and gives the call to the running app.
 */
public class ReportShortcut extends Activity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // First a normal start: Android repeats the first intent when the person comes back later from Recents.
        start(Intent.ACTION_MAIN);
        start(PublikGatePlugin.ACTION_REPORT);
        finish();
    }

    private void start(String action) {
        startActivity(new Intent(action, null, this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }
}
