pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "garth-car"

// core is plain Kotlin (state machine, turn controller, fakes): it builds and tests without the Android SDK.
include(":core")
include(":app")
// orbgen draws the orb PNGs: see README.md
include(":orbgen")
