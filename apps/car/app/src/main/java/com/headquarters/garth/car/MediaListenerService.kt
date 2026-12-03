package com.headquarters.garth.car

import android.service.notification.NotificationListenerService

/**
 * Does nothing. Android only lets an app list other apps' media sessions (MediaSessionManager.getActiveSessions) if the user has
 * given it Notification access, and that access is a notification listener's. This is that listener, and it overrides nothing:
 * no notification is ever read, stored or forwarded. [PhoneMediaReader] uses its component name and nothing else of it.
 */
class MediaListenerService : NotificationListenerService()
