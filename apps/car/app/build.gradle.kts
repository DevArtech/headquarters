plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.headquarters.garth.car"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.headquarters.garth.car"
        minSdk = 26 // AudioFocusRequest
        targetSdk = 36
        versionCode = 24
        versionName = "0.1.23"
        // Headquarters' web app, opened by the launcher icon. The app's asset link is checked against this host.
        manifestPlaceholders["hqHost"] = (project.findProperty("hqHost") as String?) ?: "hq.tailnet-example.ts.net" // set hqHost in ~/.gradle/gradle.properties, or pass -PhqHost=
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.isIncludeAndroidResources = true
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    implementation(project(":core"))
    implementation("androidx.car.app:app:1.7.0")
    implementation("androidx.car.app:app-projected:1.7.0") // CarAudioRecord needs this at runtime on Android Auto
    implementation("com.google.androidbrowserhelper:androidbrowserhelper:2.7.4") // the launcher's Trusted Web Activity
    implementation("androidx.media:media:1.7.0") // MediaControllerCompat: a music app's shuffle and repeat modes (PhoneMediaReader)

    testImplementation("junit:junit:4.13.2")
    testImplementation("androidx.car.app:app-testing:1.7.0")
    testImplementation("androidx.test:core:1.6.1")
    testImplementation("org.robolectric:robolectric:4.14.1")
}
